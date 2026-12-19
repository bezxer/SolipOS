//go:build !windows

package main

import (
	"os"
	"syscall"
)

func restartSelf(exe string) {
	if err := syscall.Exec(exe, os.Args, os.Environ()); err != nil {
		os.Exit(1)
	}
}
