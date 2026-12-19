package main

import (
	"sync"
	"time"
)

type Stats struct {
	CPU                 float64
	CPUModel, Kernel    string
	MemTotal, MemFree   uint64
	DiskTotal, DiskFree uint64
	Load                []float64
	Uptime              float64
}

var statMu sync.Mutex
var lastStats Stats

func snapshot() Stats {
	statMu.Lock()
	defer statMu.Unlock()
	s := lastStats
	if s.Load == nil {
		s.Load = []float64{0, 0, 0}
	}
	return s
}

func startStats() {
	for {
		s := collect()
		statMu.Lock()
		lastStats = s
		statMu.Unlock()
		time.Sleep(2 * time.Second)
	}
}
