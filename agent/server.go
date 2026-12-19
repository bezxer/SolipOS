package main

import (
	"crypto/tls"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"runtime"
	"strings"
	"time"
)

type Agent struct {
	cfg         *Config
	fingerprint string
	started     time.Time
}

func logf(f string, a ...any) { log.Printf("[solipos-agent] "+f, a...) }

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(v)
}

func jsonErr(w http.ResponseWriter, code int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(map[string]string{"error": msg})
}

func (a *Agent) info() map[string]any {
	a.cfg.mu.Lock()
	paired := len(a.cfg.Peers) > 0
	a.cfg.mu.Unlock()
	return map[string]any{
		"id": a.cfg.ID, "name": a.cfg.Name, "os": runtime.GOOS, "arch": runtime.GOARCH, "version": Version,
		"port": a.cfg.Port, "paired": paired, "docker": dockerAvailable(), "appsDir": a.cfg.appsDir(), "sep": string(os.PathSeparator),
		"fingerprint": a.fingerprint,
	}
}

func run() {
	cfg, err := loadConfig()
	check(err)
	cert, fp, err := loadCert(cfg.dir)
	check(err)
	a := &Agent{cfg: cfg, fingerprint: fp, started: time.Now()}
	os.MkdirAll(cfg.appsDir(), 0o755)
	code, _ := currentCode(cfg)
	logf("v%s %s/%s id=%s name=%s port=%d", Version, runtime.GOOS, runtime.GOARCH, cfg.ID, cfg.Name, cfg.Port)
	if len(cfg.Peers) == 0 {
		logf("pairing code: %s", code)
	}
	cleanupOld()
	go startStats()
	monitor.start()
	go a.discovery()

	mux := http.NewServeMux()
	mux.HandleFunc("/api/agent/info", func(w http.ResponseWriter, r *http.Request) { writeJSON(w, a.info()) })
	mux.HandleFunc("/api/agent/pair", a.handlePair)
	secured := http.NewServeMux()
	secured.HandleFunc("/api/system", a.handleSystem)
	a.filesRoutes(secured)
	a.appsRoutes(secured)
	secured.HandleFunc("/ws/terminal", a.handleTerminal)
	secured.HandleFunc("/ws/metrics", a.handleMetrics)
	secured.HandleFunc("/api/agent/power", a.handlePower)
	secured.HandleFunc("/api/agent/update", a.handleUpdate)
	secured.HandleFunc("/api/agent/uninstall", a.handleUninstall)
	secured.HandleFunc("/api/agent/bench/net", a.handleNetBench)
	secured.HandleFunc("/docker/", a.handleDocker)
	secured.HandleFunc("/api/agent/docker/install", a.handleDockerInstall)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if !a.authorized(r) {
			jsonErr(w, 401, "unauthorized")
			return
		}
		secured.ServeHTTP(w, r)
	})

	ln, err := net.Listen("tcp", fmt.Sprintf(":%d", cfg.Port))
	check(err)
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 20 * time.Second}
	tl := tls.NewListener(ln, &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12})
	check(srv.Serve(tl))
}

func (a *Agent) handleSystem(w http.ResponseWriter, r *http.Request) {
	host, _ := os.Hostname()
	st := snapshot()
	out := map[string]any{
		"hostname": host, "cpus": runtime.NumCPU(), "cpuModel": st.CPUModel, "cpu": st.CPU,
		"mem":  map[string]uint64{"total": st.MemTotal, "free": st.MemFree},
		"load": st.Load, "uptime": st.Uptime, "kernel": st.Kernel, "os": runtime.GOOS, "arch": runtime.GOARCH, "agent": Version,
	}
	if st.DiskTotal > 0 {
		out["disk"] = map[string]uint64{"total": st.DiskTotal, "used": st.DiskTotal - st.DiskFree, "free": st.DiskFree}
	}
	out["docker"] = dockerInfo()
	writeJSON(w, out)
}

func trimPrefixPath(p, prefix string) string {
	p = strings.TrimPrefix(p, prefix)
	if !strings.HasPrefix(p, "/") {
		p = "/" + p
	}
	return p
}
