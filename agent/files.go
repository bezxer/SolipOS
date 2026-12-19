package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
)

const maxEdit = 5 << 20

type fsErr struct {
	code int
	msg  string
}

func (e fsErr) Error() string { return e.msg }

var reChunkID = regexp.MustCompile(`^[a-z0-9]{8,40}$`)

func virtClean(p string) string { return path.Clean("/" + strings.ReplaceAll(p, "\\", "/")) }

func realPath(p string) (string, error) {
	v := virtClean(p)
	if runtime.GOOS != "windows" {
		return filepath.FromSlash(v), nil
	}
	if v == "/" {
		return "", nil
	}
	parts := strings.SplitN(strings.TrimPrefix(v, "/"), "/", 2)
	if len(parts[0]) != 2 || parts[0][1] != ':' {
		return "", fsErr{400, "bad_path"}
	}
	rest := ""
	if len(parts) == 2 {
		rest = parts[1]
	}
	return filepath.FromSlash(strings.ToUpper(parts[0]) + "/" + rest), nil
}

func fsFail(w http.ResponseWriter, err error) {
	var fe fsErr
	switch {
	case errors.As(err, &fe):
		jsonErr(w, fe.code, fe.msg)
	case os.IsNotExist(err):
		jsonErr(w, 404, err.Error())
	case os.IsPermission(err):
		jsonErr(w, 403, err.Error())
	case os.IsExist(err):
		jsonErr(w, 409, "exists")
	default:
		jsonErr(w, 500, err.Error())
	}
}

type entry struct {
	Name  string  `json:"name"`
	Dir   bool    `json:"dir"`
	Link  bool    `json:"link"`
	Size  *int64  `json:"size"`
	Mtime *int64  `json:"mtime"`
	Mode  *string `json:"mode"`
}

func drives() []entry {
	var out []entry
	for c := 'A'; c <= 'Z'; c++ {
		if _, err := os.Stat(string(c) + ":\\"); err == nil {
			out = append(out, entry{Name: string(c) + ":", Dir: true})
		}
	}
	return out
}

func (a *Agent) filesRoutes(mux *http.ServeMux) {
	mux.HandleFunc("/api/files", func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Query().Get("path")
		rp, err := realPath(p)
		if err != nil {
			fsFail(w, err)
			return
		}
		if r.Method == http.MethodDelete {
			if rp == "" || filepath.Dir(rp) == rp {
				jsonErr(w, 400, "root")
				return
			}
			if err := os.RemoveAll(rp); err != nil {
				fsFail(w, err)
				return
			}
			writeJSON(w, map[string]bool{"ok": true})
			return
		}
		var list []entry
		if rp == "" {
			list = drives()
		} else {
			ds, err := os.ReadDir(rp)
			if err != nil {
				fsFail(w, err)
				return
			}
			for _, d := range ds {
				e := entry{Name: d.Name(), Dir: d.IsDir(), Link: d.Type()&os.ModeSymlink != 0}
				if st, err := os.Stat(filepath.Join(rp, d.Name())); err == nil {
					sz, mt, md := st.Size(), st.ModTime().UnixMilli(), fmt.Sprintf("%o", st.Mode().Perm())
					e.Dir, e.Size, e.Mtime, e.Mode = st.IsDir(), &sz, &mt, &md
				}
				list = append(list, e)
			}
		}
		sort.Slice(list, func(i, j int) bool {
			if list[i].Dir != list[j].Dir {
				return list[i].Dir
			}
			return strings.ToLower(list[i].Name) < strings.ToLower(list[j].Name)
		})
		if list == nil {
			list = []entry{}
		}
		writeJSON(w, map[string]any{"path": virtClean(p), "entries": list})
	})
	mux.HandleFunc("/api/files/read", func(w http.ResponseWriter, r *http.Request) {
		rp, err := realPath(r.URL.Query().Get("path"))
		if err == nil && rp == "" {
			err = fsErr{400, "is_dir"}
		}
		if err != nil {
			fsFail(w, err)
			return
		}
		st, err := os.Stat(rp)
		if err != nil {
			fsFail(w, err)
			return
		}
		if st.IsDir() {
			jsonErr(w, 400, "is_dir")
			return
		}
		if st.Size() > maxEdit {
			jsonErr(w, 413, "too_big")
			return
		}
		b, err := os.ReadFile(rp)
		if err != nil {
			fsFail(w, err)
			return
		}
		head := b
		if len(head) > 8000 {
			head = head[:8000]
		}
		if bytes.IndexByte(head, 0) >= 0 {
			jsonErr(w, 415, "binary")
			return
		}
		writeJSON(w, map[string]string{"content": string(b)})
	})
	mux.HandleFunc("/api/files/write", func(w http.ResponseWriter, r *http.Request) {
		var b struct {
			Path    string `json:"path"`
			Content string `json:"content"`
			Create  bool   `json:"create"`
		}
		json.NewDecoder(r.Body).Decode(&b)
		rp, err := realPath(b.Path)
		if err != nil || rp == "" {
			fsFail(w, fsErr{400, "bad_path"})
			return
		}
		flag := os.O_WRONLY | os.O_CREATE | os.O_TRUNC
		if b.Create {
			flag |= os.O_EXCL
		}
		f, err := os.OpenFile(rp, flag, 0o644)
		if err != nil {
			fsFail(w, err)
			return
		}
		f.WriteString(b.Content)
		f.Close()
		writeJSON(w, map[string]bool{"ok": true})
	})
	mux.HandleFunc("/api/files/mkdir", func(w http.ResponseWriter, r *http.Request) {
		var b struct{ Path string }
		json.NewDecoder(r.Body).Decode(&b)
		rp, err := realPath(b.Path)
		if err != nil || rp == "" {
			fsFail(w, fsErr{400, "bad_path"})
			return
		}
		if err := os.MkdirAll(rp, 0o755); err != nil {
			fsFail(w, err)
			return
		}
		writeJSON(w, map[string]bool{"ok": true})
	})
	mux.HandleFunc("/api/files/rename", func(w http.ResponseWriter, r *http.Request) {
		var b struct{ From, To string }
		json.NewDecoder(r.Body).Decode(&b)
		src, e1 := realPath(b.From)
		dst, e2 := realPath(b.To)
		if e1 != nil || e2 != nil || src == "" || dst == "" {
			fsFail(w, fsErr{400, "bad_path"})
			return
		}
		if _, err := os.Lstat(dst); err == nil {
			jsonErr(w, 409, "exists")
			return
		}
		if err := os.Rename(src, dst); err != nil {
			fsFail(w, err)
			return
		}
		writeJSON(w, map[string]bool{"ok": true})
	})
	mux.HandleFunc("/api/files/download", func(w http.ResponseWriter, r *http.Request) {
		rp, err := realPath(r.URL.Query().Get("path"))
		if err != nil || rp == "" {
			fsFail(w, fsErr{400, "dir_download"})
			return
		}
		st, err := os.Stat(rp)
		if err != nil {
			fsFail(w, err)
			return
		}
		if st.IsDir() {
			jsonErr(w, 400, "dir_download")
			return
		}
		w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename*=UTF-8''%s", urlEscape(filepath.Base(rp))))
		http.ServeFile(w, r, rp)
	})
	// resumable upload in pieces (see src/files.js): GET = how much is there, PUT = append at offset, DELETE = drop
	mux.HandleFunc("/api/files/chunk", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		base, err := realPath(q.Get("path"))
		id := q.Get("id")
		rel := strings.TrimPrefix(virtClean(q.Get("name")), "/")
		if err != nil || base == "" || rel == "" || !reChunkID.MatchString(id) {
			fsFail(w, fsErr{400, "bad_request"})
			return
		}
		dst := filepath.Join(base, filepath.FromSlash(rel))
		part := filepath.Join(filepath.Dir(dst), "."+filepath.Base(dst)+".solipos-"+id+".part")
		size := func(f string) int64 {
			if st, err := os.Stat(f); err == nil {
				return st.Size()
			}
			return 0
		}
		total, _ := strconv.ParseInt(q.Get("total"), 10, 64)
		switch r.Method {
		case http.MethodGet:
			n := size(part)
			if _, err := os.Stat(part); err != nil && q.Get("check") == "done" && total > 0 && size(dst) == total {
				n = total
			}
			writeJSON(w, map[string]any{"size": n})
		case http.MethodDelete:
			os.Remove(part)
			writeJSON(w, map[string]any{"ok": true})
		case http.MethodPut:
			offset, err := strconv.ParseInt(q.Get("offset"), 10, 64)
			if err != nil || offset < 0 || total < 0 || offset > total {
				fsFail(w, fsErr{400, "bad_request"})
				return
			}
			os.MkdirAll(filepath.Dir(dst), 0o755)
			if have := size(part); have != offset {
				io.Copy(io.Discard, r.Body)
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(409)
				json.NewEncoder(w).Encode(map[string]any{"error": "offset", "size": have})
				return
			}
			f, err := os.OpenFile(part, os.O_CREATE|os.O_WRONLY, 0o644)
			if err != nil {
				fsFail(w, err)
				return
			}
			f.Seek(offset, io.SeekStart)
			_, cerr := io.Copy(f, io.LimitReader(r.Body, total-offset+1))
			f.Close()
			n := size(part)
			if cerr != nil {
				jsonErr(w, 499, cerr.Error())
				return
			}
			if n > total {
				os.Remove(part)
				fsFail(w, fsErr{400, "too_long"})
				return
			}
			if n == total {
				os.Remove(dst) // Windows: rename does not replace
				if err := os.Rename(part, dst); err != nil {
					fsFail(w, err)
					return
				}
			}
			writeJSON(w, map[string]any{"size": n})
		default:
			w.WriteHeader(405)
		}
	})
	mux.HandleFunc("/api/files/upload", func(w http.ResponseWriter, r *http.Request) {
		base, err := realPath(r.URL.Query().Get("path"))
		if err != nil || base == "" {
			fsFail(w, fsErr{400, "bad_path"})
			return
		}
		mr, err := r.MultipartReader()
		if err != nil {
			jsonErr(w, 400, err.Error())
			return
		}
		n := 0
		for {
			part, err := mr.NextPart()
			if err == io.EOF {
				break
			}
			if err != nil {
				jsonErr(w, 400, err.Error())
				return
			}
			if part.FormName() != "files" || part.FileName() == "" {
				continue
			}
			rel := virtClean(rawFileName(part))
			dst := filepath.Join(base, filepath.FromSlash(strings.TrimPrefix(rel, "/")))
			os.MkdirAll(filepath.Dir(dst), 0o755)
			f, err := os.Create(dst)
			if err != nil {
				fsFail(w, err)
				return
			}
			_, err = io.Copy(f, part)
			f.Close()
			if err != nil {
				jsonErr(w, 500, err.Error())
				return
			}
			n++
		}
		writeJSON(w, map[string]any{"ok": true, "count": n})
	})
}

func rawFileName(p *multipart.Part) string {
	if _, params, err := mime.ParseMediaType(p.Header.Get("Content-Disposition")); err == nil && params["filename"] != "" {
		return params["filename"]
	}
	return p.FileName()
}

func urlEscape(s string) string {
	var b strings.Builder
	for _, c := range []byte(s) {
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || strings.IndexByte("-_.~", c) >= 0 {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}
