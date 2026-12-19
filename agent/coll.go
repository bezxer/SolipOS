package main

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/shirou/gopsutil/v4/cpu"
	"github.com/shirou/gopsutil/v4/disk"
	"github.com/shirou/gopsutil/v4/host"
	"github.com/shirou/gopsutil/v4/load"
	"github.com/shirou/gopsutil/v4/mem"
	"github.com/shirou/gopsutil/v4/net"
)

const MiB = 1024 * 1024

type collector struct {
	defsSig string
	defsAt  time.Time
	charts  []Chart
	host    map[string]any
	hostAt  time.Time

	prevT    time.Time
	prevCPU  []cpu.TimesStat
	prevAll  cpu.TimesStat
	prevDisk map[string]disk.IOCountersStat
	prevNet  map[string]net.IOCountersStat

	fsAt   time.Time
	fsRows []fsRow

	procs *procState
	dock  *dockerState
	gpu   *gpuState
	smart *smartState
	plat  *platState
	mu    sync.Mutex
}

type fsRow struct {
	mount, fstype, device string
	total, used, free     uint64
}

func newCollector() *collector {
	c := &collector{prevDisk: map[string]disk.IOCountersStat{}, prevNet: map[string]net.IOCountersStat{}}
	c.procs = newProcState()
	c.dock = newDockerState()
	c.gpu = newGPUState()
	c.smart = newSmartState()
	c.plat = newPlatState()
	return c
}

func (c *collector) lastCharts() ([]Chart, map[string]any) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.charts, c.host
}

func monitorHostMem() (float64, bool) {
	v, err := mem.VirtualMemory()
	if err != nil {
		return 0, false
	}
	return float64(v.Total), true
}

func (c *collector) hostInfo() map[string]any {
	if c.host != nil && time.Since(c.hostAt) < 10*time.Minute {
		return c.host
	}
	h := map[string]any{"os": runtime.GOOS, "arch": runtime.GOARCH, "threads": runtime.NumCPU()}
	if i, err := host.Info(); err == nil {
		h["hostname"], h["platform"], h["platformVersion"], h["kernel"], h["bootTime"] = i.Hostname, i.Platform, i.PlatformVersion, i.KernelVersion, i.BootTime
	}
	if ci, err := cpu.Info(); err == nil && len(ci) > 0 {
		h["cpuModel"] = strings.TrimSpace(ci[0].ModelName)
		sockets := map[string]bool{}
		for _, x := range ci {
			sockets[x.PhysicalID] = true
		}
		h["sockets"] = len(sockets)
	}
	if n, err := cpu.Counts(false); err == nil {
		h["cores"] = n
	}
	if v, err := mem.VirtualMemory(); err == nil {
		h["memTotal"] = v.Total
	}
	c.mu.Lock()
	c.host, c.hostAt = h, time.Now()
	c.mu.Unlock()
	return h
}

func (c *collector) collect(t time.Time) *Snapshot {
	f := &Frame{values: map[string]float64{}, tables: map[string]any{}}
	dt := t.Sub(c.prevT).Seconds()
	if c.prevT.IsZero() || dt <= 0 || dt > 30 {
		dt = 0
	}
	c.cpuMem(f, dt)
	c.disks(f, dt)
	c.filesystems(f)
	c.network(f, dt)
	c.plat.collect(c, f, dt)
	c.gpu.collect(f)
	c.procs.collect(f)
	c.dock.collect(f)
	c.smart.collect(f)
	c.prevT = t
	s := c.finish(f, t)
	c.mu.Lock()
	c.charts = f.charts
	c.mu.Unlock()
	return s
}

func cpuBusy(a, b cpu.TimesStat) (total float64, parts map[string]float64) {
	d := func(x, y float64) float64 {
		if y < x {
			return 0
		}
		return y - x
	}
	parts = map[string]float64{
		"user": d(a.User, b.User), "nice": d(a.Nice, b.Nice), "system": d(a.System, b.System),
		"iowait": d(a.Iowait, b.Iowait), "irq": d(a.Irq, b.Irq), "softirq": d(a.Softirq, b.Softirq),
		"steal": d(a.Steal, b.Steal), "idle": d(a.Idle, b.Idle),
	}
	for _, v := range parts {
		total += v
	}
	return
}

func (c *collector) cpuMem(f *Frame, dt float64) {
	threads := runtime.NumCPU()
	f.chart(Chart{ID: "system.cpu", Section: "cpu", Family: "util", Title: "cpu", Units: "%", Type: "stacked", Prio: 90, Min: fp(0), Max: fp(100),
		Dims: []Dim{{"user", "user", false}, {"system", "system", false}, {"iowait", "iowait", false}, {"irq", "irq", false}, {"softirq", "softirq", false}, {"steal", "steal", false}, {"nice", "nice", false}}})
	var busy, iowait *float64
	if all, err := cpu.Times(false); err == nil && len(all) == 1 {
		if dt > 0 {
			tot, p := cpuBusy(c.prevAll, all[0])
			if tot > 0 {
				for k, v := range p {
					if k != "idle" {
						f.set("system.cpu", k, v/tot*100)
					}
				}
				busy = fp((tot - p["idle"] - p["iowait"]) / tot * 100)
				iowait = fp(p["iowait"] / tot * 100)
			}
		}
		c.prevAll = all[0]
	}
	if per, err := cpu.Times(true); err == nil {
		dims := make([]Dim, len(per))
		for i := range per {
			dims[i] = Dim{ID: fmt.Sprintf("cpu%d", i), Name: fmt.Sprintf("cpu%d", i)}
		}
		f.chart(Chart{ID: "cpu.cores", Section: "cpu", Family: "util", Title: "cores", Units: "%", Type: "line", Prio: 100, Min: fp(0), Max: fp(100), Dims: dims})
		if dt > 0 && len(c.prevCPU) == len(per) {
			for i := range per {
				tot, p := cpuBusy(c.prevCPU[i], per[i])
				if tot > 0 {
					v := (tot - p["idle"] - p["iowait"]) / tot * 100
					f.set("cpu.cores", dims[i].ID, v)
				}
			}
		}
		c.prevCPU = per
	}
	model, _ := c.hostInfo()["cpuModel"].(string)
	spec := fmt.Sprintf("%d", threads)
	f.gauge(Gauge{ID: "cpu-load", Panel: "cpu", PanelTitle: "cpu", PanelSpec: spec + "|" + model, PanelOrder: 10, Section: "cpu", Order: 0, Label: "load", Threshold: "cpu_load", Value: busy, Unit: "%", Min: 0, Max: 100, Chart: "system.cpu"})
	f.gauge(Gauge{ID: "cpu-iowait", Panel: "cpu", PanelTitle: "cpu", PanelSpec: spec + "|" + model, PanelOrder: 10, Section: "cpu", Order: 2, Label: "iowait", Threshold: "cpu_iowait", Value: iowait, Unit: "%", Digits: 1, Min: 0, Max: 100, Chart: "system.cpu"})

	if l, err := load.Avg(); err == nil && (l.Load1 > 0 || runtime.GOOS != "windows") {
		f.chart(Chart{ID: "system.load", Section: "system", Family: "load", Title: "load", Units: "", Type: "line", Prio: 200,
			Dims: []Dim{{"load1", "1m", false}, {"load5", "5m", false}, {"load15", "15m", false}}})
		f.set("system.load", "load1", l.Load1)
		f.set("system.load", "load5", l.Load5)
		f.set("system.load", "load15", l.Load15)
		f.gauge(Gauge{ID: "sys-loadcore", Panel: "system", PanelTitle: "system", PanelOrder: 90, Section: "system", Order: 0, Label: "load_core", Threshold: "load_per_core", Value: fp(l.Load1 / float64(threads) * 100), Unit: "%", Min: 0, Max: 200, Detail: fmt.Sprintf("%.2f", l.Load1), Chart: "system.load"})
	}

	if v, err := mem.VirtualMemory(); err == nil {
		used := float64(v.Total - v.Available)
		f.chart(Chart{ID: "memory.ram", Section: "memory", Family: "ram", Title: "ram", Units: "MiB", Type: "stacked", Prio: 100, Min: fp(0),
			Dims: []Dim{{"used", "used", false}, {"cached", "cached", false}, {"buffers", "buffers", false}, {"free", "free", false}}})
		f.set("memory.ram", "used", used/MiB)
		f.set("memory.ram", "cached", float64(v.Cached)/MiB)
		f.set("memory.ram", "buffers", float64(v.Buffers)/MiB)
		f.set("memory.ram", "free", float64(v.Free)/MiB)
		f.chart(Chart{ID: "memory.available", Section: "memory", Family: "ram", Title: "available", Units: "MiB", Type: "area", Prio: 110, Min: fp(0), Dims: []Dim{{"available", "available", false}}})
		f.set("memory.available", "available", float64(v.Available)/MiB)
		pct := used / float64(v.Total) * 100
		f.gauge(Gauge{ID: "mem-ram", Panel: "memory", PanelTitle: "memory", PanelSpec: fmt.Sprintf("%.0f", float64(v.Total)/(1<<30)), PanelOrder: 20, Section: "memory", Order: 0, Label: "ram", Threshold: "ram_used",
			Value: fp(used / (1 << 30)), Unit: "GB", Digits: 1, Min: 0, Max: float64(v.Total) / (1 << 30), Pct: fp(pct), Chart: "memory.ram"})
	}
	if s, err := mem.SwapMemory(); err == nil && s.Total > 0 {
		f.chart(Chart{ID: "memory.swap", Section: "memory", Family: "swap", Title: "swap", Units: "MiB", Type: "stacked", Prio: 200, Min: fp(0), Dims: []Dim{{"used", "used", false}, {"free", "free", false}}})
		f.set("memory.swap", "used", float64(s.Used)/MiB)
		f.set("memory.swap", "free", float64(s.Free)/MiB)
		f.gauge(Gauge{ID: "mem-swap", Panel: "memory", PanelTitle: "memory", PanelOrder: 20, Section: "memory", Order: 1, Label: "swap", Threshold: "swap_used", Value: fp(s.UsedPercent), Unit: "%", Min: 0, Max: 100, Detail: fmt.Sprintf("%.1f/%.1f GB", float64(s.Used)/(1<<30), float64(s.Total)/(1<<30)), Chart: "memory.swap"})
	}
}

var skipDisk = []string{"loop", "ram", "zram", "sr", "fd", "dm-", "nbd"}

func wholeDisk(name string) bool {
	for _, p := range skipDisk {
		if strings.HasPrefix(name, p) {
			return false
		}
	}
	if runtime.GOOS == "linux" {
		_, err := os.Stat(sysPath("block", name))
		return err == nil
	}
	return true
}

func (c *collector) disks(f *Frame, dt float64) {
	io, err := disk.IOCounters()
	if err != nil {
		return
	}
	names := make([]string, 0, len(io))
	for n := range io {
		if wholeDisk(n) {
			names = append(names, n)
		}
	}
	sort.Strings(names)
	for i, n := range names {
		s, p := io[n], c.prevDisk[n]
		id := "disk." + safeID(n)
		f.chart(Chart{ID: id + ".io", Section: "disks", Family: n, Title: "disk_io", Units: "MiB/s", Type: "area", Prio: 100 + i*10, Dims: []Dim{{"read", "read", false}, {"write", "write", true}}})
		f.chart(Chart{ID: id + ".ops", Section: "disks", Family: n, Title: "disk_ops", Units: "ops/s", Type: "line", Prio: 101 + i*10, Dims: []Dim{{"read", "read", false}, {"write", "write", true}}})
		f.chart(Chart{ID: id + ".util", Section: "disks", Family: n, Title: "disk_util", Units: "%", Type: "area", Prio: 102 + i*10, Min: fp(0), Max: fp(100), Threshold: "disk_util", Dims: []Dim{{"util", "util", false}}})
		f.chart(Chart{ID: id + ".await", Section: "disks", Family: n, Title: "disk_await", Units: "ms", Type: "line", Prio: 103 + i*10, Dims: []Dim{{"read", "read", false}, {"write", "write", false}}})
		if dt > 0 && p.ReadBytes <= s.ReadBytes {
			f.set(id+".io", "read", float64(s.ReadBytes-p.ReadBytes)/dt/MiB)
			f.set(id+".io", "write", float64(s.WriteBytes-p.WriteBytes)/dt/MiB)
			rops, wops := float64(s.ReadCount-p.ReadCount), float64(s.WriteCount-p.WriteCount)
			f.set(id+".ops", "read", rops/dt)
			f.set(id+".ops", "write", wops/dt)
			util := float64(s.IoTime-p.IoTime) / (dt * 10)
			if util > 100 {
				util = 100
			}
			f.set(id+".util", "util", util)
			ra, wa := 0.0, 0.0
			if rops > 0 {
				ra = float64(s.ReadTime-p.ReadTime) / rops
			}
			if wops > 0 {
				wa = float64(s.WriteTime-p.WriteTime) / wops
			}
			f.set(id+".await", "read", ra)
			f.set(id+".await", "write", wa)
			if runtime.GOOS != "windows" {
				f.gauge(Gauge{ID: "disk-util-" + safeID(n), Panel: "disks", PanelTitle: "disks", PanelOrder: 40, Section: "disks", Order: i, Label: "disk_util", Detail: n, Threshold: "disk_util", Value: fp(util), Unit: "%", Min: 0, Max: 100, Chart: id + ".util"})
			}
		}
		c.prevDisk[n] = s
	}
}

var fsTypes = map[string]bool{"ext2": true, "ext3": true, "ext4": true, "xfs": true, "btrfs": true, "zfs": true, "apfs": true, "hfs": true, "ntfs": true, "exfat": true, "vfat": true, "f2fs": true, "reiserfs": true, "jfs": true, "bcachefs": true, "fuseblk": true, "NTFS": true, "ReFS": true, "FAT32": true}

func (c *collector) filesystems(f *Frame) {
	if time.Since(c.fsAt) > 10*time.Second {
		c.fsAt = time.Now()
		parts, err := disk.Partitions(false)
		if err == nil {
			seen := map[string]bool{}
			rows := []fsRow{}
			root := os.Getenv("HOST_ROOT")
			for _, p := range parts {
				if !fsTypes[p.Fstype] || seen[p.Device] || strings.HasPrefix(p.Mountpoint, "/snap") || strings.HasPrefix(p.Mountpoint, "/var/lib/docker") || strings.HasPrefix(p.Mountpoint, "/boot/efi") {
					continue
				}
				u, err := disk.Usage(filepath.Join(root, p.Mountpoint))
				if err != nil || u.Total == 0 {
					continue
				}
				seen[p.Device] = true
				rows = append(rows, fsRow{p.Mountpoint, p.Fstype, p.Device, u.Total, u.Used, u.Free})
			}
			sort.Slice(rows, func(i, j int) bool { return rows[i].mount < rows[j].mount })
			c.fsRows = rows
		}
	}
	table := []map[string]any{}
	for i, r := range c.fsRows {
		id := "fs." + safeID(r.mount)
		f.chart(Chart{ID: id, Section: "disks", Family: r.mount, Title: "fs_space", Units: "GiB", Type: "stacked", Prio: 500 + i, Min: fp(0), Dims: []Dim{{"used", "used", false}, {"free", "free", false}}})
		f.set(id, "used", float64(r.used)/(1<<30))
		f.set(id, "free", float64(r.free)/(1<<30))
		pct := float64(r.used) / float64(r.used+r.free) * 100
		f.gauge(Gauge{ID: "fs-" + safeID(r.mount), Panel: "fs", PanelTitle: "fs", PanelOrder: 41, Section: "disks", Order: i, Label: "fs", Detail: r.mount, Threshold: "disk_space", Value: fp(pct), Unit: "%", Min: 0, Max: 100, Chart: id})
		table = append(table, map[string]any{"mount": r.mount, "fstype": r.fstype, "device": r.device, "total": r.total, "used": r.used, "free": r.free})
	}
	f.tables["fs"] = table
}

var skipIf = []string{"lo", "veth", "docker", "br-", "virbr", "cni", "flannel", "cali", "vxlan", "kube", "tunl", "Loopback", "isatap", "Teredo", "awdl", "llw", "utun", "anpi", "ap1", "gif", "stf", "bridge"}

func (c *collector) network(f *Frame, dt float64) {
	io, err := net.IOCounters(true)
	if err != nil {
		return
	}
	sort.Slice(io, func(i, j int) bool { return io[i].Name < io[j].Name })
	k := 0
	for _, s := range io {
		skip := false
		for _, p := range skipIf {
			if strings.HasPrefix(s.Name, p) {
				skip = true
			}
		}
		if skip || (s.BytesRecv == 0 && s.BytesSent == 0) {
			continue
		}
		p, had := c.prevNet[s.Name]
		c.prevNet[s.Name] = s
		id := "net." + safeID(s.Name)
		f.chart(Chart{ID: id + ".traffic", Section: "network", Family: s.Name, Title: "net_traffic", Units: "Mbit/s", Type: "area", Prio: 100 + k*10, Threshold: "", Dims: []Dim{{"in", "in", false}, {"out", "out", true}}})
		f.chart(Chart{ID: id + ".packets", Section: "network", Family: s.Name, Title: "net_packets", Units: "pps", Type: "line", Prio: 101 + k*10, Dims: []Dim{{"in", "in", false}, {"out", "out", true}}})
		f.chart(Chart{ID: id + ".errors", Section: "network", Family: s.Name, Title: "net_errors", Units: "pps", Type: "line", Prio: 102 + k*10, Dims: []Dim{{"errin", "errin", false}, {"errout", "errout", false}, {"dropin", "dropin", false}, {"dropout", "dropout", false}}})
		k++
		if !had || dt <= 0 || s.BytesRecv < p.BytesRecv {
			continue
		}
		rx, tx := float64(s.BytesRecv-p.BytesRecv)*8/dt/1e6, float64(s.BytesSent-p.BytesSent)*8/dt/1e6
		f.set(id+".traffic", "in", rx)
		f.set(id+".traffic", "out", tx)
		f.set(id+".packets", "in", float64(s.PacketsRecv-p.PacketsRecv)/dt)
		f.set(id+".packets", "out", float64(s.PacketsSent-p.PacketsSent)/dt)
		e := [4]float64{float64(s.Errin - p.Errin), float64(s.Errout - p.Errout), float64(s.Dropin - p.Dropin), float64(s.Dropout - p.Dropout)}
		for i, d := range []string{"errin", "errout", "dropin", "dropout"} {
			f.set(id+".errors", d, e[i]/dt)
		}
		speed := linkSpeed(s.Name)
		if speed > 0 {
			bw := rx
			if tx > bw {
				bw = tx
			}
			f.gauge(Gauge{ID: "net-bw-" + safeID(s.Name), Panel: "net", PanelTitle: "net", PanelOrder: 50, Section: "network", Order: k * 2, Label: "net_bw", Detail: fmt.Sprintf("%s · %d Mbit/s", s.Name, speed), Threshold: "net_bandwidth", Value: fp(bw / float64(speed) * 100), Unit: "%", Digits: 1, Min: 0, Max: 100, Chart: id + ".traffic"})
		}
		if physicalIf(s.Name) {
			f.gauge(Gauge{ID: "net-err-" + safeID(s.Name), Panel: "net", PanelTitle: "net", PanelOrder: 50, Section: "network", Order: k*2 + 1, Label: "net_err", Detail: s.Name, Threshold: "net_errors", Value: fp((e[0] + e[1] + e[2] + e[3]) / dt), Unit: "pps", Digits: 1, Min: 0, Max: 100, Chart: id + ".errors"})
		}
	}
}

func safeID(s string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(s) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '_' || r == '-' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	out := strings.Trim(b.String(), "_")
	if out == "" {
		return "root"
	}
	return out
}
