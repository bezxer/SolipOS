//go:build windows

package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
)

func detached(cmdline string) {
	c := exec.Command("cmd", "/C", cmdline)
	c.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x00000008 | 0x00000200}
	c.Start()
}

func restartSelf(exe string) {
	if serviceInstalled() {
		detached(`timeout /t 3 /nobreak >nul & schtasks /Run /TN ` + taskName)
	} else {
		detached(`timeout /t 2 /nobreak >nul & start "" "` + exe + `" run`)
	}
	os.Exit(0)
}

func selfRemove(purge bool) {
	bin := binPathWin()
	exec.Command("schtasks", "/Delete", "/F", "/TN", taskName).Run()
	exec.Command("netsh", "advfirewall", "firewall", "delete", "rule", "name=SoliposAgent").Run()
	cmd := `timeout /t 2 /nobreak >nul & del /f /q "` + bin + `" "` + bin + `.old" & rmdir "` + filepath.Dir(bin) + `"`
	if purge {
		cmd += ` & rmdir /s /q "` + configDir() + `"`
	}
	detached(cmd)
	os.Exit(0)
}
