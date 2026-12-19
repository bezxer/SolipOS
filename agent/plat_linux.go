//go:build linux

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

func procPath(p ...string) string {
	root := os.Getenv("HOST_PROC")
	if root == "" {
		root = "/proc"
	}
	return filepath.Join(append([]string{root}, p...)...)
}

func sysPath(p ...string) string {
	root := os.Getenv("HOST_SYS")
	if root == "" {
		root = "/sys"
	}
	return filepath.Join(append([]string{root}, p...)...)
}

func readStr(p string) string {
	b, err := os.ReadFile(p)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func readNum(p string) (float64, bool) {
	v, err := strconv.ParseFloat(readStr(p), 64)
	return v, err == nil
}

func linkSpeed(name string) int {
	v, ok := readNum(sysPath("class", "net", name, "speed"))
	if !ok || v <= 0 || v > 1e6 {
		return 0
	}
	return int(v)
}

func physicalIf(name string) bool {
	_, err := os.Stat(sysPath("class", "net", name, "device"))
	return err == nil
}

type platState struct {
	prevStat  map[string]float64
	prevSnmp  map[string]float64
	prevRapl  map[string]float64
	prevOOM   float64
	oomEvents []time.Time
	svcAt     time.Time
	svcRows   []map[string]any
	zfsAt     time.Time
	zfsRows   []map[string]any
}

func newPlatState() *platState {
	return &platState{prevStat: map[string]float64{}, prevSnmp: map[string]float64{}, prevRapl: map[string]float64{}, prevOOM: -1}
}

func (p *platState) collect(c *collector, f *Frame, dt float64) {
	p.procStat(f, dt)
	p.freq(f)
	p.psi(f)
	p.oom(f)
	p.tcp(f, dt)
	p.conntrack(f)
	p.hwmon(f)
	p.rapl(f, dt)
	p.arrays(f)
	p.services(f)
}

func (p *platState) procStat(f *Frame, dt float64) {
	b, err := os.ReadFile(procPath("stat"))
	if err != nil {
		return
	}
	cur := map[string]float64{}
	for _, l := range strings.Split(string(b), "\n") {
		x := strings.Fields(l)
		if len(x) < 2 {
			continue
		}
		switch x[0] {
		case "ctxt", "intr", "processes", "procs_running", "procs_blocked":
			v, _ := strconv.ParseFloat(x[1], 64)
			cur[x[0]] = v
		}
	}
	f.chart(Chart{ID: "system.ctxt", Section: "system", Family: "kernel", Title: "ctxt", Units: "/s", Type: "line", Prio: 400, Dims: []Dim{{"ctxt", "ctxt", false}, {"intr", "intr", false}, {"forks", "forks", false}}})
	f.chart(Chart{ID: "system.procs", Section: "system", Family: "processes", Title: "procs_state", Units: "", Type: "line", Prio: 310, Dims: []Dim{{"running", "running", false}, {"blocked", "blocked", false}}})
	if dt > 0 && p.prevStat["ctxt"] > 0 {
		f.set("system.ctxt", "ctxt", (cur["ctxt"]-p.prevStat["ctxt"])/dt)
		f.set("system.ctxt", "intr", (cur["intr"]-p.prevStat["intr"])/dt)
		f.set("system.ctxt", "forks", (cur["processes"]-p.prevStat["processes"])/dt)
	}
	f.set("system.procs", "running", cur["procs_running"])
	f.set("system.procs", "blocked", cur["procs_blocked"])
	p.prevStat = cur
}

func (p *platState) freq(f *Frame) {
	paths, _ := filepath.Glob(sysPath("devices", "system", "cpu", "cpu[0-9]*", "cpufreq", "scaling_cur_freq"))
	if len(paths) == 0 {
		return
	}
	re := regexp.MustCompile(`cpu(\d+)`)
	type fv struct {
		n int
		v float64
	}
	vals := []fv{}
	for _, pth := range paths {
		m := re.FindStringSubmatch(strings.TrimPrefix(pth, sysPath("devices", "system", "cpu")))
		if m == nil {
			continue
		}
		n, _ := strconv.Atoi(m[1])
		if v, ok := readNum(pth); ok {
			vals = append(vals, fv{n, v / 1000})
		}
	}
	sort.Slice(vals, func(i, j int) bool { return vals[i].n < vals[j].n })
	dims := make([]Dim, len(vals))
	for i, x := range vals {
		dims[i] = Dim{ID: fmt.Sprintf("cpu%d", x.n), Name: fmt.Sprintf("cpu%d", x.n)}
	}
	f.chart(Chart{ID: "cpu.freq", Section: "cpu", Family: "freq", Title: "freq", Units: "MHz", Type: "line", Prio: 200, Dims: dims})
	for i, x := range vals {
		f.set("cpu.freq", dims[i].ID, x.v)
	}
}

func psiSome(name string) (some, full float64, ok bool) {
	b, err := os.ReadFile(procPath("pressure", name))
	if err != nil {
		return 0, 0, false
	}
	for _, l := range strings.Split(string(b), "\n") {
		x := strings.Fields(l)
		if len(x) < 2 {
			continue
		}
		v, _ := strconv.ParseFloat(strings.TrimPrefix(x[1], "avg10="), 64)
		if x[0] == "some" {
			some = v
		} else if x[0] == "full" {
			full = v
		}
	}
	return some, full, true
}

func (p *platState) psi(f *Frame) {
	cs, _, ok := psiSome("cpu")
	if !ok {
		return
	}
	ms, mf, _ := psiSome("memory")
	is, iF, _ := psiSome("io")
	f.chart(Chart{ID: "system.psi", Section: "system", Family: "pressure", Title: "psi", Units: "%", Type: "line", Prio: 250, Min: fp(0),
		Dims: []Dim{{"cpu", "cpu", false}, {"mem", "memory", false}, {"memfull", "memory full", false}, {"io", "io", false}, {"iofull", "io full", false}}})
	f.set("system.psi", "cpu", cs)
	f.set("system.psi", "mem", ms)
	f.set("system.psi", "memfull", mf)
	f.set("system.psi", "io", is)
	f.set("system.psi", "iofull", iF)
	f.gauge(Gauge{ID: "sys-psi-mem", Panel: "system", PanelTitle: "system", PanelOrder: 90, Section: "system", Order: 1, Label: "psi_mem", Threshold: "psi_mem", Value: fp(ms), Unit: "%", Digits: 1, Min: 0, Max: 100, Chart: "system.psi"})
	f.gauge(Gauge{ID: "sys-psi-io", Panel: "system", PanelTitle: "system", PanelOrder: 90, Section: "system", Order: 2, Label: "psi_io", Threshold: "psi_io", Value: fp(is), Unit: "%", Digits: 1, Min: 0, Max: 100, Chart: "system.psi"})
}

func (p *platState) oom(f *Frame) {
	b, err := os.ReadFile(procPath("vmstat"))
	if err != nil {
		return
	}
	var v float64 = -1
	for _, l := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(l, "oom_kill ") {
			v, _ = strconv.ParseFloat(strings.Fields(l)[1], 64)
		}
	}
	if v < 0 {
		return
	}
	now := time.Now()
	if p.prevOOM >= 0 && v > p.prevOOM {
		for i := 0; i < int(v-p.prevOOM) && i < 50; i++ {
			p.oomEvents = append(p.oomEvents, now)
		}
	}
	p.prevOOM = v
	for len(p.oomEvents) > 0 && now.Sub(p.oomEvents[0]) > time.Hour {
		p.oomEvents = p.oomEvents[1:]
	}
	f.gauge(Gauge{ID: "mem-oom", Panel: "memory", PanelTitle: "memory", PanelOrder: 20, Section: "memory", Order: 3, Label: "oom", Threshold: "oom_kills", Value: fp(float64(len(p.oomEvents))), Unit: "", Min: 0, Max: 5})
}

func (p *platState) tcp(f *Frame, dt float64) {
	b, err := os.ReadFile(procPath("net", "snmp"))
	if err != nil {
		return
	}
	lines := strings.Split(string(b), "\n")
	cur := map[string]float64{}
	for i := 0; i+1 < len(lines); i++ {
		if strings.HasPrefix(lines[i], "Tcp:") && strings.HasPrefix(lines[i+1], "Tcp:") {
			k, v := strings.Fields(lines[i]), strings.Fields(lines[i+1])
			for j := 1; j < len(k) && j < len(v); j++ {
				x, _ := strconv.ParseFloat(v[j], 64)
				cur[k[j]] = x
			}
			break
		}
	}
	f.chart(Chart{ID: "net.tcp", Section: "network", Family: "tcp", Title: "tcp", Units: "", Type: "line", Prio: 900, Dims: []Dim{{"estab", "established", false}, {"retrans", "retrans/s", false}}})
	f.set("net.tcp", "estab", cur["CurrEstab"])
	if dt > 0 && p.prevSnmp["OutSegs"] > 0 {
		out := cur["OutSegs"] - p.prevSnmp["OutSegs"]
		re := cur["RetransSegs"] - p.prevSnmp["RetransSegs"]
		f.set("net.tcp", "retrans", re/dt)
		pct := 0.0
		if out > 100 {
			pct = re / out * 100
		}
		f.gauge(Gauge{ID: "net-retrans", Panel: "net", PanelTitle: "net", PanelOrder: 50, Section: "network", Order: 90, Label: "tcp_retrans", Threshold: "tcp_retrans", Value: fp(pct), Unit: "%", Digits: 1, Min: 0, Max: 10, Chart: "net.tcp"})
	}
	p.prevSnmp = cur
}

func (p *platState) conntrack(f *Frame) {
	n, ok1 := readNum(procPath("sys", "net", "netfilter", "nf_conntrack_count"))
	m, ok2 := readNum(procPath("sys", "net", "netfilter", "nf_conntrack_max"))
	if !ok1 || !ok2 || m <= 0 {
		return
	}
	f.gauge(Gauge{ID: "net-conntrack", Panel: "net", PanelTitle: "net", PanelOrder: 50, Section: "network", Order: 91, Label: "conntrack", Threshold: "conntrack", Value: fp(n / m * 100), Unit: "%", Digits: 1, Min: 0, Max: 100, Detail: fmt.Sprintf("%.0f / %.0f", n, m)})
}

var cpuChips = map[string]bool{"coretemp": true, "k10temp": true, "zenpower": true, "cpu_thermal": true, "k8temp": true, "via_cputemp": true, "soc_thermal": true}
var dimmChips = map[string]bool{"jc42": true, "spd5118": true}

func (p *platState) hwmon(f *Frame) {
	dirs, _ := filepath.Glob(sysPath("class", "hwmon", "hwmon*"))
	sort.Strings(dirs)
	type tempRow struct {
		id, label    string
		v, crit, max float64
	}
	var cpuTemps []tempRow
	var dimm []tempRow
	nvmeN := 0
	sensN := 0
	for _, d := range dirs {
		chip := readStr(filepath.Join(d, "name"))
		if chip == "" {
			continue
		}
		hid := safeID(chip + "_" + filepath.Base(d))
		temps, _ := filepath.Glob(filepath.Join(d, "temp*_input"))
		sort.Strings(temps)
		var rows []tempRow
		for _, t := range temps {
			base := strings.TrimSuffix(t, "_input")
			v, ok := readNum(t)
			if !ok || v <= -40000 || v >= 200000 {
				continue
			}
			label := readStr(base + "_label")
			if label == "" {
				label = strings.TrimPrefix(filepath.Base(base), "temp")
				label = "temp" + label
			}
			crit, _ := readNum(base + "_crit")
			max, _ := readNum(base + "_max")
			rows = append(rows, tempRow{safeID(filepath.Base(base)), label, v / 1000, crit / 1000, max / 1000})
		}
		if len(rows) > 0 {
			dims := make([]Dim, len(rows))
			for i, r := range rows {
				dims[i] = Dim{ID: r.id, Name: r.label}
			}
			f.chart(Chart{ID: "sensors." + hid + ".temp", Section: "sensors", Family: chip, Title: "temp", Units: "°C", Type: "line", Prio: 100 + sensN*10, Dims: dims})
			for _, r := range rows {
				f.set("sensors."+hid+".temp", r.id, r.v)
			}
		}
		switch {
		case cpuChips[chip]:
			pkg := []tempRow{}
			for _, r := range rows {
				l := strings.ToLower(r.label)
				if strings.HasPrefix(l, "package") || l == "tctl" || l == "tdie" || (chip == "cpu_thermal" || chip == "soc_thermal") {
					pkg = append(pkg, r)
				}
			}
			if len(pkg) == 0 && len(rows) > 0 {
				hot := rows[0]
				for _, r := range rows {
					if r.v > hot.v {
						hot = r
					}
				}
				pkg = []tempRow{hot}
			}
			for i := range pkg {
				pkg[i].id = hid
			}
			cpuTemps = append(cpuTemps, pkg...)
		case chip == "nvme" && len(rows) > 0:
			nvmeN++
			r := rows[0]
			f.gauge(Gauge{ID: fmt.Sprintf("nvme-temp-%d", nvmeN), Panel: "nvme", PanelTitle: "nvme", PanelOrder: 45, Section: "disks", Order: nvmeN, Label: "nvme_temp", Detail: fmt.Sprintf("nvme%d", nvmeN-1), Threshold: "nvme_temp", Value: fp(r.v), Unit: "°C", Min: 20, Max: 90, Chart: "sensors." + hid + ".temp"})
		case dimmChips[chip] && len(rows) > 0:
			dimm = append(dimm, tempRow{id: hid, label: filepath.Base(d), v: rows[0].v})
		default:
			for _, r := range rows {
				if r.crit > 20 && r.crit < 150 {
					f.gauge(Gauge{ID: "sens-" + hid + "-" + r.id, Panel: "sensors", PanelTitle: "sensors", PanelOrder: 70, Section: "sensors", Order: sensN*20 + len(f.gauges)%20, Label: "sensor_temp", Detail: fmt.Sprintf("%s · %s · %.0f°C / %.0f°C", chip, r.label, r.v, r.crit), Threshold: "sensor_temp", Value: fp(r.v / r.crit * 100), Unit: "%", Min: 0, Max: 100, Chart: "sensors." + hid + ".temp"})
				}
			}
		}
		fans, _ := filepath.Glob(filepath.Join(d, "fan*_input"))
		sort.Strings(fans)
		if len(fans) > 0 {
			dims := []Dim{}
			for _, fa := range fans {
				base := strings.TrimSuffix(fa, "_input")
				v, ok := readNum(fa)
				if !ok {
					continue
				}
				id := safeID(filepath.Base(base))
				label := readStr(base + "_label")
				if label == "" {
					label = filepath.Base(base)
				}
				dims = append(dims, Dim{ID: id, Name: label})
				f.set("sensors."+hid+".fan", id, v)
				alarm, _ := readNum(base + "_alarm")
				max, _ := readNum(base + "_max")
				min, _ := readNum(base + "_min")
				g := Gauge{ID: "fan-" + hid + "-" + id, Panel: "sensors", PanelTitle: "sensors", PanelOrder: 70, Section: "sensors", Order: 500 + len(dims), Label: "fan", Detail: fmt.Sprintf("%s · %s · %.0f rpm", chip, label, v), Chart: "sensors." + hid + ".fan", Unit: "%", Min: 0, Max: 100}
				if alarm > 0 || (min > 0 && v < min) {
					g.Alert = "fan_stop"
				}
				if max > 0 {
					g.Threshold, g.Value = "fan_rpm", fp(v/max*100)
					f.gauge(g)
				} else if g.Alert != "" {
					g.Value = fp(0)
					f.gauge(g)
				}
			}
			if len(dims) > 0 {
				f.chart(Chart{ID: "sensors." + hid + ".fan", Section: "sensors", Family: chip, Title: "fan", Units: "rpm", Type: "line", Prio: 101 + sensN*10, Min: fp(0), Dims: dims})
			}
		}
		for _, kind := range []struct {
			glob, title, units string
			div                float64
		}{{"in*_input", "volt", "V", 1000}, {"power*_input", "power", "W", 1e6}, {"power*_average", "power", "W", 1e6}} {
			ins, _ := filepath.Glob(filepath.Join(d, kind.glob))
			sort.Strings(ins)
			if len(ins) == 0 {
				continue
			}
			dims := []Dim{}
			cid := "sensors." + hid + "." + kind.title
			for _, in := range ins {
				v, ok := readNum(in)
				if !ok {
					continue
				}
				base := strings.TrimSuffix(strings.TrimSuffix(in, "_input"), "_average")
				id := safeID(filepath.Base(base))
				label := readStr(base + "_label")
				if label == "" {
					label = filepath.Base(base)
				}
				dims = append(dims, Dim{ID: id, Name: label})
				f.set(cid, id, v/kind.div)
			}
			if len(dims) > 0 {
				f.chart(Chart{ID: cid, Section: "sensors", Family: chip, Title: kind.title, Units: kind.units, Type: "line", Prio: 102 + sensN*10, Dims: dims})
			}
		}
		sensN++
	}
	for i, r := range cpuTemps {
		label := "cpu_temp"
		detail := ""
		if len(cpuTemps) > 1 {
			detail = fmt.Sprintf("CPU %d", i+1)
		}
		f.gauge(Gauge{ID: fmt.Sprintf("cpu-temp-%d", i), Panel: "cpu", PanelTitle: "cpu", PanelOrder: 10, Section: "cpu", Order: 1, Label: label, Detail: detail, Threshold: "cpu_temp", Value: fp(r.v), Unit: "°C", Min: 20, Max: 105, Chart: "sensors." + r.id + ".temp"})
	}
	if len(dimm) > 0 {
		hot := dimm[0]
		for _, r := range dimm {
			if r.v > hot.v {
				hot = r
			}
		}
		f.gauge(Gauge{ID: "mem-dimm", Panel: "memory", PanelTitle: "memory", PanelOrder: 20, Section: "memory", Order: 2, Label: "ram_temp", Detail: fmt.Sprintf("DIMM × %d", len(dimm)), Threshold: "ram_temp", Value: fp(hot.v), Unit: "°C", Min: 20, Max: 95, Chart: "sensors." + hot.id + ".temp"})
	}
}

func (p *platState) rapl(f *Frame, dt float64) {
	zones, _ := filepath.Glob(sysPath("class", "powercap", "intel-rapl:*"))
	if len(zones) == 0 {
		return
	}
	sort.Strings(zones)
	dims := []Dim{}
	cur := map[string]float64{}
	for _, z := range zones {
		e, ok := readNum(filepath.Join(z, "energy_uj"))
		if !ok {
			continue
		}
		id := safeID(filepath.Base(z))
		name := readStr(filepath.Join(z, "name"))
		dims = append(dims, Dim{ID: id, Name: name + " " + strings.TrimPrefix(filepath.Base(z), "intel-rapl:")})
		cur[id] = e
		if pv, ok := p.prevRapl[id]; ok && dt > 0 && e >= pv {
			f.set("sensors.rapl", id, (e-pv)/1e6/dt)
		}
	}
	p.prevRapl = cur
	if len(dims) > 0 {
		f.chart(Chart{ID: "sensors.rapl", Section: "sensors", Family: "rapl", Title: "rapl", Units: "W", Type: "line", Prio: 50, Min: fp(0), Dims: dims})
	}
}

var mdHead = regexp.MustCompile(`^(md\d+)\s*:\s*(\w+)\s+(?:\(\w+\)\s+)?(\w+)?`)
var mdState = regexp.MustCompile(`\[(\d+)/(\d+)\]\s*\[([U_]+)\]`)
var mdProg = regexp.MustCompile(`(recovery|resync|reshape|check)\s*=\s*([\d.]+)%.*?finish=([\d.]+min)?`)

func (p *platState) arrays(f *Frame) {
	rows := []map[string]any{}
	if b, err := os.ReadFile(procPath("mdstat")); err == nil {
		lines := strings.Split(string(b), "\n")
		for i := 0; i < len(lines); i++ {
			m := mdHead.FindStringSubmatch(lines[i])
			if m == nil || m[2] == "inactive" {
				continue
			}
			level := m[3]
			row := map[string]any{"name": m[1], "type": "md", "level": level, "state": m[2]}
			for j := i + 1; j < len(lines) && j < i+4 && strings.TrimSpace(lines[j]) != ""; j++ {
				if s := mdState.FindStringSubmatch(lines[j]); s != nil {
					total, _ := strconv.Atoi(s[1])
					active, _ := strconv.Atoi(s[2])
					row["total"], row["active"], row["map"] = total, active, s[3]
				}
				if s := mdProg.FindStringSubmatch(lines[j]); s != nil {
					pct, _ := strconv.ParseFloat(s[2], 64)
					row["sync"], row["progress"], row["finish"] = s[1], pct, s[3]
				}
			}
			mm, ok := readNum(sysPath("block", m[1], "md", "mismatch_cnt"))
			if ok {
				row["mismatch"] = mm
			}
			rows = append(rows, row)
		}
	}
	if time.Since(p.zfsAt) > 30*time.Second {
		p.zfsAt = time.Now()
		p.zfsRows = nil
		if out, err := toolCmd("zpool", "list", "-H", "-p", "-o", "name,size,alloc,free,cap,health").Output(); err == nil {
			for _, l := range strings.Split(strings.TrimSpace(string(out)), "\n") {
				x := strings.Fields(l)
				if len(x) < 6 {
					continue
				}
				cp, _ := strconv.ParseFloat(x[4], 64)
				p.zfsRows = append(p.zfsRows, map[string]any{"name": x[0], "type": "zfs", "state": strings.ToLower(x[5]), "capacity": cp, "size": x[1]})
			}
		}
	}
	rows = append(rows, p.zfsRows...)
	devs, _ := filepath.Glob(sysPath("fs", "btrfs", "*", "devinfo", "*", "error_stats"))
	btr := map[string]float64{}
	for _, d := range devs {
		uuid := strings.Split(strings.TrimPrefix(d, sysPath("fs", "btrfs")+"/"), "/")[0]
		for _, l := range strings.Split(readStr(d), "\n") {
			x := strings.Fields(l)
			if len(x) == 2 {
				v, _ := strconv.ParseFloat(x[1], 64)
				btr[uuid] += v
			}
		}
	}
	for uuid, e := range btr {
		label := readStr(sysPath("fs", "btrfs", uuid, "label"))
		if label == "" {
			label = uuid[:8]
		}
		rows = append(rows, map[string]any{"name": label, "type": "btrfs", "state": "ok", "errors": e})
	}
	f.tables["arrays"] = rows
	for i, r := range rows {
		name, _ := r["name"].(string)
		panel := "array-" + safeID(name)
		g := Gauge{Panel: panel, PanelTitle: "array|" + name, PanelSpec: fmt.Sprint(r["type"], " ", r["level"]), PanelOrder: 44, Section: "diskhealth", Order: i}
		switch r["type"] {
		case "md":
			total, _ := r["total"].(int)
			active, _ := r["active"].(int)
			level, _ := r["level"].(string)
			th := "array_failed_single"
			if level == "raid6" || (level == "raid1" && total >= 3) {
				th = "array_failed"
			}
			x := g
			x.ID, x.Label, x.Threshold, x.Value, x.Max = panel+"-failed", "array_failed", th, fp(float64(total-active)), 4
			if s, ok := r["sync"].(string); ok {
				x.Detail = fmt.Sprintf("%s %.1f%% %v", s, r["progress"], r["finish"])
			}
			f.gauge(x)
			if mm, ok := r["mismatch"].(float64); ok {
				y := g
				y.ID, y.Label, y.Threshold, y.Value, y.Max, y.Order = panel+"-mismatch", "array_mismatch", "array_mismatch", fp(mm), 100, i+1
				f.gauge(y)
			}
		case "zfs":
			x := g
			cp, _ := r["capacity"].(float64)
			x.ID, x.Label, x.Threshold, x.Value, x.Unit, x.Max, x.Detail = panel+"-cap", "pool_capacity", "pool_capacity", fp(cp), "%", 100, fmt.Sprint(r["state"])
			if st := fmt.Sprint(r["state"]); st != "online" {
				x.Alert = "pool_" + st
			}
			f.gauge(x)
		case "btrfs":
			x := g
			x.ID, x.Label, x.Threshold, x.Value, x.Max = panel+"-errors", "pool_errors", "pool_errors", fp(r["errors"].(float64)), 20
			f.gauge(x)
		}
	}
}

func (p *platState) services(f *Frame) {
	if time.Since(p.svcAt) > 30*time.Second {
		p.svcAt = time.Now()
		out, err := toolCmd("systemctl", "list-units", "--type=service", "--all", "--no-legend", "--plain", "--no-pager").Output()
		if err == nil {
			rows := []map[string]any{}
			for _, l := range strings.Split(string(out), "\n") {
				x := strings.Fields(l)
				if len(x) < 4 {
					continue
				}
				rows = append(rows, map[string]any{"unit": strings.TrimSuffix(x[0], ".service"), "load": x[1], "active": x[2], "sub": x[3], "desc": strings.Join(x[4:], " ")})
			}
			p.svcRows = rows
		}
	}
	if p.svcRows == nil {
		return
	}
	failed := 0
	for _, r := range p.svcRows {
		if r["active"] == "failed" {
			failed++
		}
	}
	f.tables["services"] = p.svcRows
	f.gauge(Gauge{ID: "sys-failed-units", Panel: "system", PanelTitle: "system", PanelOrder: 90, Section: "services", Order: 5, Label: "failed_units", Threshold: "failed_units", Value: fp(float64(failed)), Unit: "", Min: 0, Max: 5})
}
