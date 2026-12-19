//go:build windows

package main

import (
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

var (
	kernel32          = windows.NewLazySystemDLL("kernel32.dll")
	procMemStatus     = kernel32.NewProc("GlobalMemoryStatusEx")
	procSystemTimes   = kernel32.NewProc("GetSystemTimes")
	procTickCount64   = kernel32.NewProc("GetTickCount64")
	prevIdle, prevAll uint64
)

type memStatusEx struct {
	Length, MemoryLoad                                 uint32
	TotalPhys, AvailPhys, TotalPageFile, AvailPageFile uint64
	TotalVirtual, AvailVirtual, AvailExtendedVirtual   uint64
}

func ft(f windows.Filetime) uint64 { return uint64(f.HighDateTime)<<32 | uint64(f.LowDateTime) }

func collect() Stats {
	var s Stats
	m := memStatusEx{Length: uint32(unsafe.Sizeof(memStatusEx{}))}
	if r, _, _ := procMemStatus.Call(uintptr(unsafe.Pointer(&m))); r != 0 {
		s.MemTotal, s.MemFree = m.TotalPhys, m.AvailPhys
	}
	var idle, kern, user windows.Filetime
	if r, _, _ := procSystemTimes.Call(uintptr(unsafe.Pointer(&idle)), uintptr(unsafe.Pointer(&kern)), uintptr(unsafe.Pointer(&user))); r != 0 {
		i, all := ft(idle), ft(kern)+ft(user)
		if prevAll > 0 && all > prevAll {
			s.CPU = (1 - float64(i-prevIdle)/float64(all-prevAll)) * 100
		}
		prevIdle, prevAll = i, all
	}
	if r, _, _ := procTickCount64.Call(); r != 0 {
		s.Uptime = float64(r) / 1000
	}
	if k, err := registry.OpenKey(registry.LOCAL_MACHINE, `HARDWARE\DESCRIPTION\System\CentralProcessor\0`, registry.QUERY_VALUE); err == nil {
		s.CPUModel, _, _ = k.GetStringValue("ProcessorNameString")
		k.Close()
	}
	v := windows.RtlGetVersion()
	s.Kernel = fmt.Sprintf("Windows %d.%d.%d", v.MajorVersion, v.MinorVersion, v.BuildNumber)
	var free, total, totalFree uint64
	if windows.GetDiskFreeSpaceEx(windows.StringToUTF16Ptr(`C:\`), &free, &total, &totalFree) == nil {
		s.DiskFree = free
		s.DiskTotal = (total - totalFree) + free
	}
	return s
}
