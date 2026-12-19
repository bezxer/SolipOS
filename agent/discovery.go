package main

import (
	"encoding/json"
	"net"
	"os"
	"strconv"
	"time"
)

const probePort = 7746
const announcePort = 7745

func discoveryPort() int {
	if p, _ := strconv.Atoi(os.Getenv("SOLIPOS_DISCOVERY_PORT")); p > 0 {
		return p
	}
	return probePort
}

func (a *Agent) beacon(kind string) []byte {
	b, _ := json.Marshal(map[string]any{"solipos": kind, "agent": a.info()})
	return b
}

func (a *Agent) discovery() {
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{Port: discoveryPort()})
	if err != nil {
		logf("discovery disabled: %v", err)
		return
	}
	go func() {
		for {
			a.announce(conn)
			time.Sleep(30 * time.Second)
		}
	}()
	buf := make([]byte, 2048)
	for {
		n, from, err := conn.ReadFromUDP(buf)
		if err != nil {
			continue
		}
		var m struct {
			Solipos string `json:"solipos"`
		}
		if json.Unmarshal(buf[:n], &m) == nil && m.Solipos == "probe" {
			conn.WriteToUDP(a.beacon("agent"), from)
		}
	}
}

func (a *Agent) announce(conn *net.UDPConn) {
	msg := a.beacon("announce")
	for _, addr := range broadcastAddrs() {
		conn.WriteToUDP(msg, &net.UDPAddr{IP: addr, Port: announcePort})
	}
}

func broadcastAddrs() []net.IP {
	out := []net.IP{net.IPv4bcast}
	ifs, _ := net.Interfaces()
	for _, i := range ifs {
		if i.Flags&net.FlagUp == 0 || i.Flags&net.FlagBroadcast == 0 {
			continue
		}
		addrs, _ := i.Addrs()
		for _, ad := range addrs {
			n, ok := ad.(*net.IPNet)
			if !ok || n.IP.To4() == nil {
				continue
			}
			ip := n.IP.To4()
			b := make(net.IP, 4)
			for k := range ip {
				b[k] = ip[k] | ^n.Mask[k]
			}
			out = append(out, b)
		}
	}
	return out
}
