package main

import (
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"
)

type gpuRow struct {
	idx                                           int
	name                                          string
	util, memUtil, temp, memUsed, memTotal, power float64
	plimit, fan, clock                            float64
	throttle                                      string
}

type gpuState struct {
	mu   sync.Mutex
	bin  string
	at   time.Time
	busy bool
	rows []gpuRow
}

func newGPUState() *gpuState {
	return &gpuState{bin: haveTool("nvidia-smi", "/usr/bin/nvidia-smi", `C:\Windows\System32\nvidia-smi.exe`, `C:\Program Files\NVIDIA Corporation\NVSMI\nvidia-smi.exe`)}
}

func num(s string) float64 {
	v, err := strconv.ParseFloat(strings.TrimSpace(s), 64)
	if err != nil {
		return -1
	}
	return v
}

func (g *gpuState) refresh() {
	out, err := toolCmd(g.bin, "--query-gpu=index,name,utilization.gpu,utilization.memory,temperature.gpu,memory.used,memory.total,power.draw,power.limit,fan.speed,clocks.gr,clocks_throttle_reasons.hw_slowdown,clocks_throttle_reasons.sw_thermal_slowdown,clocks_throttle_reasons.hw_thermal_slowdown,clocks_throttle_reasons.hw_power_brake_slowdown", "--format=csv,noheader,nounits").Output()
	rows := []gpuRow{}
	if err == nil {
		for _, l := range strings.Split(strings.TrimSpace(string(out)), "\n") {
			p := strings.Split(l, ",")
			if len(p) < 15 {
				continue
			}
			r := gpuRow{idx: int(num(p[0])), name: strings.TrimSpace(p[1]), util: num(p[2]), memUtil: num(p[3]), temp: num(p[4]), memUsed: num(p[5]), memTotal: num(p[6]), power: num(p[7]), plimit: num(p[8]), fan: num(p[9]), clock: num(p[10])}
			reasons := []string{}
			for i, k := range []string{"hw_slowdown", "thermal", "hw_thermal", "power_brake"} {
				if strings.Contains(strings.ToLower(p[11+i]), "active") && !strings.Contains(strings.ToLower(p[11+i]), "not") {
					reasons = append(reasons, k)
				}
			}
			r.throttle = strings.Join(reasons, ",")
			rows = append(rows, r)
		}
	}
	g.mu.Lock()
	g.rows, g.busy = rows, false
	g.mu.Unlock()
}

func (g *gpuState) collect(f *Frame) {
	if g.bin == "" {
		return
	}
	g.mu.Lock()
	if !g.busy && time.Since(g.at) >= 2*time.Second {
		g.busy, g.at = true, time.Now()
		go g.refresh()
	}
	rows := g.rows
	g.mu.Unlock()
	for _, r := range rows {
		id := fmt.Sprintf("gpu.gpu%d", r.idx)
		fam := fmt.Sprintf("GPU %d", r.idx)
		panel := fmt.Sprintf("gpu%d", r.idx)
		spec := r.name
		f.chart(Chart{ID: id + ".util", Section: "gpu", Family: fam, Title: "gpu_util", Units: "%", Type: "line", Prio: 100 + r.idx*10, Min: fp(0), Max: fp(100), Dims: []Dim{{"gpu", "gpu", false}, {"mem", "memory", false}}})
		f.chart(Chart{ID: id + ".temp", Section: "gpu", Family: fam, Title: "gpu_temp", Units: "°C", Type: "line", Prio: 101 + r.idx*10, Threshold: "gpu_temp", Dims: []Dim{{"temp", "temp", false}}})
		f.chart(Chart{ID: id + ".vram", Section: "gpu", Family: fam, Title: "gpu_vram", Units: "MiB", Type: "area", Prio: 102 + r.idx*10, Min: fp(0), Max: fp(r.memTotal), Dims: []Dim{{"used", "used", false}}})
		f.set(id+".util", "gpu", r.util)
		f.set(id+".util", "mem", r.memUtil)
		f.set(id+".temp", "temp", r.temp)
		f.set(id+".vram", "used", r.memUsed)
		g0 := Gauge{Panel: panel, PanelTitle: "gpu", PanelSpec: spec, PanelOrder: 30 + r.idx, Section: "gpu"}
		add := func(id, label, th string, v float64, unit string, min, max float64, order int, chart string, pct *float64, detail string) {
			if v < 0 {
				return
			}
			x := g0
			x.ID, x.Label, x.Threshold, x.Value, x.Unit, x.Min, x.Max, x.Order, x.Chart, x.Pct, x.Detail = id, label, th, fp(v), unit, min, max, order, chart, pct, detail
			if order == 0 && r.throttle != "" {
				x.Alert = "throttle:" + r.throttle
			}
			f.gauge(x)
		}
		add(panel+"-load", "gpu_load", "gpu_load", r.util, "%", 0, 100, 0, id+".util", nil, "")
		add(panel+"-temp", "gpu_temp", "gpu_temp", r.temp, "°C", 20, 100, 1, id+".temp", nil, "")
		if r.memTotal > 0 {
			add(panel+"-vram", "gpu_vram", "vram_used", r.memUsed/1024, "GB", 0, r.memTotal/1024, 2, id+".vram", fp(r.memUsed/r.memTotal*100), "")
		}
		if r.power >= 0 {
			f.chart(Chart{ID: id + ".power", Section: "gpu", Family: fam, Title: "gpu_power", Units: "W", Type: "area", Prio: 103 + r.idx*10, Min: fp(0), Dims: []Dim{{"power", "power", false}}})
			f.set(id+".power", "power", r.power)
			if r.plimit > 0 {
				add(panel+"-power", "gpu_power", "gpu_power", r.power/r.plimit*100, "%", 0, 100, 3, id+".power", nil, fmt.Sprintf("%.0f / %.0f W", r.power, r.plimit))
			}
		}
		if r.fan >= 0 {
			f.chart(Chart{ID: id + ".fan", Section: "gpu", Family: fam, Title: "gpu_fan", Units: "%", Type: "line", Prio: 104 + r.idx*10, Min: fp(0), Max: fp(100), Dims: []Dim{{"fan", "fan", false}}})
			f.set(id+".fan", "fan", r.fan)
			add(panel+"-fan", "gpu_fan", "gpu_fan", r.fan, "%", 0, 100, 4, id+".fan", nil, "")
		}
		if r.clock >= 0 {
			f.chart(Chart{ID: id + ".clock", Section: "gpu", Family: fam, Title: "gpu_clock", Units: "MHz", Type: "line", Prio: 105 + r.idx*10, Dims: []Dim{{"core", "core", false}}})
			f.set(id+".clock", "core", r.clock)
		}
	}
}
