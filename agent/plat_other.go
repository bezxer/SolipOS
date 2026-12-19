//go:build !linux

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/shirou/gopsutil/v4/sensors"
)

func sysPath(p ...string) string {
	return filepath.Join(append([]string{os.TempDir(), "nosys"}, p...)...)
}

func linkSpeed(string) int { return 0 }

func physicalIf(name string) bool {
	l := strings.ToLower(name)
	return strings.HasPrefix(l, "en") || strings.HasPrefix(l, "eth") || strings.HasPrefix(l, "wi") || strings.Contains(l, "ethernet") || strings.Contains(l, "wlan")
}

type platState struct {
	at   time.Time
	temp []sensors.TemperatureStat
}

func newPlatState() *platState { return &platState{} }

func (p *platState) collect(c *collector, f *Frame, dt float64) {
	if time.Since(p.at) >= 5*time.Second {
		p.at = time.Now()
		t, _ := sensors.SensorsTemperatures()
		sort.Slice(t, func(i, j int) bool { return t[i].SensorKey < t[j].SensorKey })
		p.temp = t
	}
	if len(p.temp) == 0 {
		return
	}
	dims := []Dim{}
	var cpuHot float64 = -1
	for _, t := range p.temp {
		if t.Temperature <= 0 || t.Temperature > 150 {
			continue
		}
		id := safeID(t.SensorKey)
		dims = append(dims, Dim{ID: id, Name: t.SensorKey})
		f.set("sensors.temp", id, t.Temperature)
		k := strings.ToLower(t.SensorKey)
		if strings.Contains(k, "cpu") || strings.Contains(k, "pmu tdie") || strings.Contains(k, "tc0") || strings.Contains(k, "thermalzone") || strings.Contains(k, "package") {
			if t.Temperature > cpuHot {
				cpuHot = t.Temperature
			}
		}
		if t.Critical > 20 && t.Critical < 150 {
			f.gauge(Gauge{ID: "sens-" + id, Panel: "sensors", PanelTitle: "sensors", PanelOrder: 70, Section: "sensors", Order: len(dims), Label: "sensor_temp", Detail: fmt.Sprintf("%s · %.0f°C / %.0f°C", t.SensorKey, t.Temperature, t.Critical), Threshold: "sensor_temp", Value: fp(t.Temperature / t.Critical * 100), Unit: "%", Min: 0, Max: 100, Chart: "sensors.temp"})
		}
	}
	if len(dims) > 0 {
		f.chart(Chart{ID: "sensors.temp", Section: "sensors", Family: "temp", Title: "temp", Units: "°C", Type: "line", Prio: 100, Dims: dims})
	}
	if cpuHot > 0 {
		f.gauge(Gauge{ID: "cpu-temp-0", Panel: "cpu", PanelTitle: "cpu", PanelOrder: 10, Section: "cpu", Order: 1, Label: "cpu_temp", Threshold: "cpu_temp", Value: fp(cpuHot), Unit: "°C", Min: 20, Max: 105, Chart: "sensors.temp"})
	}
}
