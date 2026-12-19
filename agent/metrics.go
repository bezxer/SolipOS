package main

import (
	"bufio"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"sort"
	"strings"
	"sync"
	"time"
)

type Dim struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Neg  bool   `json:"neg,omitempty"`
}

type Chart struct {
	ID        string   `json:"id"`
	Section   string   `json:"section"`
	Family    string   `json:"family"`
	Title     string   `json:"title"`
	Units     string   `json:"units"`
	Type      string   `json:"type"`
	Prio      int      `json:"prio"`
	Dims      []Dim    `json:"dims"`
	Threshold string   `json:"threshold,omitempty"`
	Min       *float64 `json:"min,omitempty"`
	Max       *float64 `json:"max,omitempty"`
}

type Gauge struct {
	ID         string   `json:"id"`
	Panel      string   `json:"panel"`
	PanelTitle string   `json:"panelTitle"`
	PanelSpec  string   `json:"panelSpec,omitempty"`
	PanelOrder int      `json:"panelOrder"`
	Section    string   `json:"section"`
	Order      int      `json:"order"`
	Label      string   `json:"label"`
	Threshold  string   `json:"threshold,omitempty"`
	Value      *float64 `json:"value"`
	Unit       string   `json:"unit"`
	Digits     int      `json:"digits"`
	Min        float64  `json:"min"`
	Max        float64  `json:"max"`
	Pct        *float64 `json:"pct,omitempty"`
	Detail     string   `json:"detail,omitempty"`
	Chart      string   `json:"chart,omitempty"`
	Alert      string   `json:"alert,omitempty"`
}

type Snapshot struct {
	T      int64              `json:"t"`
	Host   map[string]any     `json:"host,omitempty"`
	Defs   string             `json:"defs"`
	Charts []Chart            `json:"charts,omitempty"`
	Values map[string]float64 `json:"values"`
	Gauges []Gauge            `json:"gauges"`
	Tables map[string]any     `json:"tables,omitempty"`
}

type Frame struct {
	charts []Chart
	values map[string]float64
	gauges []Gauge
	tables map[string]any
}

func (f *Frame) chart(c Chart) { f.charts = append(f.charts, c) }

func (f *Frame) set(chart, dim string, v float64) {
	if v == v {
		f.values[chart+"."+dim] = v
	}
}

func (f *Frame) gauge(g Gauge) { f.gauges = append(f.gauges, g) }

func fp(v float64) *float64 { return &v }

type Monitor struct {
	mu   sync.Mutex
	last *Snapshot
	subs map[chan *Snapshot]bool
	col  *collector
}

var monitor = &Monitor{subs: map[chan *Snapshot]bool{}}

func (m *Monitor) start() {
	m.col = newCollector()
	go func() {
		tick := time.NewTicker(time.Second)
		defer tick.Stop()
		for t := range tick.C {
			s := m.col.collect(t)
			lastSnap.Store(s)
			m.mu.Lock()
			m.last = s
			for ch := range m.subs {
				select {
				case ch <- s:
				default:
				}
			}
			m.mu.Unlock()
		}
	}()
}

func (c *collector) finish(f *Frame, t time.Time) *Snapshot {
	sort.Slice(f.charts, func(i, j int) bool {
		if f.charts[i].Section != f.charts[j].Section {
			return f.charts[i].Section < f.charts[j].Section
		}
		if f.charts[i].Prio != f.charts[j].Prio {
			return f.charts[i].Prio < f.charts[j].Prio
		}
		return f.charts[i].ID < f.charts[j].ID
	})
	b, _ := json.Marshal(f.charts)
	h := sha1.Sum(b)
	sig := hex.EncodeToString(h[:8])
	s := &Snapshot{T: t.UnixMilli(), Defs: sig, Values: f.values, Gauges: f.gauges, Tables: f.tables}
	if sig != c.defsSig || time.Since(c.defsAt) > time.Minute {
		s.Charts, s.Host = f.charts, c.hostInfo()
		c.defsSig, c.defsAt = sig, t
	}
	return s
}

func (a *Agent) handleMetrics(w http.ResponseWriter, r *http.Request) {
	ws, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer ws.Close()
	ch := make(chan *Snapshot, 4)
	monitor.mu.Lock()
	monitor.subs[ch] = true
	monitor.mu.Unlock()
	defer func() {
		monitor.mu.Lock()
		delete(monitor.subs, ch)
		monitor.mu.Unlock()
	}()
	go func() {
		for {
			if _, _, err := ws.ReadMessage(); err != nil {
				ws.Close()
				return
			}
		}
	}()
	first := true
	for s := range ch {
		out := s
		if first && s.Charts == nil {
			cp := *s
			cp.Charts, cp.Host = monitor.col.lastCharts()
			out = &cp
		}
		first = false
		ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
		if err := ws.WriteJSON(out); err != nil {
			return
		}
	}
}

func runCollect() {
	c := newCollector()
	w := bufio.NewWriterSize(os.Stdout, 1<<16)
	enc := json.NewEncoder(w)
	tick := time.NewTicker(time.Second)
	var mu sync.Mutex
	go func() {
		sc := bufio.NewScanner(os.Stdin)
		sc.Buffer(make([]byte, 1<<16), 1<<20)
		for sc.Scan() {
			var req struct {
				ID   int             `json:"id"`
				Cmd  string          `json:"cmd"`
				Args json.RawMessage `json:"args"`
			}
			if json.Unmarshal(sc.Bytes(), &req) != nil {
				continue
			}
			go func() {
				v, err := powerCall(req.Cmd, req.Args)
				rep := map[string]any{"reply": req.ID, "data": v}
				if err != nil {
					rep["error"] = err.Error()
				}
				mu.Lock()
				enc.Encode(rep)
				w.Flush()
				mu.Unlock()
			}()
		}
	}()
	for t := range tick.C {
		s := c.collect(t)
		lastSnap.Store(s)
		mu.Lock()
		err := enc.Encode(s)
		w.Flush()
		mu.Unlock()
		if err != nil {
			return
		}
	}
}

func shortName(s string, n int) string {
	s = strings.TrimSpace(s)
	if len(s) > n {
		return s[:n]
	}
	return s
}
