//go:build linux

package main

import (
	"errors"
	"os"
	"os/exec"
)

const unitPath = "/etc/systemd/system/solipos-agent.service"
const binPath = "/usr/local/bin/solipos-agent"

func serviceInstalled() bool { _, err := os.Stat(unitPath); return err == nil }

func installService() error {
	if os.Geteuid() != 0 {
		return errors.New("root is required")
	}
	if err := copySelf(binPath); err != nil {
		return err
	}
	unit := "[Unit]\nDescription=SolipOS agent\nAfter=network-online.target docker.service\nWants=network-online.target\n\n[Service]\nExecStart=" + binPath + " run\nRestart=always\nRestartSec=3\n\n[Install]\nWantedBy=multi-user.target\n"
	if err := os.WriteFile(unitPath, []byte(unit), 0o644); err != nil {
		return err
	}
	exec.Command("systemctl", "daemon-reload").Run()
	return exec.Command("systemctl", "enable", "--now", "solipos-agent").Run()
}

func uninstallService() error {
	exec.Command("systemctl", "disable", "--now", "solipos-agent").Run()
	os.Remove(unitPath)
	exec.Command("systemctl", "daemon-reload").Run()
	return os.Remove(binPath)
}

func removeService() {
	os.Remove(binPath)
	os.Remove(binPath + ".old")
	os.Remove(unitPath)
	exec.Command("systemctl", "daemon-reload").Run()
	exec.Command("systemctl", "disable", "solipos-agent").Run()
	exec.Command("systemctl", "stop", "solipos-agent").Run()
}

func installedBin() string { return binPath }
