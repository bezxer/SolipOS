package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

func selfPath() string {
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	if r, err := filepath.EvalSymlinks(exe); err == nil {
		return r
	}
	return exe
}

func (a *Agent) handleUpdate(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPut {
		jsonErr(w, 405, "method")
		return
	}
	exe := selfPath()
	if exe == "" {
		jsonErr(w, 500, "no_exe")
		return
	}
	tmp := exe + ".new"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		jsonErr(w, 500, err.Error())
		return
	}
	h := sha256.New()
	_, err = io.Copy(io.MultiWriter(f, h), io.LimitReader(r.Body, 256<<20))
	f.Close()
	if err != nil || hex.EncodeToString(h.Sum(nil)) != strings.ToLower(r.Header.Get("x-sha256")) {
		os.Remove(tmp)
		jsonErr(w, 400, "bad_checksum")
		return
	}
	if out, err := exec.Command(tmp, "version").Output(); err != nil || !strings.Contains(string(out), "/") {
		os.Remove(tmp)
		jsonErr(w, 400, "bad_binary")
		return
	}
	os.Remove(exe + ".old")
	if err := os.Rename(exe, exe+".old"); err != nil {
		os.Remove(tmp)
		jsonErr(w, 500, err.Error())
		return
	}
	if err := os.Rename(tmp, exe); err != nil {
		os.Rename(exe+".old", exe)
		jsonErr(w, 500, err.Error())
		return
	}
	writeJSON(w, map[string]any{"ok": true})
	if fl, ok := w.(http.Flusher); ok {
		fl.Flush()
	}
	logf("updated, restarting")
	go func() { time.Sleep(700 * time.Millisecond); restartSelf(exe) }()
}

func (a *Agent) handleUninstall(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		jsonErr(w, 405, "method")
		return
	}
	var req struct {
		Purge bool `json:"purge"`
	}
	json.NewDecoder(r.Body).Decode(&req)
	writeJSON(w, map[string]any{"ok": true})
	if fl, ok := w.(http.Flusher); ok {
		fl.Flush()
	}
	logf("removing the agent")
	go func() { time.Sleep(700 * time.Millisecond); selfRemove(req.Purge) }()
}

func cleanupOld() {
	if exe := selfPath(); exe != "" {
		os.Remove(exe + ".old")
		os.Remove(exe + ".new")
	}
}
