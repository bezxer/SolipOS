package main

import (
	"fmt"
	"log"
	"os"
	"runtime"
)

const Version = "0.7.3"

func main() {
	cmd := "auto"
	if len(os.Args) > 1 {
		cmd = os.Args[1]
	}
	switch cmd {
	case "run":
		run()
	case "install":
		check(installService())
		fmt.Println("SolipOS agent installed and started.")
		printCode()
	case "remove":
		if serviceInstalled() {
			uninstallService()
		}
		os.RemoveAll(configDir())
		fmt.Println("SolipOS agent and its data removed.")
	case "uninstall":
		check(uninstallService())
		fmt.Println("SolipOS agent removed.")
	case "code":
		printCode()
	case "collect":
		runCollect()
	case "version":
		fmt.Println(Version, runtime.GOOS+"/"+runtime.GOARCH)
	case "auto":
		autoMenu()
	default:
		fmt.Println("usage: solipos-agent [run|install|uninstall|remove|code|version]")
		os.Exit(2)
	}
}

func printCode() {
	cfg, err := loadConfig()
	check(err)
	code, err := currentCode(cfg)
	check(err)
	fmt.Printf("\nDevice: %s\nPairing code: %s %s\n", cfg.Name, code[:3], code[3:])
	fmt.Println("Open SolipOS on your server, go to Machines and enter this code.")
}

func check(err error) {
	if err != nil {
		log.Fatal(err)
	}
}
