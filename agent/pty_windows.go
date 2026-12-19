//go:build windows

package main

import (
	"os"
	"os/exec"

	"github.com/UserExistsError/conpty"
)

type winShell struct{ c *conpty.ConPty }

func (s *winShell) Read(b []byte) (int, error)  { return s.c.Read(b) }
func (s *winShell) Write(b []byte) (int, error) { return s.c.Write(b) }
func (s *winShell) Resize(c, r int) error       { return s.c.Resize(c, r) }
func (s *winShell) Close() error                { return s.c.Close() }

func startShell(cols, rows int) (shellProc, error) {
	shell := "powershell.exe -NoLogo"
	if p, err := exec.LookPath("pwsh.exe"); err == nil {
		shell = `"` + p + `" -NoLogo`
	}
	dir := os.Getenv("USERPROFILE")
	if dir == "" {
		dir = `C:\`
	}
	c, err := conpty.Start(shell, conpty.ConPtyDimensions(cols, rows), conpty.ConPtyWorkDir(dir))
	if err != nil {
		return nil, err
	}
	return &winShell{c: c}, nil
}
