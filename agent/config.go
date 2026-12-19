package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"sync"
)

type Peer struct {
	ServerID   string `json:"serverId"`
	ServerName string `json:"serverName"`
	TokenHash  string `json:"tokenHash"`
	Paired     int64  `json:"paired"`
}

type Config struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Port  int    `json:"port"`
	Peers []Peer `json:"peers"`
	dir   string
	mu    sync.Mutex
}

func configDir() string {
	if d := os.Getenv("SOLIPOS_AGENT_DIR"); d != "" {
		return d
	}
	switch runtime.GOOS {
	case "windows":
		return filepath.Join(os.Getenv("ProgramData"), "SoliposAgent")
	case "darwin":
		home, _ := os.UserHomeDir()
		return filepath.Join(home, "Library", "Application Support", "SoliposAgent")
	default:
		if os.Geteuid() == 0 {
			return "/var/lib/solipos-agent"
		}
		home, _ := os.UserHomeDir()
		return filepath.Join(home, ".solipos-agent")
	}
}

func randHex(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return hex.EncodeToString(b)
}

func loadConfig() (*Config, error) {
	dir := configDir()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	c := &Config{dir: dir}
	if b, err := os.ReadFile(filepath.Join(dir, "agent.json")); err == nil {
		json.Unmarshal(b, c)
	}
	changed := false
	if c.ID == "" {
		c.ID, changed = randHex(8), true
	}
	if c.Name == "" {
		c.Name, _ = os.Hostname()
		changed = true
	}
	if p, _ := strconv.Atoi(os.Getenv("SOLIPOS_AGENT_PORT")); p > 0 {
		c.Port = p
	} else if c.Port == 0 {
		c.Port, changed = 7747, true
	}
	if changed {
		return c, c.save()
	}
	return c, nil
}

func (c *Config) save() error {
	b, _ := json.MarshalIndent(c, "", "  ")
	tmp := filepath.Join(c.dir, "agent.json.tmp")
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, filepath.Join(c.dir, "agent.json"))
}

func (c *Config) appsDir() string {
	if d := os.Getenv("SOLIPOS_AGENT_APPS"); d != "" {
		return d
	}
	if runtime.GOOS == "linux" && os.Geteuid() == 0 {
		return "/opt/solipos-agent/apps"
	}
	return filepath.Join(c.dir, "apps")
}
