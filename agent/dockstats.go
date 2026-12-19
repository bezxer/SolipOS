package main

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"
)

type ctPrev struct{ cpu, sys float64 }

type dockerState struct {
	mu   sync.Mutex
	at   time.Time
	busy bool
	prev map[string]ctPrev
	rows []map[string]any
	host float64
}

func newDockerState() *dockerState { return &dockerState{prev: map[string]ctPrev{}} }

func dockerGet(path string, out any) error {
	r, err := dockerClient.Get("http://docker" + path)
	if err != nil {
		return err
	}
	defer r.Body.Close()
	if r.StatusCode != 200 {
		return fmt.Errorf("docker %d", r.StatusCode)
	}
	return json.NewDecoder(r.Body).Decode(out)
}

func (d *dockerState) refresh() {
	var list []struct {
		ID    string `json:"Id"`
		Names []string
		Image string
		State string
	}
	if err := dockerGet("/containers/json", &list); err != nil {
		d.mu.Lock()
		d.rows, d.busy = nil, false
		d.mu.Unlock()
		return
	}
	var wg sync.WaitGroup
	var mu sync.Mutex
	rows := []map[string]any{}
	next := map[string]ctPrev{}
	for _, c := range list {
		wg.Add(1)
		go func(id, name, image string) {
			defer wg.Done()
			var s struct {
				CPU struct {
					Usage struct {
						TotalUsage float64 `json:"total_usage"`
					} `json:"cpu_usage"`
					System float64 `json:"system_cpu_usage"`
					Online float64 `json:"online_cpus"`
				} `json:"cpu_stats"`
				Mem struct {
					Usage float64            `json:"usage"`
					Limit float64            `json:"limit"`
					Stats map[string]float64 `json:"stats"`
				} `json:"memory_stats"`
				Net map[string]struct {
					Rx float64 `json:"rx_bytes"`
					Tx float64 `json:"tx_bytes"`
				} `json:"networks"`
			}
			if dockerGet("/containers/"+id+"/stats?stream=false&one-shot=true", &s) != nil {
				return
			}
			d.mu.Lock()
			p, ok := d.prev[id]
			d.mu.Unlock()
			cpu := -1.0
			if ok && s.CPU.System > p.sys && s.CPU.Usage.TotalUsage >= p.cpu {
				n := s.CPU.Online
				if n == 0 {
					n = 1
				}
				cpu = (s.CPU.Usage.TotalUsage - p.cpu) / (s.CPU.System - p.sys) * n * 100
			}
			inactive := s.Mem.Stats["inactive_file"]
			if v, ok := s.Mem.Stats["total_inactive_file"]; ok {
				inactive = v
			}
			memUsed := s.Mem.Usage - inactive
			var rx, tx float64
			for _, n := range s.Net {
				rx += n.Rx
				tx += n.Tx
			}
			mu.Lock()
			next[id] = ctPrev{s.CPU.Usage.TotalUsage, s.CPU.System}
			rows = append(rows, map[string]any{"id": id[:12], "name": name, "image": image, "cpu": cpu, "mem": memUsed, "limit": s.Mem.Limit, "rx": rx, "tx": tx})
			mu.Unlock()
		}(c.ID, strings.TrimPrefix(c.Names[0], "/"), c.Image)
	}
	wg.Wait()
	d.mu.Lock()
	d.prev, d.rows, d.busy = next, rows, false
	d.mu.Unlock()
}

func (d *dockerState) collect(f *Frame) {
	d.mu.Lock()
	if !d.busy && time.Since(d.at) >= 5*time.Second {
		d.busy, d.at = true, time.Now()
		go d.refresh()
	}
	rows := d.rows
	d.mu.Unlock()
	if rows == nil {
		return
	}
	f.tables["containers"] = rows
	if len(rows) == 0 {
		return
	}
	hostMem := 0.0
	if h, ok := monitorHostMem(); ok {
		hostMem = h
	}
	cpuDims, memDims := []Dim{}, []Dim{}
	byName := make([]map[string]any, len(rows))
	copy(byName, rows)
	sort.SliceStable(byName, func(a, b int) bool { return byName[a]["name"].(string) < byName[b]["name"].(string) })
	for i, r := range byName {
		name := r["name"].(string)
		cpuDims = append(cpuDims, Dim{ID: safeID(name), Name: name})
		memDims = append(memDims, Dim{ID: safeID(name), Name: name})
		if c := r["cpu"].(float64); c >= 0 {
			f.set("containers.cpu", safeID(name), c)
		}
		f.set("containers.mem", safeID(name), r["mem"].(float64)/MiB)
		if lim := r["limit"].(float64); lim > 0 && (hostMem == 0 || lim < hostMem*0.95) {
			f.gauge(Gauge{ID: "ct-mem-" + safeID(name), Panel: "containers", PanelTitle: "containers", PanelOrder: 80, Section: "containers", Order: i, Label: "ct_mem", Detail: name, Threshold: "container_mem", Value: fp(r["mem"].(float64) / lim * 100), Unit: "%", Min: 0, Max: 100, Chart: "containers.mem"})
		}
	}
	f.chart(Chart{ID: "containers.cpu", Section: "containers", Family: "cpu", Title: "ct_cpu", Units: "%", Type: "stacked", Prio: 100, Min: fp(0), Dims: cpuDims})
	f.chart(Chart{ID: "containers.mem", Section: "containers", Family: "mem", Title: "ct_mem", Units: "MiB", Type: "stacked", Prio: 110, Min: fp(0), Dims: memDims})
}
