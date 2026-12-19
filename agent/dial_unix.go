//go:build !windows

package main

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

func dockerSockets() []string {
	if h := os.Getenv("SOLIPOS_DOCKER_SOCK"); h != "" {
		return []string{h}
	}
	if h := os.Getenv("DOCKER_HOST"); strings.HasPrefix(h, "unix://") {
		return []string{strings.TrimPrefix(h, "unix://")}
	}
	home, _ := os.UserHomeDir()
	return []string{
		"/var/run/docker.sock",
		filepath.Join(home, ".colima", "default", "docker.sock"),
		filepath.Join(home, ".docker", "run", "docker.sock"),
		filepath.Join(home, ".orbstack", "run", "docker.sock"),
		"/run/user/" + strconv.Itoa(os.Getuid()) + "/docker.sock",
	}
}

func findSocket() string {
	for _, s := range dockerSockets() {
		if st, err := os.Stat(s); err == nil && st.Mode()&os.ModeSocket != 0 {
			return s
		}
	}
	return ""
}

func dialDocker(ctx context.Context) (net.Conn, error) {
	s := findSocket()
	if s == "" {
		return nil, os.ErrNotExist
	}
	var d net.Dialer
	return d.DialContext(ctx, "unix", s)
}

func dockerHostEnv() string {
	if s := findSocket(); s != "" {
		return "unix://" + s
	}
	return ""
}
