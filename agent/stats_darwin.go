//go:build darwin

package main

import (
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

var cpuRE = regexp.MustCompile(`([\d.]+)% idle`)
var lastCPU float64
var cpuAt time.Time

func sysctl(k string) string {
	b, _ := exec.Command("sysctl", "-n", k).Output()
	return strings.TrimSpace(string(b))
}

func collect() Stats {
	var s Stats
	s.MemTotal, _ = strconv.ParseUint(sysctl("hw.memsize"), 10, 64)
	page, _ := strconv.ParseUint(sysctl("hw.pagesize"), 10, 64)
	if b, err := exec.Command("vm_stat").Output(); err == nil {
		var free uint64
		for _, l := range strings.Split(string(b), "\n") {
			for _, k := range []string{"Pages free:", "Pages inactive:", "Pages speculative:", "Pages purgeable:"} {
				if strings.HasPrefix(l, k) {
					v, _ := strconv.ParseUint(strings.TrimSuffix(strings.TrimSpace(strings.TrimPrefix(l, k)), "."), 10, 64)
					free += v
				}
			}
		}
		s.MemFree = free * page
	}
	if time.Since(cpuAt) > 6*time.Second {
		if b, err := exec.Command("top", "-l", "2", "-n", "0", "-s", "1").Output(); err == nil {
			m := cpuRE.FindAllStringSubmatch(string(b), -1)
			if len(m) > 0 {
				idle, _ := strconv.ParseFloat(m[len(m)-1][1], 64)
				lastCPU = 100 - idle
			}
		}
		cpuAt = time.Now()
	}
	s.CPU = lastCPU
	s.CPUModel = sysctl("machdep.cpu.brand_string")
	s.Kernel = sysctl("kern.osrelease")
	for _, x := range strings.Fields(strings.Trim(sysctl("vm.loadavg"), "{} ")) {
		v, _ := strconv.ParseFloat(x, 64)
		s.Load = append(s.Load, v)
	}
	if m := regexp.MustCompile(`sec = (\d+)`).FindStringSubmatch(sysctl("kern.boottime")); m != nil {
		b, _ := strconv.ParseInt(m[1], 10, 64)
		s.Uptime = float64(time.Now().Unix() - b)
	}
	var fs syscall.Statfs_t
	if syscall.Statfs("/System/Volumes/Data", &fs) == nil || syscall.Statfs("/", &fs) == nil {
		used := (fs.Blocks - fs.Bfree) * uint64(fs.Bsize)
		s.DiskFree = fs.Bavail * uint64(fs.Bsize)
		s.DiskTotal = used + s.DiskFree
	}
	return s
}
