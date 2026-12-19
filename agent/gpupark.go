package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
)

// "Sleep until used": the container is stopped (its GPU memory is free) and the agent keeps its published ports open.
// The first connection starts the container again, waits until the service answers and is passed through to it, so
// opening the app in the browser is all it takes to wake it up.

type parked struct {
	ID    string `json:"id"`
	Ports []int  `json:"ports"`
	lns   []net.Listener
	once  sync.Once
	ready chan struct{}
	err   error
	dest  map[int]string // public port → address of the service once it runs
}

// Wake handshake with the server: before starting a sleeping container the agent tells the server (which may first
// unload services that sit idle, so the waking one has room) and waits for its "go" — at most wakeWait. With no server
// listening it starts right away.
var (
	wakeEvents = make(chan string, 16)
	waiters    int32
	goMu       sync.Mutex
	goChans    = map[string]chan struct{}{}
)

const wakeWait = 25 * time.Second

func announceWake(id string) {
	if atomic.LoadInt32(&waiters) == 0 {
		return
	}
	ch := make(chan struct{})
	goMu.Lock()
	goChans[id] = ch
	goMu.Unlock()
	select {
	case wakeEvents <- id:
	default:
	}
	select {
	case <-ch:
	case <-time.After(wakeWait):
	}
	goMu.Lock()
	delete(goChans, id)
	goMu.Unlock()
}

func gpuWaitWake(raw json.RawMessage) (any, error) {
	var a struct{ Timeout int }
	json.Unmarshal(raw, &a)
	if a.Timeout <= 0 || a.Timeout > 60 {
		a.Timeout = 25
	}
	atomic.AddInt32(&waiters, 1)
	defer atomic.AddInt32(&waiters, -1)
	select {
	case id := <-wakeEvents:
		return map[string]string{"id": id}, nil
	case <-time.After(time.Duration(a.Timeout) * time.Second):
		return map[string]string{}, nil
	}
}

func gpuGo(raw json.RawMessage) (any, error) {
	var a struct{ ID string }
	json.Unmarshal(raw, &a)
	goMu.Lock()
	if ch, ok := goChans[a.ID]; ok {
		close(ch)
		delete(goChans, a.ID)
	}
	goMu.Unlock()
	return map[string]bool{"ok": true}, nil
}

var parks = struct {
	sync.Mutex
	m map[string]*parked
}{m: map[string]*parked{}}

func dockerAPI(method, path string, body io.Reader, out any) error {
	tr := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) { return dialDocker(ctx) }}
	req, _ := http.NewRequest(method, "http://docker"+path, body)
	resp, err := (&http.Client{Transport: tr, Timeout: 60 * time.Second}).Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 && resp.StatusCode != 304 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("docker %d: %s", resp.StatusCode, b)
	}
	if out != nil {
		return json.NewDecoder(resp.Body).Decode(out)
	}
	return nil
}

// where the service really listens: container IP + private port (bridge) or the port itself (host network)
func serviceAddrs(id string, ports []int) map[int]string {
	var c struct {
		HostConfig      struct{ NetworkMode string }
		NetworkSettings struct {
			Ports    map[string][]struct{ HostPort string }
			Networks map[string]struct{ IPAddress string }
		}
	}
	out := map[int]string{}
	if dockerAPI("GET", "/containers/"+id+"/json", nil, &c) != nil {
		return out
	}
	ip := ""
	for _, n := range c.NetworkSettings.Networks {
		if n.IPAddress != "" {
			ip = n.IPAddress
			break
		}
	}
	for priv, binds := range c.NetworkSettings.Ports {
		pp, _, _ := cutStr(priv, "/")
		for _, b := range binds {
			hp, _ := strconv.Atoi(b.HostPort)
			if ip != "" {
				out[hp] = net.JoinHostPort(ip, pp)
			}
		}
	}
	for _, p := range ports {
		if _, ok := out[p]; !ok {
			out[p] = net.JoinHostPort("127.0.0.1", strconv.Itoa(p))
		}
	}
	return out
}

func cutStr(s, sep string) (string, string, bool) {
	for i := 0; i+len(sep) <= len(s); i++ {
		if s[i:i+len(sep)] == sep {
			return s[:i], s[i+len(sep):], true
		}
	}
	return s, "", false
}

func (p *parked) wake() {
	p.once.Do(func() {
		parks.Lock()
		delete(parks.m, p.ID)
		parks.Unlock()
		for _, l := range p.lns {
			l.Close() // Docker needs the ports back to start the container
		}
		announceWake(p.ID)
		if err := dockerAPI("POST", "/containers/"+p.ID+"/start", nil, nil); err != nil {
			p.err = err
			close(p.ready)
			return
		}
		p.dest = serviceAddrs(p.ID, p.Ports)
		deadline := time.Now().Add(5 * time.Minute) // big models take a while to load
		// stop waiting if the container went down again or was put back to sleep: then the address may be our own
		// listener, and dialing it would wake the service up once more
		gone := func() bool {
			parks.Lock()
			_, again := parks.m[p.ID]
			parks.Unlock()
			if again {
				return true
			}
			var st struct{ State struct{ Running bool } }
			return dockerAPI("GET", "/containers/"+p.ID+"/json", nil, &st) == nil && !st.State.Running
		}
		for _, a := range p.dest {
			for i := 0; time.Now().Before(deadline); i++ {
				if i%8 == 7 && gone() {
					p.err = errors.New("container_stopped")
					break
				}
				if c, err := net.DialTimeout("tcp", a, time.Second); err == nil {
					c.Close()
					break
				}
				time.Sleep(400 * time.Millisecond)
			}
		}
		close(p.ready)
	})
}

func (p *parked) serve(l net.Listener, port int) {
	for {
		c, err := l.Accept()
		if err != nil {
			return
		}
		go func() {
			defer c.Close()
			go p.wake()
			<-p.ready
			if p.err != nil {
				return
			}
			up, err := net.DialTimeout("tcp", p.dest[port], 10*time.Second)
			if err != nil {
				return
			}
			defer up.Close()
			go io.Copy(up, c)
			io.Copy(c, up)
		}()
	}
}

func gpuPark(raw json.RawMessage) (any, error) {
	var a struct {
		ID    string
		Ports []int
	}
	json.Unmarshal(raw, &a)
	if a.ID == "" || len(a.Ports) == 0 {
		return nil, errors.New("bad_request")
	}
	parks.Lock()
	if _, ok := parks.m[a.ID]; ok {
		parks.Unlock()
		return map[string]bool{"ok": true}, nil
	}
	parks.Unlock()
	p := &parked{ID: a.ID, Ports: a.Ports, ready: make(chan struct{})}
	for _, port := range a.Ports {
		l, err := net.Listen("tcp", ":"+strconv.Itoa(port))
		if err != nil {
			for _, x := range p.lns {
				x.Close()
			}
			return nil, errors.New("port_busy")
		}
		p.lns = append(p.lns, l)
	}
	parks.Lock()
	parks.m[a.ID] = p
	parks.Unlock()
	for i, l := range p.lns {
		go p.serve(l, a.Ports[i])
	}
	return map[string]bool{"ok": true}, nil
}

func gpuUnpark(raw json.RawMessage) (any, error) {
	var a struct{ ID string }
	json.Unmarshal(raw, &a)
	parks.Lock()
	p := parks.m[a.ID]
	delete(parks.m, a.ID)
	parks.Unlock()
	if p != nil {
		for _, l := range p.lns {
			l.Close()
		}
	}
	return map[string]bool{"ok": true}, nil
}

func gpuParked() (any, error) {
	parks.Lock()
	defer parks.Unlock()
	out := []map[string]any{}
	for _, p := range parks.m {
		out = append(out, map[string]any{"id": p.ID, "ports": p.Ports})
	}
	return out, nil
}
