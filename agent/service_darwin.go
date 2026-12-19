//go:build darwin

package main

import (
	"os"
	"os/exec"
	"path/filepath"
)

func plistPath() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, "Library", "LaunchAgents", "dev.solipos.agent.plist")
}

func binPathDarwin() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, "Library", "Application Support", "SoliposAgent", "solipos-agent")
}

func serviceInstalled() bool { _, err := os.Stat(plistPath()); return err == nil }

func installService() error {
	bin := binPathDarwin()
	if err := copySelf(bin); err != nil {
		return err
	}
	plist := `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>dev.solipos.agent</string>
<key>ProgramArguments</key><array><string>` + bin + `</string><string>run</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
</dict></plist>
`
	os.MkdirAll(filepath.Dir(plistPath()), 0o755)
	if err := os.WriteFile(plistPath(), []byte(plist), 0o644); err != nil {
		return err
	}
	exec.Command("launchctl", "unload", plistPath()).Run()
	return exec.Command("launchctl", "load", "-w", plistPath()).Run()
}

func uninstallService() error {
	exec.Command("launchctl", "unload", plistPath()).Run()
	os.Remove(plistPath())
	return os.Remove(binPathDarwin())
}

func removeService() {
	os.Remove(binPathDarwin())
	os.Remove(binPathDarwin() + ".old")
	os.Remove(plistPath())
	exec.Command("launchctl", "remove", "dev.solipos.agent").Run()
}

func installedBin() string { return binPathDarwin() }
