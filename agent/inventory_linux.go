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
)

func maxFreqMHz() float64 {
	v, ok := readNum(sysPath("devices", "system", "cpu", "cpu0", "cpufreq", "cpuinfo_max_freq"))
	if !ok {
		return 0
	}
	return v / 1000
}

func cpuModelFallback() string {
	if m := readStr(procPath("device-tree", "model")); m != "" {
		return strings.Trim(m, "\x00")
	}
	return readStr("/sys/firmware/devicetree/base/model")
}

func parseSize(s string) int64 {
	s = strings.TrimSpace(strings.ToUpper(s))
	mult := int64(1)
	switch {
	case strings.HasSuffix(s, "K"):
		mult, s = 1024, strings.TrimSuffix(s, "K")
	case strings.HasSuffix(s, "M"):
		mult, s = 1<<20, strings.TrimSuffix(s, "M")
	}
	n, _ := strconv.ParseInt(s, 10, 64)
	return n * mult
}

func cacheSizes() (l2, l3 int64) {
	dirs, _ := filepath.Glob(sysPath("devices", "system", "cpu", "cpu0", "cache", "index*"))
	for _, d := range dirs {
		lvl := readStr(filepath.Join(d, "level"))
		size := parseSize(readStr(filepath.Join(d, "size")))
		if lvl == "2" {
			l2 = size
		} else if lvl == "3" {
			l3 = size
		}
	}
	return
}

var reDmiSize = regexp.MustCompile(`(?i)^(\d+)\s*(MB|GB|TB)`)

func readDIMMs() []InvDIMM {
	out := []InvDIMM{}
	bin := haveTool("dmidecode", "/usr/sbin/dmidecode")
	if bin == "" {
		return out
	}
	b, err := toolCmd(bin, "-t", "17").Output()
	if err != nil {
		return out
	}
	eccOK := false
	if e, err := toolCmd(bin, "-t", "16").Output(); err == nil {
		s := string(e)
		eccOK = strings.Contains(s, "Error Correction Type:") && !strings.Contains(s, "Error Correction Type: None")
	}
	for _, blk := range strings.Split(string(b), "\n\n") {
		if !strings.Contains(blk, "Memory Device") {
			continue
		}
		f := map[string]string{}
		for _, l := range strings.Split(blk, "\n") {
			if i := strings.Index(l, ":"); i > 0 {
				f[strings.TrimSpace(l[:i])] = strings.TrimSpace(l[i+1:])
			}
		}
		m := reDmiSize.FindStringSubmatch(f["Size"])
		if m == nil {
			continue
		}
		n, _ := strconv.ParseInt(m[1], 10, 64)
		size := n << 20
		if strings.EqualFold(m[2], "GB") {
			size = n << 30
		} else if strings.EqualFold(m[2], "TB") {
			size = n << 40
		}
		speed := atoi(strings.Fields(f["Configured Memory Speed"] + " 0")[0])
		if speed == 0 {
			speed = atoi(strings.Fields(f["Speed"] + " 0")[0])
		}
		slot := f["Locator"]
		if bl := f["Bank Locator"]; bl != "" && !strings.Contains(slot, bl) {
			slot = bl + " " + slot
		}
		vendor := f["Manufacturer"]
		if strings.Contains(strings.ToLower(vendor), "unknown") || strings.HasPrefix(vendor, "0000") {
			vendor = ""
		}
		out = append(out, InvDIMM{Size: size, Speed: speed, Type: f["Type"], Slot: slot, Vendor: vendor, ECC: eccOK && f["Total Width"] != f["Data Width"]})
	}
	return out
}

func readDisks() []InvDisk {
	out := []InvDisk{}
	dirs, _ := filepath.Glob(sysPath("block", "*"))
	for _, d := range dirs {
		name := filepath.Base(d)
		if !wholeDisk(name) {
			continue
		}
		sz, _ := readNum(filepath.Join(d, "size"))
		if sz*512 < 1<<30 {
			continue
		}
		model := strings.TrimSpace(readStr(filepath.Join(d, "device", "model")))
		kind := "ssd"
		if rot, _ := readNum(filepath.Join(d, "queue", "rotational")); rot == 1 {
			kind = "hdd"
		}
		switch {
		case strings.HasPrefix(name, "nvme"):
			kind = "nvme"
		case strings.HasPrefix(name, "vd") || strings.HasPrefix(name, "xvd"):
			kind = "virtual"
		case strings.HasPrefix(name, "mmcblk"):
			kind = "sd"
		}
		out = append(out, InvDisk{Name: name, Model: model, Size: int64(sz) * 512, Kind: kind})
	}
	sort.Slice(out, func(a, b int) bool { return out[a].Name < out[b].Name })
	return out
}

func otherGPUs(haveNvidia bool) []InvGPU {
	out := []InvGPU{}
	cards, _ := filepath.Glob(sysPath("class", "drm", "card[0-9]"))
	for _, c := range cards {
		v := readStr(filepath.Join(c, "device", "vendor"))
		dev := readStr(filepath.Join(c, "device", "device"))
		g := InvGPU{}
		switch v {
		case "0x1002":
			g.Vendor = "AMD"
		case "0x8086":
			g.Vendor = "Intel"
		case "0x10de":
			if haveNvidia {
				continue
			}
			g.Vendor = "NVIDIA"
		default:
			continue
		}
		g.Name = readStr(filepath.Join(c, "device", "product_name"))
		if g.Name == "" {
			g.Name = fmt.Sprintf("%s %s", g.Vendor, strings.TrimPrefix(dev, "0x"))
		}
		if vr, ok := readNum(filepath.Join(c, "device", "mem_info_vram_total")); ok {
			g.VRAM = int64(vr)
		}
		if _, err := os.Stat(filepath.Join(c, "device")); err == nil {
			out = append(out, g)
		}
	}
	return out
}
