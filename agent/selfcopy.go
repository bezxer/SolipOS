package main

import (
	"io"
	"os"
	"path/filepath"
)

func copySelf(dst string) error {
	src, err := os.Executable()
	if err != nil {
		return err
	}
	if a, _ := filepath.EvalSymlinks(src); a == dst {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	tmp := dst + ".new"
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	out.Close()
	if err := os.Remove(dst); err != nil && !os.IsNotExist(err) {
		os.Remove(dst + ".old")
		os.Rename(dst, dst+".old")
	}
	return os.Rename(tmp, dst)
}
