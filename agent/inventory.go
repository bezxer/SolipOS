package main

import (
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/shirou/gopsutil/v4/cpu"
	"github.com/shirou/gopsutil/v4/disk"
	"github.com/shirou/gopsutil/v4/host"
	"github.com/shirou/gopsutil/v4/mem"
	"github.com/shirou/gopsutil/v4/net"
)

type InvCPU struct {
	Model   string   `json:"model"`
	Vendor  string   `json:"vendor"`
	Arch    string   `json:"arch"`
	Cores   int      `json:"cores"`
	Threads int      `json:"threads"`
	Sockets int      `json:"sockets"`
	MHz     float64  `json:"mhz"`
	ISA     []string `json:"isa"`
	L2      int64    `json:"l2,omitempty"`
	L3      int64    `json:"l3,omitempty"`
	FPC     int      `json:"fpc"`
}

type InvDIMM struct {
	Size    int64  `json:"size"`
	Speed   int    `json:"speed"`
	Type    string `json:"type"`
	Slot    string `json:"slot"`
	Vendor  string `json:"vendor,omitempty"`
	ECC     bool   `json:"ecc,omitempty"`
	Channel string `json:"-"`
}

type InvGPU struct {
	Name      string  `json:"name"`
	Vendor    string  `json:"vendor"`
	VRAM      int64   `json:"vram"`
	ClockMHz  float64 `json:"clock,omitempty"`
	MemMHz    float64 `json:"memClock,omitempty"`
	PCIe      string  `json:"pcie,omitempty"`
	Driver    string  `json:"driver,omitempty"`
	PowerW    float64 `json:"power,omitempty"`
	FP32      float64 `json:"fp32,omitempty"`
	FP16      float64 `json:"fp16,omitempty"`
	BW        float64 `json:"bw,omitempty"`
	Consumer  bool    `json:"consumer,omitempty"`
	NVENC     int     `json:"nvenc,omitempty"`
	Reference bool    `json:"ref,omitempty"`
}

type InvDisk struct {
	Name  string `json:"name"`
	Model string `json:"model"`
	Size  int64  `json:"size"`
	Kind  string `json:"kind"`
}

type InvNIC struct {
	Name  string `json:"name"`
	Speed int    `json:"speed"`
}

type Inventory struct {
	Host   map[string]any `json:"host"`
	CPU    InvCPU         `json:"cpu"`
	RAM    int64          `json:"ram"`
	Swap   int64          `json:"swap"`
	DIMMs  []InvDIMM      `json:"dimms"`
	MemMTs int            `json:"memSpeed,omitempty"`
	MemCh  int            `json:"memChannels,omitempty"`
	MemECC bool           `json:"ecc,omitempty"`
	GPUs   []InvGPU       `json:"gpus"`
	Disks  []InvDisk      `json:"disks"`
	NICs   []InvNIC       `json:"nics"`
	Peak   map[string]any `json:"peak"`
	At     int64          `json:"at"`
}

var invCache struct {
	sync.Mutex
	v  *Inventory
	at time.Time
}

func inventory(refresh bool) *Inventory {
	invCache.Lock()
	defer invCache.Unlock()
	if !refresh && invCache.v != nil && time.Since(invCache.at) < 10*time.Minute {
		return invCache.v
	}
	inv := &Inventory{Host: map[string]any{"os": runtime.GOOS, "arch": runtime.GOARCH}, At: time.Now().Unix(), DIMMs: []InvDIMM{}, GPUs: []InvGPU{}, Disks: []InvDisk{}, NICs: []InvNIC{}}
	if i, err := host.Info(); err == nil {
		inv.Host["hostname"], inv.Host["platform"], inv.Host["platformVersion"], inv.Host["kernel"] = i.Hostname, i.Platform, i.PlatformVersion, i.KernelVersion
		if i.VirtualizationRole == "guest" && i.VirtualizationSystem != "" {
			inv.Host["virt"] = i.VirtualizationSystem
		}
	}
	inv.CPU = readCPU()
	if v, err := mem.VirtualMemory(); err == nil {
		inv.RAM = int64(v.Total)
	}
	if s, err := mem.SwapMemory(); err == nil {
		inv.Swap = int64(s.Total)
	}
	inv.DIMMs = readDIMMs()
	if len(inv.DIMMs) > 0 {
		speed, ecc := 0, true
		for _, d := range inv.DIMMs {
			if speed == 0 || (d.Speed > 0 && d.Speed < speed) {
				speed = d.Speed
			}
			ecc = ecc && d.ECC
		}
		inv.MemMTs, inv.MemECC = speed, ecc
		inv.MemCh = memChannels(inv)
	}
	inv.GPUs = readGPUs()
	inv.Disks = readDisks()
	inv.NICs = readNICs()
	inv.Peak = peaks(inv)
	invCache.v, invCache.at = inv, time.Now()
	return inv
}

func readCPU() InvCPU {
	c := InvCPU{Arch: runtime.GOARCH, Threads: runtime.NumCPU(), Sockets: 1}
	infos, _ := cpu.Info()
	flags := map[string]bool{}
	if len(infos) > 0 {
		c.Model = strings.TrimSpace(infos[0].ModelName)
		c.Vendor = infos[0].VendorID
		sockets := map[string]bool{}
		for _, x := range infos {
			sockets[x.PhysicalID] = true
			if x.Mhz > c.MHz {
				c.MHz = x.Mhz
			}
			for _, f := range x.Flags {
				flags[strings.ToLower(f)] = true
			}
		}
		if len(sockets) > 1 {
			c.Sockets = len(sockets)
		}
	}
	if n, err := cpu.Counts(false); err == nil && n > 0 {
		c.Cores = n
	} else {
		c.Cores = c.Threads
	}
	if m := maxFreqMHz(); m > c.MHz {
		c.MHz = m
	}
	if c.Model == "" {
		c.Model = cpuModelFallback()
	}
	for _, f := range [][2]string{{"avx512f", "AVX-512"}, {"avx2", "AVX2"}, {"fma", "FMA"}, {"avx", "AVX"}, {"sse4_2", "SSE4.2"}, {"aes", "AES"}, {"sha_ni", "SHA"}, {"amx_tile", "AMX"}, {"asimd", "NEON"}, {"sve", "SVE"}, {"sha2", "SHA"}} {
		if flags[f[0]] && !contains(c.ISA, f[1]) {
			c.ISA = append(c.ISA, f[1])
		}
	}
	if runtime.GOARCH == "arm64" && !contains(c.ISA, "NEON") {
		c.ISA = append(c.ISA, "NEON")
	}
	c.L2, c.L3 = cacheSizes()
	c.FPC = flopsPerCycle(c, flags)
	return c
}

func contains(l []string, s string) bool {
	for _, x := range l {
		if x == s {
			return true
		}
	}
	return false
}

var reXeon2FMA = regexp.MustCompile(`(?i)Platinum|Gold\s*6|Xeon\s*W|W-\d|i9-\d{4,5}X`)

func flopsPerCycle(c InvCPU, f map[string]bool) int {
	m := c.Model
	switch {
	case runtime.GOARCH == "arm64":
		if strings.Contains(m, "Apple") {
			return 32
		}
		if f["sve"] {
			return 32
		}
		return 16
	case f["avx512f"]:
		if reXeon2FMA.MatchString(m) || f["amx_tile"] || regexp.MustCompile(`(?i)Ryzen.*9\d{3}|EPYC 9\d{3}5`).MatchString(m) {
			return 64
		}
		return 32
	case f["avx2"] && f["fma"]:
		if regexp.MustCompile(`(?i)\bN\d{2,3}\b|Atom|Celeron|Pentium Silver`).MatchString(m) {
			return 16
		}
		return 32
	case f["avx"]:
		return 16
	}
	return 8
}

var reMemSlot = regexp.MustCompile(`(?i)(?:CHANNEL|CH)\s*([A-H])|DIMM[_ ]?([A-H])\d|_([A-H])\d$|\b([A-H])\d$`)

func memChannels(inv *Inventory) int {
	ch := map[string]bool{}
	for _, d := range inv.DIMMs {
		m := reMemSlot.FindStringSubmatch(d.Slot)
		key := d.Slot
		if m != nil {
			for _, g := range m[1:] {
				if g != "" {
					key = strings.ToUpper(g)
				}
			}
		}
		ch[key] = true
	}
	n := len(ch)
	limit := 2 * inv.CPU.Sockets
	if regexp.MustCompile(`(?i)Xeon|EPYC|Threadripper`).MatchString(inv.CPU.Model) {
		limit = 12 * inv.CPU.Sockets
	}
	if n > limit {
		n = limit
	}
	return n
}

var skipNICs = regexp.MustCompile(`^(lo|veth|docker|br-|virbr|cni|flannel|cali|vxlan|kube|tunl|utun|awdl|llw|anpi|bridge|gif|stf|ap\d)`)

func readNICs() []InvNIC {
	out := []InvNIC{}
	ifs, err := net.Interfaces()
	if err != nil {
		return out
	}
	for _, i := range ifs {
		if skipNICs.MatchString(i.Name) || i.HardwareAddr == "" {
			continue
		}
		up := false
		for _, f := range i.Flags {
			if f == "up" {
				up = true
			}
		}
		if !up {
			continue
		}
		out = append(out, InvNIC{Name: i.Name, Speed: linkSpeed(i.Name)})
	}
	sort.Slice(out, func(a, b int) bool { return out[a].Speed > out[b].Speed })
	return out
}

func diskTotals() []InvDisk {
	out := []InvDisk{}
	parts, _ := disk.Partitions(false)
	seen := map[string]bool{}
	for _, p := range parts {
		if !fsTypes[p.Fstype] || seen[p.Device] {
			continue
		}
		seen[p.Device] = true
		if u, err := disk.Usage(p.Mountpoint); err == nil && u.Total > 0 {
			out = append(out, InvDisk{Name: p.Mountpoint, Model: p.Device, Size: int64(u.Total), Kind: "fs"})
		}
	}
	return out
}

func atoi(s string) int {
	n, _ := strconv.Atoi(strings.TrimSpace(s))
	return n
}

func readGPUs() []InvGPU {
	out := []InvGPU{}
	bin := haveTool("nvidia-smi", "/usr/bin/nvidia-smi", `C:\Windows\System32\nvidia-smi.exe`, `C:\Program Files\NVIDIA Corporation\NVSMI\nvidia-smi.exe`)
	if bin != "" {
		b, err := toolCmd(bin, "--query-gpu=name,memory.total,clocks.max.graphics,clocks.max.memory,pcie.link.gen.max,pcie.link.width.max,driver_version,power.limit", "--format=csv,noheader,nounits").Output()
		if err == nil {
			for _, l := range strings.Split(strings.TrimSpace(string(b)), "\n") {
				p := strings.Split(l, ",")
				if len(p) < 8 {
					continue
				}
				g := InvGPU{Name: strings.TrimSpace(p[0]), Vendor: "NVIDIA", VRAM: int64(num(p[1])) * MiB, ClockMHz: num(p[2]), MemMHz: num(p[3]), Driver: strings.TrimSpace(p[6]), PowerW: num(p[7])}
				if gen, w := strings.TrimSpace(p[4]), strings.TrimSpace(p[5]); gen != "" && gen != "[N/A]" {
					g.PCIe = "Gen" + gen + " x" + w
				}
				gpuSpec(&g)
				out = append(out, g)
			}
		}
	}
	return append(out, otherGPUs(len(out) > 0)...)
}

type gpuRef struct {
	re        *regexp.Regexp
	fp32, f16 float64
	bw        float64
	nvenc     int
	consumer  bool
}

var gpuRefs = []gpuRef{
	{regexp.MustCompile(`RTX 5090`), 104800, 104800, 1792, 3, true},
	{regexp.MustCompile(`RTX 5080`), 56300, 56300, 960, 2, true},
	{regexp.MustCompile(`RTX 5070 Ti`), 43900, 43900, 896, 2, true},
	{regexp.MustCompile(`RTX 5070`), 30900, 30900, 672, 1, true},
	{regexp.MustCompile(`RTX 5060 Ti`), 23700, 23700, 448, 1, true},
	{regexp.MustCompile(`RTX 4090`), 82600, 82600, 1008, 2, true},
	{regexp.MustCompile(`RTX 4080`), 48700, 48700, 717, 2, true},
	{regexp.MustCompile(`RTX 4070 Ti`), 40100, 40100, 504, 2, true},
	{regexp.MustCompile(`RTX 4070`), 29100, 29100, 504, 1, true},
	{regexp.MustCompile(`RTX 4060 Ti`), 22100, 22100, 288, 1, true},
	{regexp.MustCompile(`RTX 4060`), 15100, 15100, 272, 1, true},
	{regexp.MustCompile(`RTX 3090`), 35600, 35600, 936, 1, true},
	{regexp.MustCompile(`RTX 3080 Ti`), 34100, 34100, 912, 1, true},
	{regexp.MustCompile(`RTX 3080`), 29800, 29800, 760, 1, true},
	{regexp.MustCompile(`RTX 3070`), 20300, 20300, 448, 1, true},
	{regexp.MustCompile(`RTX 3060 Ti`), 16200, 16200, 448, 1, true},
	{regexp.MustCompile(`RTX 3060`), 12700, 12700, 360, 1, true},
	{regexp.MustCompile(`RTX 3050`), 9100, 9100, 224, 1, true},
	{regexp.MustCompile(`RTX 2080 Ti`), 13400, 26900, 616, 1, true},
	{regexp.MustCompile(`RTX 2080`), 10100, 20100, 448, 1, true},
	{regexp.MustCompile(`RTX 2070`), 7500, 15000, 448, 1, true},
	{regexp.MustCompile(`RTX 2060`), 6500, 12900, 336, 1, true},
	{regexp.MustCompile(`GTX 1660`), 5000, 10000, 192, 1, true},
	{regexp.MustCompile(`GTX 1080 Ti`), 11300, 177, 484, 2, true},
	{regexp.MustCompile(`GTX 1080`), 8900, 139, 320, 2, true},
	{regexp.MustCompile(`GTX 1070`), 6500, 101, 256, 2, true},
	{regexp.MustCompile(`GTX 1060`), 4400, 69, 192, 2, true},
	{regexp.MustCompile(`P40`), 11760, 180, 346, 2, false},
	{regexp.MustCompile(`P100`), 9300, 18700, 732, 2, false},
	{regexp.MustCompile(`V100`), 14100, 28300, 900, 3, false},
	{regexp.MustCompile(`T4\b`), 8100, 16200, 320, 1, false},
	{regexp.MustCompile(`A100`), 19500, 78000, 1555, 0, false},
	{regexp.MustCompile(`H100`), 51200, 204900, 2039, 0, false},
	{regexp.MustCompile(`L4\b`), 30300, 30300, 300, 2, false},
	{regexp.MustCompile(`A4000`), 19200, 19200, 448, 1, false},
	{regexp.MustCompile(`A5000`), 27800, 27800, 768, 2, false},
	{regexp.MustCompile(`A6000`), 38700, 38700, 768, 2, false},
	{regexp.MustCompile(`A2000`), 8000, 8000, 288, 1, false},
}

func gpuSpec(g *InvGPU) {
	for _, r := range gpuRefs {
		if r.re.MatchString(g.Name) {
			g.FP32, g.FP16, g.BW, g.NVENC, g.Consumer, g.Reference = r.fp32, r.f16, r.bw, r.nvenc, r.consumer, true
			return
		}
	}
}

func peaks(inv *Inventory) map[string]any {
	p := map[string]any{}
	c := inv.CPU
	if c.MHz > 0 && c.Cores > 0 {
		ghz := c.MHz / 1000
		p["cpu_fp32_gflops"] = float64(c.Cores) * ghz * float64(c.FPC)
		p["cpu_fp64_gflops"] = float64(c.Cores) * ghz * float64(c.FPC) / 2
	}
	if inv.MemMTs > 0 && inv.MemCh > 0 {
		p["mem_bw_gbs"] = float64(inv.MemMTs) * 8 * float64(inv.MemCh) / 1000
	}
	var fp32, bw float64
	for _, g := range inv.GPUs {
		fp32 += g.FP32
		bw += g.BW
	}
	if _, ok := p["mem_bw_gbs"]; !ok {
		for _, g := range inv.GPUs {
			if g.Vendor == "Apple" && g.BW > 0 {
				p["mem_bw_gbs"] = g.BW
			}
		}
	}
	if fp32 > 0 {
		p["gpu_fp32_gflops"] = fp32
		p["gpu_mem_bw_gbs"] = bw
	}
	if len(inv.NICs) > 0 && inv.NICs[0].Speed > 0 {
		p["net_mbps"] = float64(inv.NICs[0].Speed)
	}
	return p
}
