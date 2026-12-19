//go:build linux

package main

import (
	"os"
	"strconv"
	"strings"
	"syscall"
)

var prevIdle, prevTotal uint64

func cpuTimes() (idle, total uint64) {
	b, _ := os.ReadFile("/proc/stat")
	f := strings.Fields(strings.SplitN(string(b), "\n", 2)[0])
	for i := 1; i < len(f) && i <= 8; i++ {
		v, _ := strconv.ParseUint(f[i], 10, 64)
		total += v
		if i == 4 || i == 5 {
			idle += v
		}
	}
	return
}

func collect() Stats {
	var s Stats
	idle, total := cpuTimes()
	if prevTotal > 0 && total > prevTotal {
		s.CPU = (1 - float64(idle-prevIdle)/float64(total-prevTotal)) * 100
	}
	prevIdle, prevTotal = idle, total
	if b, err := os.ReadFile("/proc/meminfo"); err == nil {
		for _, l := range strings.Split(string(b), "\n") {
			f := strings.Fields(l)
			if len(f) < 2 {
				continue
			}
			v, _ := strconv.ParseUint(f[1], 10, 64)
			switch f[0] {
			case "MemTotal:":
				s.MemTotal = v * 1024
			case "MemAvailable:":
				s.MemFree = v * 1024
			}
		}
	}
	if b, err := os.ReadFile("/proc/loadavg"); err == nil {
		for _, x := range strings.Fields(string(b))[:3] {
			v, _ := strconv.ParseFloat(x, 64)
			s.Load = append(s.Load, v)
		}
	}
	if b, err := os.ReadFile("/proc/uptime"); err == nil {
		s.Uptime, _ = strconv.ParseFloat(strings.Fields(string(b))[0], 64)
	}
	if b, err := os.ReadFile("/proc/cpuinfo"); err == nil {
		for _, l := range strings.Split(string(b), "\n") {
			if strings.HasPrefix(l, "model name") || strings.HasPrefix(l, "Model") {
				s.CPUModel = strings.TrimSpace(strings.SplitN(l, ":", 2)[1])
				break
			}
		}
	}
	var u syscall.Utsname
	if syscall.Uname(&u) == nil {
		var sb strings.Builder
		for _, c := range u.Release {
			if c == 0 {
				break
			}
			sb.WriteByte(byte(c))
		}
		s.Kernel = sb.String()
	}
	var fs syscall.Statfs_t
	if syscall.Statfs("/", &fs) == nil {
		used := (fs.Blocks - fs.Bfree) * uint64(fs.Bsize)
		s.DiskFree = fs.Bavail * uint64(fs.Bsize)
		s.DiskTotal = used + s.DiskFree
	}
	return s
}
