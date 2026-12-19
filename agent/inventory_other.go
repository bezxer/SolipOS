//go:build !linux

package main

import (
	"encoding/json"
	"os/exec"
	"regexp"
	"runtime"
	"strings"
)

func maxFreqMHz() float64      { return 0 }
func cpuModelFallback() string { return "" }
func cacheSizes() (int64, int64) {
	return 0, 0
}
func readDisks() []InvDisk { return diskTotals() }

var appleChips = []struct {
	re       *regexp.Regexp
	bw, fp32 float64
}{
	{regexp.MustCompile(`M4 Max`), 546, 17000}, {regexp.MustCompile(`M4 Pro`), 273, 8500}, {regexp.MustCompile(`M4`), 120, 4300},
	{regexp.MustCompile(`M3 Max`), 400, 16300}, {regexp.MustCompile(`M3 Pro`), 150, 7400}, {regexp.MustCompile(`M3`), 100, 4100},
	{regexp.MustCompile(`M2 Ultra`), 800, 27200}, {regexp.MustCompile(`M2 Max`), 400, 13600}, {regexp.MustCompile(`M2 Pro`), 200, 6800}, {regexp.MustCompile(`M2`), 100, 3600},
	{regexp.MustCompile(`M1 Ultra`), 800, 21000}, {regexp.MustCompile(`M1 Max`), 400, 10400}, {regexp.MustCompile(`M1 Pro`), 200, 5200}, {regexp.MustCompile(`M1`), 68, 2600},
}

func otherGPUs(haveNvidia bool) []InvGPU {
	out := []InvGPU{}
	switch runtime.GOOS {
	case "darwin":
		b, err := exec.Command("system_profiler", "SPDisplaysDataType", "-json").Output()
		if err != nil {
			return out
		}
		var j struct {
			D []map[string]any `json:"SPDisplaysDataType"`
		}
		json.Unmarshal(b, &j)
		for _, d := range j.D {
			name, _ := d["sppci_model"].(string)
			g := InvGPU{Name: name, Vendor: "Apple"}
			if v, _ := d["spdisplays_vendor"].(string); v != "" && !strings.Contains(v, "Apple") {
				g.Vendor = strings.TrimPrefix(v, "sppci_vendor_")
			}
			for _, c := range appleChips {
				if c.re.MatchString(name) {
					g.FP32, g.FP16, g.BW, g.Reference = c.fp32, c.fp32, c.bw, true
					break
				}
			}
			out = append(out, g)
		}
	case "windows":
		var vc []struct {
			Name       string
			AdapterRAM uint32
		}
		if wmiQuery("SELECT Name, AdapterRAM FROM Win32_VideoController", &vc) == nil {
			for _, v := range vc {
				if haveNvidia && strings.Contains(v.Name, "NVIDIA") {
					continue
				}
				if strings.Contains(v.Name, "Basic Display") || strings.Contains(v.Name, "Remote") {
					continue
				}
				g := InvGPU{Name: v.Name, VRAM: int64(v.AdapterRAM)}
				for _, x := range []string{"AMD", "Intel", "NVIDIA"} {
					if strings.Contains(v.Name, x) || (x == "AMD" && strings.Contains(v.Name, "Radeon")) {
						g.Vendor = x
					}
				}
				out = append(out, g)
			}
		}
	}
	return out
}

func readDIMMs() []InvDIMM {
	out := []InvDIMM{}
	if runtime.GOOS != "windows" {
		return out
	}
	var pm []struct {
		Capacity             uint64
		ConfiguredClockSpeed uint32
		Speed                uint32
		DeviceLocator        string
		BankLabel            string
		Manufacturer         string
		SMBIOSMemoryType     uint32
	}
	if wmiQuery("SELECT Capacity, ConfiguredClockSpeed, Speed, DeviceLocator, BankLabel, Manufacturer, SMBIOSMemoryType FROM Win32_PhysicalMemory", &pm) != nil {
		return out
	}
	types := map[uint32]string{24: "DDR3", 26: "DDR4", 34: "DDR5", 30: "LPDDR4", 35: "LPDDR5"}
	for _, m := range pm {
		sp := int(m.ConfiguredClockSpeed)
		if sp == 0 {
			sp = int(m.Speed)
		}
		out = append(out, InvDIMM{Size: int64(m.Capacity), Speed: sp, Type: types[m.SMBIOSMemoryType], Slot: strings.TrimSpace(m.BankLabel + " " + m.DeviceLocator), Vendor: m.Manufacturer})
	}
	return out
}
