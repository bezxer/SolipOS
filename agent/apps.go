package main

import (
	"archive/tar"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
)

var appNameRE = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,39}$`)

func composeCmd() (string, []string) {
	docker := lookTool("docker")
	if exec.Command(docker, "compose", "version").Run() == nil {
		return docker, []string{"compose"}
	}
	if p := lookTool("docker-compose"); p != "docker-compose" {
		return p, nil
	}
	return docker, []string{"compose"}
}

func (a *Agent) appsRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/agent/apps", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, map[string]any{"appsDir": a.cfg.appsDir(), "sep": string(os.PathSeparator)})
	})
	mux.HandleFunc("PUT /api/agent/apps/{name}", func(w http.ResponseWriter, r *http.Request) {
		dir, ok := a.appDir(w, r)
		if !ok {
			return
		}
		if err := untar(r.Body, dir); err != nil {
			jsonErr(w, 400, err.Error())
			return
		}
		writeJSON(w, map[string]bool{"ok": true})
	})
	mux.HandleFunc("DELETE /api/agent/apps/{name}", func(w http.ResponseWriter, r *http.Request) {
		dir, ok := a.appDir(w, r)
		if !ok {
			return
		}
		os.RemoveAll(dir)
		writeJSON(w, map[string]bool{"ok": true})
	})
	mux.HandleFunc("POST /api/agent/apps/{name}/compose", func(w http.ResponseWriter, r *http.Request) {
		dir, ok := a.appDir(w, r)
		if !ok {
			return
		}
		var b struct {
			Project string   `json:"project"`
			File    string   `json:"file"`
			Args    []string `json:"args"`
		}
		if json.NewDecoder(r.Body).Decode(&b) != nil || !appNameRE.MatchString(b.Project) || !safeRel(b.File) {
			jsonErr(w, 400, "bad_request")
			return
		}
		out := startStream(w)
		bin, pre := composeCmd()
		args := append(append(pre, "-p", b.Project, "-f", b.File), b.Args...)
		code := runStream(out, dir, dockerEnv(), bin, args...)
		fmt.Fprintf(out, "\n__EXIT__ %d\n", code)
	})
	mux.HandleFunc("GET /api/agent/tar", func(w http.ResponseWriter, r *http.Request) {
		rp, err := realPath(r.URL.Query().Get("path"))
		if err != nil || rp == "" {
			fsFail(w, fsErr{400, "bad_path"})
			return
		}
		if _, err := os.Stat(rp); err != nil {
			fsFail(w, err)
			return
		}
		w.Header().Set("Content-Type", "application/gzip")
		writeTar(w, rp)
	})
	mux.HandleFunc("PUT /api/agent/untar", func(w http.ResponseWriter, r *http.Request) {
		rp, err := realPath(r.URL.Query().Get("path"))
		if err != nil || rp == "" {
			fsFail(w, fsErr{400, "bad_path"})
			return
		}
		if err := untar(r.Body, rp); err != nil {
			jsonErr(w, 400, err.Error())
			return
		}
		writeJSON(w, map[string]bool{"ok": true})
	})
}

func (a *Agent) appDir(w http.ResponseWriter, r *http.Request) (string, bool) {
	name := r.PathValue("name")
	if !appNameRE.MatchString(name) {
		jsonErr(w, 400, "bad_app_name")
		return "", false
	}
	return filepath.Join(a.cfg.appsDir(), name), true
}

func writeTar(w io.Writer, root string) error {
	gz := gzip.NewWriter(w)
	tw := tar.NewWriter(gz)
	defer gz.Close()
	defer tw.Close()
	return filepath.Walk(root, func(p string, fi os.FileInfo, err error) error {
		if err != nil {
			return nil
		}
		rel, _ := filepath.Rel(root, p)
		if rel == "." {
			if !fi.IsDir() {
				rel = fi.Name()
			} else {
				return nil
			}
		}
		link := ""
		if fi.Mode()&os.ModeSymlink != 0 {
			link, _ = os.Readlink(p)
		} else if !fi.Mode().IsRegular() && !fi.IsDir() {
			return nil
		}
		h, err := tar.FileInfoHeader(fi, link)
		if err != nil {
			return nil
		}
		h.Name = filepath.ToSlash(rel)
		if fi.IsDir() {
			h.Name += "/"
		}
		if err := tw.WriteHeader(h); err != nil {
			return err
		}
		if fi.Mode().IsRegular() {
			f, err := os.Open(p)
			if err != nil {
				return nil
			}
			io.Copy(tw, f)
			f.Close()
		}
		return nil
	})
}

func untar(r io.Reader, dest string) error {
	gz, err := gzip.NewReader(r)
	if err != nil {
		return err
	}
	tr := tar.NewReader(gz)
	if err := os.MkdirAll(dest, 0o755); err != nil {
		return err
	}
	clean := filepath.Clean(dest) + string(os.PathSeparator)
	for {
		h, err := tr.Next()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		target := filepath.Join(dest, filepath.FromSlash(h.Name))
		if target+string(os.PathSeparator) != clean && !strings.HasPrefix(target, clean) {
			return fmt.Errorf("unsafe path: %s", h.Name)
		}
		mode := os.FileMode(h.Mode).Perm()
		switch h.Typeflag {
		case tar.TypeDir:
			os.MkdirAll(target, mode|0o700)
		case tar.TypeSymlink:
			os.MkdirAll(filepath.Dir(target), 0o755)
			os.Remove(target)
			os.Symlink(h.Linkname, target)
		case tar.TypeReg:
			os.MkdirAll(filepath.Dir(target), 0o755)
			f, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode|0o600)
			if err != nil {
				return err
			}
			_, err = io.Copy(f, tr)
			f.Close()
			if err != nil {
				return err
			}
			os.Chtimes(target, h.ModTime, h.ModTime)
			if h.Uid > 0 || h.Gid > 0 {
				os.Lchown(target, h.Uid, h.Gid)
			}
		}
	}
}

// a compose file inside the app folder, possibly in a subfolder (deploy/docker-compose.yml), never outside it
func safeRel(p string) bool {
	if p == "" || strings.Contains(p, `\`) || filepath.IsAbs(p) {
		return false
	}
	c := filepath.Clean(filepath.FromSlash(p))
	return c != "." && c != ".." && !strings.HasPrefix(c, ".."+string(filepath.Separator))
}
