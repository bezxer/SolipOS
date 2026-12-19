//go:build !windows

package main

import (
	"os"
	"os/exec"
	"os/user"
	"runtime"
	"strings"
	"syscall"

	"github.com/creack/pty"
)

type unixShell struct {
	f   *os.File
	cmd *exec.Cmd
}

func (s *unixShell) Read(b []byte) (int, error)  { return s.f.Read(b) }
func (s *unixShell) Write(b []byte) (int, error) { return s.f.Write(b) }
func (s *unixShell) Resize(c, r int) error {
	return pty.Setsize(s.f, &pty.Winsize{Cols: uint16(c), Rows: uint16(r)})
}
func (s *unixShell) Close() error {
	if s.cmd.Process != nil {
		s.cmd.Process.Signal(syscall.SIGHUP)
	}
	err := s.f.Close()
	go s.cmd.Wait()
	return err
}

func startShell(cols, rows int) (shellProc, error) {
	shell := os.Getenv("SHELL")
	home, _ := os.UserHomeDir()
	if u, err := user.Current(); err == nil && u.HomeDir != "" {
		home = u.HomeDir
	}
	if shell == "" {
		for _, c := range []string{"/bin/bash", "/bin/zsh", "/bin/sh"} {
			if _, err := os.Stat(c); err == nil {
				shell = c
				break
			}
		}
	}
	cmd := exec.Command(shell, "-l")
	cmd.Dir = home
	cmd.Env = append(os.Environ(), "TERM=xterm-256color", "HOME="+home, "LANG="+utf8Locale())
	f, err := pty.StartWithSize(cmd, &pty.Winsize{Cols: uint16(cols), Rows: uint16(rows)})
	if err != nil {
		return nil, err
	}
	return &unixShell{f: f, cmd: cmd}, nil
}

// utf8Locale picks a UTF-8 locale for the shell. Services start without LANG, and in the POSIX locale bash treats
// every Cyrillic letter as several characters (garbage on screen, Backspace eating the prompt).
func utf8Locale() string {
	isUTF8 := func(l string) bool {
		u := strings.ToLower(l)
		return strings.Contains(u, "utf-8") || strings.Contains(u, "utf8")
	}
	cands := []string{os.Getenv("LANG")}
	for _, f := range []string{"/etc/default/locale", "/etc/locale.conf"} {
		b, _ := os.ReadFile(f)
		for _, l := range strings.Split(string(b), "\n") {
			if v, ok := strings.CutPrefix(strings.TrimSpace(l), "LANG="); ok {
				cands = append(cands, strings.Trim(v, `"'`))
			}
		}
	}
	out, _ := exec.Command("locale", "-a").Output()
	have := map[string]bool{}
	for _, l := range strings.Fields(strings.ToLower(string(out))) {
		have[strings.ReplaceAll(l, "-", "")] = true
	}
	norm := func(l string) string { return strings.ReplaceAll(strings.ToLower(l), "-", "") }
	for _, c := range cands {
		if c != "" && isUTF8(c) && (len(have) == 0 || have[norm(c)]) {
			return c
		}
	}
	if runtime.GOOS == "darwin" || (!have["c.utf8"] && have["en_us.utf8"]) {
		return "en_US.UTF-8"
	}
	return "C.UTF-8"
}
