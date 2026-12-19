package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

type smartDisk struct {
	Key      string             `json:"key"`
	Dev      string             `json:"dev"`
	Type     string             `json:"type"`
	Kind     string             `json:"kind"`
	Model    string             `json:"model"`
	Serial   string             `json:"serial"`
	Capacity float64            `json:"capacity"`
	Health   string             `json:"health"`
	Temp     float64            `json:"temp"`
	Hours    float64            `json:"hours"`
	Realloc  float64            `json:"realloc"`
	Pending  float64            `json:"pending"`
	CRC      float64            `json:"crc"`
	Wear     float64            `json:"wear"`
	Media    float64            `json:"media"`
	Standby  bool               `json:"standby"`
	Error    string             `json:"error,omitempty"`
	Checked  int64              `json:"checked"`
	Growth   map[string]float64 `json:"growth,omitempty"`
}

type smartSample struct {
	T                          int64
	Realloc, Pending, CRC, Med float64
}

type smartState struct {
	mu      sync.Mutex
	bin     string
	at      time.Time
	busy    bool
	disks   []smartDisk
	status  string
	history map[string][]smartSample
}

func newSmartState() *smartState {
	s := &smartState{history: map[string][]smartSample{}}
	s.bin = haveTool("smartctl", "/usr/sbin/smartctl", "/usr/local/sbin/smartctl", "/opt/homebrew/bin/smartctl", "/usr/local/bin/smartctl", `C:\Program Files\smartmontools\bin\smartctl.exe`)
	s.status = "absent"
	if s.bin != "" {
		s.status = "pending"
	}
	if b, err := os.ReadFile(s.histFile()); err == nil {
		json.Unmarshal(b, &s.history)
	}
	return s
}

func (s *smartState) histFile() string { return filepath.Join(configDir(), "smart_history.json") }

func attr(tbl []map[string]any, id float64) (float64, bool) {
	for _, a := range tbl {
		if a["id"] == id {
			if raw, ok := a["raw"].(map[string]any); ok {
				if v, ok := raw["value"].(float64); ok {
					return v, true
				}
			}
		}
	}
	return 0, false
}

func attrNorm(tbl []map[string]any, ids ...float64) (float64, bool) {
	for _, id := range ids {
		for _, a := range tbl {
			if a["id"] == id {
				if v, ok := a["value"].(float64); ok {
					return v, true
				}
			}
		}
	}
	return 0, false
}

func (s *smartState) refresh() {
	var scan struct {
		Devices []struct{ Name, Type string } `json:"devices"`
	}
	out, _ := toolCmd(s.bin, "--scan-open", "-j").Output()
	json.Unmarshal(out, &scan)
	prev := map[string]smartDisk{}
	s.mu.Lock()
	for _, d := range s.disks {
		prev[d.Key] = d
	}
	s.mu.Unlock()
	disks := []smartDisk{}
	now := time.Now().Unix()
	for _, dv := range scan.Devices {
		key := dv.Name + "|" + dv.Type
		cmd := toolCmd(s.bin, "-a", "-j", "-n", "standby", "-d", dv.Type, dv.Name)
		out, err := cmd.Output()
		if err != nil {
			if ee, ok := err.(*exec.ExitError); ok && ee.ExitCode()&2 != 0 && len(out) == 0 {
				continue
			}
		}
		var j map[string]any
		if json.Unmarshal(out, &j) != nil {
			continue
		}
		d := smartDisk{Key: key, Dev: filepath.Base(dv.Name), Type: dv.Type, Checked: now, Temp: -1, Wear: -1, Media: -1, Realloc: -1, Pending: -1, CRC: -1}
		if p, ok := prev[key]; ok && strings.Contains(string(out), "STANDBY") {
			p.Standby = true
			disks = append(disks, p)
			continue
		}
		d.Model, _ = j["model_name"].(string)
		d.Serial, _ = j["serial_number"].(string)
		if c, ok := j["user_capacity"].(map[string]any); ok {
			d.Capacity, _ = c["bytes"].(float64)
		}
		if st, ok := j["smart_status"].(map[string]any); ok {
			if p, ok := st["passed"].(bool); ok {
				d.Health = map[bool]string{true: "passed", false: "failed"}[p]
			}
		}
		if t, ok := j["temperature"].(map[string]any); ok {
			if v, ok := t["current"].(float64); ok {
				d.Temp = v
			}
		}
		if t, ok := j["power_on_time"].(map[string]any); ok {
			d.Hours, _ = t["hours"].(float64)
		}
		rot, _ := j["rotation_rate"].(float64)
		proto := ""
		if dt, ok := j["device"].(map[string]any); ok {
			proto, _ = dt["protocol"].(string)
		}
		switch {
		case proto == "NVMe":
			d.Kind = "nvme"
		case proto == "SCSI":
			d.Kind = "sas"
		case rot > 0:
			d.Kind = "hdd"
		default:
			d.Kind = "ssd"
		}
		if n, ok := j["nvme_smart_health_information_log"].(map[string]any); ok {
			d.Wear, _ = n["percentage_used"].(float64)
			d.Media, _ = n["media_errors"].(float64)
		}
		if a, ok := j["ata_smart_attributes"].(map[string]any); ok {
			var tbl []map[string]any
			if raw, ok := a["table"].([]any); ok {
				for _, x := range raw {
					if m, ok := x.(map[string]any); ok {
						tbl = append(tbl, m)
					}
				}
			}
			if v, ok := attr(tbl, 5); ok {
				d.Realloc = v
			}
			if v, ok := attr(tbl, 197); ok {
				d.Pending = v
			} else if v, ok := attr(tbl, 198); ok {
				d.Pending = v
			}
			if v, ok := attr(tbl, 199); ok {
				d.CRC = v
			}
			if d.Kind == "ssd" {
				if v, ok := attrNorm(tbl, 231, 233, 177, 202); ok && v <= 100 {
					d.Wear = 100 - v
				}
			}
		}
		if g, ok := j["scsi_grown_defect_list"].(float64); ok {
			d.Realloc = g
		}
		disks = append(disks, d)
	}
	s.mu.Lock()
	for i := range disks {
		d := &disks[i]
		k := d.Serial
		if k == "" {
			k = d.Key
		}
		h := append(s.history[k], smartSample{now, d.Realloc, d.Pending, d.CRC, d.Media})
		cut := now - 30*3600
		for len(h) > 1 && h[0].T < cut {
			h = h[1:]
		}
		s.history[k] = h
		base := h[0]
		for _, x := range h {
			if now-x.T >= 24*3600 {
				base = x
			}
		}
		d.Growth = map[string]float64{"realloc": pos(d.Realloc - base.Realloc), "pending": pos(d.Pending - base.Pending), "crc": pos(d.CRC - base.CRC), "media": pos(d.Media - base.Med)}
	}
	sort.Slice(disks, func(i, j int) bool { return disks[i].Dev < disks[j].Dev })
	s.disks, s.busy, s.status = disks, false, "ok"
	if len(disks) == 0 {
		s.status = "none"
	}
	b, _ := json.Marshal(s.history)
	s.mu.Unlock()
	os.WriteFile(s.histFile(), b, 0o600)
}

func pos(v float64) float64 {
	if v < 0 {
		return 0
	}
	return v
}

func (s *smartState) collect(f *Frame) {
	s.mu.Lock()
	if s.bin != "" && !s.busy && (s.at.IsZero() || time.Since(s.at) >= 10*time.Minute) {
		s.busy, s.at = true, time.Now()
		go s.refresh()
	}
	disks, status := s.disks, s.status
	s.mu.Unlock()
	f.tables["smart"] = map[string]any{"status": status, "disks": disks}
	for i, d := range disks {
		panel := "smart-" + safeID(d.Dev)
		spec := strings.TrimSpace(d.Model)
		if d.Capacity > 0 {
			spec += fmt.Sprintf(" · %.0f GB", d.Capacity/1e9)
		}
		g := func(id, label, th string, v float64, unit string, order int, max float64) {
			if v < 0 {
				return
			}
			f.gauge(Gauge{ID: panel + "-" + id, Panel: panel, PanelTitle: "smart|" + d.Dev, PanelSpec: spec, PanelOrder: 46 + i, Section: "diskhealth", Order: order, Label: label, Threshold: th, Value: fp(v), Unit: unit, Min: 0, Max: max})
		}
		alert := ""
		if d.Health == "failed" {
			alert = "smart_failed"
		}
		f.gauge(Gauge{ID: panel + "-health", Panel: panel, PanelTitle: "smart|" + d.Dev, PanelSpec: spec, PanelOrder: 46 + i, Section: "diskhealth", Order: 0, Label: "smart_health", Value: fp(map[bool]float64{true: 0, false: 1}[d.Health == "failed"]), Unit: "", Min: 0, Max: 1, Alert: alert, Detail: d.Health})
		g("realloc", "smart_realloc", "smart_realloc", d.Realloc, "", 1, 200)
		g("realloc-g", "smart_realloc_growth", "smart_realloc_growth", d.Growth["realloc"], "", 2, 10)
		g("pending", "smart_pending", "smart_pending", d.Pending, "", 3, 20)
		g("pending-g", "smart_pending_growth", "smart_pending_growth", d.Growth["pending"], "", 4, 6)
		g("crc", "smart_crc", "smart_crc", d.Growth["crc"], "", 5, 100)
		if d.Kind == "ssd" || d.Kind == "nvme" {
			g("wear", "smart_wear", "smart_wear", d.Wear, "%", 6, 100)
		}
		if d.Kind == "nvme" {
			g("media", "smart_media", "smart_media", d.Media, "", 7, 20)
		} else {
			th := map[string]string{"hdd": "smart_hdd_temp", "ssd": "smart_ssd_temp", "sas": "smart_sas_temp"}[d.Kind]
			g("temp", "smart_temp", th, d.Temp, "°C", 8, 80)
		}
	}
}
