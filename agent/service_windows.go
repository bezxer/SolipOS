//go:build windows

package main

import (
	"os"
	"os/exec"
	"path/filepath"
)

const taskName = "SoliposAgent"

func binPathWin() string {
	return filepath.Join(os.Getenv("ProgramFiles"), "SoliposAgent", "solipos-agent.exe")
}

func serviceInstalled() bool { return exec.Command("schtasks", "/Query", "/TN", taskName).Run() == nil }

func installService() error {
	bin := binPathWin()
	exec.Command("schtasks", "/End", "/TN", taskName).Run()
	if err := copySelf(bin); err != nil {
		return err
	}
	exec.Command("netsh", "advfirewall", "firewall", "delete", "rule", "name=SoliposAgent").Run()
	exec.Command("netsh", "advfirewall", "firewall", "add", "rule", "name=SoliposAgent", "dir=in", "action=allow", "program="+bin, "enable=yes").Run()
	if err := exec.Command("schtasks", "/Create", "/F", "/TN", taskName, "/SC", "ONSTART", "/RU", "SYSTEM", "/RL", "HIGHEST", "/TR", `"`+bin+`" run`).Run(); err != nil {
		return err
	}
	return exec.Command("schtasks", "/Run", "/TN", taskName).Run()
}

func uninstallService() error {
	exec.Command("schtasks", "/End", "/TN", taskName).Run()
	exec.Command("schtasks", "/Delete", "/F", "/TN", taskName).Run()
	exec.Command("netsh", "advfirewall", "firewall", "delete", "rule", "name=SoliposAgent").Run()
	return os.Remove(binPathWin())
}

func installedBin() string { return binPathWin() }
