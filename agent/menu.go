package main

import (
	"bufio"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strings"
)

func installedVersion() string {
	out, err := exec.Command(installedBin(), "version").Output()
	if err != nil {
		return ""
	}
	f := strings.Fields(string(out))
	if len(f) == 0 {
		return ""
	}
	return f[0]
}

func isAdmin() bool {
	if runtime.GOOS == "windows" {
		return exec.Command("net", "session").Run() == nil
	}
	return os.Geteuid() == 0
}

func elevate(arg string) bool {
	if runtime.GOOS != "windows" || isAdmin() {
		return false
	}
	exe := selfPath()
	err := exec.Command("powershell", "-NoProfile", "-Command", "Start-Process", "-FilePath", "'"+exe+"'", "-ArgumentList", "'"+arg+"'", "-Verb", "RunAs").Run()
	if err != nil {
		fmt.Println("Run this file as administrator.")
		return false
	}
	return true
}

func pause() {
	if runtime.GOOS == "windows" {
		fmt.Print("\nPress Enter to close")
		bufio.NewReader(os.Stdin).ReadString('\n')
	}
}

func autoMenu() {
	if runtime.GOOS == "windows" && !isAdmin() {
		if elevate("auto") {
			return
		}
		pause()
		return
	}
	fmt.Printf("SolipOS agent %s\n", Version)
	if !serviceInstalled() {
		if err := installService(); err != nil {
			fmt.Println("Could not install the service:", err)
			fmt.Println("Run it as administrator (Windows) or with sudo (Linux), or start it in the foreground with:", os.Args[0], "run")
			pause()
			return
		}
		fmt.Println("SolipOS agent installed and started.")
		printCode()
		pause()
		return
	}
	cur := installedVersion()
	if cur != Version {
		if cur == "" {
			cur = "?"
		}
		fmt.Printf("Installed agent %s → updating to %s\n", cur, Version)
		if err := installService(); err != nil {
			fmt.Println("Update failed:", err)
		} else {
			fmt.Println("Updated and restarted.")
		}
	} else {
		fmt.Printf("Installed and running: %s\n", cur)
	}
	in := bufio.NewReader(os.Stdin)
	for {
		fmt.Print("\n  1  Show pairing code\n  2  Reinstall\n  3  Remove agent\n  4  Remove agent and its settings\n  0  Exit\n\n> ")
		line, err := in.ReadString('\n')
		if err != nil {
			return
		}
		switch strings.TrimSpace(line) {
		case "1":
			printCode()
		case "2":
			if err := installService(); err != nil {
				fmt.Println("Failed:", err)
			} else {
				fmt.Println("Reinstalled and restarted.")
			}
		case "3", "4":
			fmt.Print("Remove the SolipOS agent from this computer? Containers keep running. [y/N] ")
			if a, _ := in.ReadString('\n'); !strings.HasPrefix(strings.ToLower(strings.TrimSpace(a)), "y") {
				continue
			}
			uninstallService()
			if strings.TrimSpace(line) == "4" {
				os.RemoveAll(configDir())
			}
			fmt.Println("SolipOS agent removed.")
			pause()
			return
		case "0", "":
			return
		}
	}
}
