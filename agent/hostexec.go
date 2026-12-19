package main

import (
	"context"
	"os"
	"os/exec"
	"sync"
)

var hostTools sync.Map

func viaHost() bool { return os.Getenv("SOLIPOS_HOST_EXEC") == "nsenter" }

func hostHas(name string) bool {
	if !viaHost() {
		return false
	}
	if v, ok := hostTools.Load(name); ok {
		return v.(bool)
	}
	ok := exec.Command("nsenter", "-t", "1", "-m", "--", "sh", "-c", "command -v "+name).Run() == nil
	hostTools.Store(name, ok)
	return ok
}

func toolCmd(name string, args ...string) *exec.Cmd {
	if hostHas(name) {
		return exec.Command("nsenter", append([]string{"-t", "1", "-m", "-u", "-i", "-n", "-p", "--", name}, args...)...)
	}
	return exec.Command(name, args...)
}

func haveTool(name string, fallbacks ...string) string {
	if hostHas(name) {
		return name
	}
	if p, err := exec.LookPath(name); err == nil {
		return p
	}
	for _, c := range fallbacks {
		if _, err := os.Stat(c); err == nil {
			return c
		}
	}
	return ""
}

func toolCmdCtx(ctx context.Context, name string, args ...string) *exec.Cmd {
	if hostHas(name) {
		return exec.CommandContext(ctx, "nsenter", append([]string{"-t", "1", "-m", "-u", "-i", "-n", "-p", "--", name}, args...)...)
	}
	return exec.CommandContext(ctx, name, args...)
}
