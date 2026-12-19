package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf16"
)

var dockerClient = &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) { return dialDocker(ctx) }}, Timeout: 10 * time.Second}

var pingMu sync.Mutex
var pingAt time.Time
var pingOK bool

func dockerAvailable() bool {
	pingMu.Lock()
	defer pingMu.Unlock()
	if time.Since(pingAt) < 10*time.Second {
		return pingOK
	}
	r, err := dockerClient.Get("http://docker/_ping")
	pingOK = err == nil && r.StatusCode == 200
	if r != nil {
		r.Body.Close()
	}
	pingAt = time.Now()
	return pingOK
}

func pingNow() bool {
	pingMu.Lock()
	pingAt = time.Time{}
	pingMu.Unlock()
	return dockerAvailable()
}

func dockerInstalled() bool {
	switch runtime.GOOS {
	case "windows":
		_, err := os.Stat(dockerDesktopExe())
		return err == nil
	case "darwin":
		if _, err := os.Stat("/Applications/Docker.app"); err == nil {
			return true
		}
	}
	for _, t := range []string{"dockerd", "docker"} {
		if _, err := exec.LookPath(t); err == nil {
			return true
		}
	}
	for _, p := range []string{"/usr/bin/dockerd", "/usr/local/bin/dockerd", "/usr/sbin/dockerd"} {
		if _, err := os.Stat(p); err == nil {
			return true
		}
	}
	return false
}

func dockerDesktopExe() string {
	pf := os.Getenv("ProgramFiles")
	if pf == "" {
		pf = `C:\Program Files`
	}
	return filepath.Join(pf, "Docker", "Docker", "Docker Desktop.exe")
}

func dockerInfo() map[string]any {
	r, err := dockerClient.Get("http://docker/info")
	if err != nil {
		if dockerInstalled() {
			return map[string]any{"error": "docker_stopped"}
		}
		return map[string]any{"error": "docker_missing"}
	}
	defer r.Body.Close()
	var i struct {
		ServerVersion                 string
		Containers, ContainersRunning int
		Images                        int
	}
	json.NewDecoder(r.Body).Decode(&i)
	return map[string]any{"version": i.ServerVersion, "containers": i.Containers, "running": i.ContainersRunning, "images": i.Images}
}

func (a *Agent) handleDocker(w http.ResponseWriter, r *http.Request) {
	p := trimPrefixPath(r.URL.Path, "/docker")
	if strings.EqualFold(r.Header.Get("Upgrade"), "tcp") || strings.Contains(strings.ToLower(r.Header.Get("Connection")), "upgrade") {
		a.hijackDocker(w, r, p)
		return
	}
	rp := &httputil.ReverseProxy{
		Director: func(req *http.Request) {
			req.URL.Scheme, req.URL.Host, req.URL.Path, req.URL.RawPath = "http", "docker", p, ""
			req.Host = "docker"
			req.Header.Del("Authorization")
		},
		Transport:     &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) { return dialDocker(ctx) }},
		FlushInterval: -1,
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			jsonErr(w, 502, "docker_missing")
		},
	}
	rp.ServeHTTP(&flushingWriter{w}, r)
}

type flushingWriter struct{ http.ResponseWriter }

func (f *flushingWriter) WriteHeader(code int) {
	f.ResponseWriter.WriteHeader(code)
	if fl, ok := f.ResponseWriter.(http.Flusher); ok {
		fl.Flush()
	}
}

func (f *flushingWriter) Flush() {
	if fl, ok := f.ResponseWriter.(http.Flusher); ok {
		fl.Flush()
	}
}

func (f *flushingWriter) Unwrap() http.ResponseWriter { return f.ResponseWriter }

func (a *Agent) hijackDocker(w http.ResponseWriter, r *http.Request, p string) {
	body, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	up, err := dialDocker(r.Context())
	if err != nil {
		jsonErr(w, 502, "docker_missing")
		return
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		up.Close()
		jsonErr(w, 500, "no_hijack")
		return
	}
	req := r.Clone(context.Background())
	req.URL = &url.URL{Path: p, RawQuery: r.URL.RawQuery}
	req.RequestURI, req.Host = "", "docker"
	req.Header.Del("Authorization")
	req.Body, req.ContentLength = io.NopCloser(bytes.NewReader(body)), int64(len(body))
	if err := req.Write(up); err != nil {
		up.Close()
		jsonErr(w, 502, err.Error())
		return
	}
	cc, buf, err := hj.Hijack()
	if err != nil {
		up.Close()
		return
	}
	go func() {
		if buf.Reader.Buffered() > 0 {
			b, _ := buf.Reader.Peek(buf.Reader.Buffered())
			up.Write(b)
		}
		io.Copy(up, cc)
		if cw, ok := up.(interface{ CloseWrite() error }); ok {
			cw.CloseWrite()
		}
	}()
	io.Copy(cc, up)
	cc.Close()
	up.Close()
}

func dockerEnv() []string {
	env := os.Environ()
	extra := []string{"/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin"}
	if runtime.GOOS == "windows" {
		extra = []string{`C:\Program Files\Docker\Docker\resources\bin`}
	}
	env = append(env, "PATH="+os.Getenv("PATH")+string(os.PathListSeparator)+strings.Join(extra, string(os.PathListSeparator)))
	if h := dockerHostEnv(); h != "" {
		env = append(env, "DOCKER_HOST="+h)
	}
	return env
}

func lookTool(name string) string {
	if p, err := exec.LookPath(name); err == nil {
		return p
	}
	for _, d := range []string{"/usr/local/bin", "/opt/homebrew/bin", `C:\Program Files\Docker\Docker\resources\bin`} {
		p := filepath.Join(d, name)
		if runtime.GOOS == "windows" {
			p += ".exe"
		}
		if _, err := os.Stat(p); err == nil {
			return p
		}
	}
	return name
}

type streamWriter struct {
	w http.ResponseWriter
	f http.Flusher
}

func (s *streamWriter) Write(b []byte) (int, error) {
	n, err := s.w.Write(b)
	if s.f != nil {
		s.f.Flush()
	}
	return n, err
}

func startStream(w http.ResponseWriter) *streamWriter {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(200)
	f, _ := w.(http.Flusher)
	return &streamWriter{w, f}
}

func runStream(out io.Writer, dir string, env []string, name string, args ...string) int {
	fmt.Fprintf(out, "$ %s %s\n", filepath.Base(name), strings.Join(args, " "))
	cmd := exec.Command(name, args...)
	cmd.Dir, cmd.Env = dir, env
	cmd.Stdout, cmd.Stderr = out, out
	if err := cmd.Run(); err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			return ee.ExitCode()
		}
		fmt.Fprintln(out, err)
		return 127
	}
	return 0
}

func (a *Agent) handleDockerInstall(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		jsonErr(w, 405, "method")
		return
	}
	out := startStream(w)
	code := installDocker(out)
	fmt.Fprintf(out, "\n__EXIT__ %d\n", code)
}

func step(out io.Writer, s string) { fmt.Fprintf(out, "==> %s\n", s) }

func waitDocker(out io.Writer, limit time.Duration) bool {
	step(out, "wait")
	t0 := time.Now()
	for time.Since(t0) < limit {
		if pingNow() {
			fmt.Fprintln(out, "Docker is running.")
			return true
		}
		time.Sleep(3 * time.Second)
		if s := int(time.Since(t0).Seconds()); s%15 < 3 {
			fmt.Fprintf(out, "waiting for the Docker engine... %d s\n", s)
		}
	}
	return false
}

func startDocker(out io.Writer) int {
	step(out, "start")
	env := dockerEnv()
	switch runtime.GOOS {
	case "linux":
		if runStream(out, "", env, "systemctl", "start", "docker") != 0 {
			runStream(out, "", env, "service", "docker", "start")
		}
		runStream(io.Discard, "", env, "systemctl", "enable", "docker")
	case "darwin":
		runStream(out, "", env, "open", "-a", "Docker")
	case "windows":
		if code := startDockerDesktop(out, env); code != 0 {
			return code
		}
	}
	limit := 90 * time.Second
	if runtime.GOOS != "linux" {
		limit = 4 * time.Minute
	}
	if !waitDocker(out, limit) {
		fmt.Fprintln(out, "Docker did not start in time.")
		if runtime.GOOS == "windows" {
			fmt.Fprintln(out, "Open Docker Desktop on this computer and check for a prompt (license, WSL update, sign-in).")
		}
		return 1
	}
	step(out, "done")
	return 0
}

func installDocker(out io.Writer) int {
	step(out, "check")
	if pingNow() {
		fmt.Fprintln(out, "Docker is already running.")
		step(out, "done")
		return 0
	}
	if dockerInstalled() {
		fmt.Fprintln(out, "Docker is installed but not running, starting it.")
		if runtime.GOOS == "windows" {
			step(out, "wsl")
			need, err := wslPrepare(out, append(dockerEnv(), "WSL_UTF8=1"))
			if err != nil {
				fmt.Fprintln(out, err)
				return 1
			}
			if need {
				step(out, "reboot")
				fmt.Fprintln(out, "\nWSL 2 is turned on. Restart the computer and sign in; then press Start Docker in SolipOS.")
				return 0
			}
		}
		return startDocker(out)
	}
	env := dockerEnv()
	switch runtime.GOOS {
	case "linux":
		step(out, "download")
		resp, err := http.Get("https://get.docker.com")
		if err != nil {
			fmt.Fprintln(out, err)
			return 1
		}
		f, _ := os.CreateTemp("", "get-docker-*.sh")
		io.Copy(f, resp.Body)
		resp.Body.Close()
		f.Close()
		defer os.Remove(f.Name())
		step(out, "install")
		if c := runStream(out, "", env, "sh", f.Name()); c != 0 {
			return c
		}
		runStream(out, "", env, "systemctl", "enable", "--now", "docker")
		if !waitDocker(out, 90*time.Second) {
			return 1
		}
		step(out, "done")
		return 0
	case "darwin":
		brew := lookTool("brew")
		if brew == "brew" {
			fmt.Fprintln(out, "Homebrew is required: https://brew.sh")
			return 1
		}
		if c := runStream(out, "", env, brew, "install", "colima", "docker", "docker-compose"); c != 0 {
			return c
		}
		home, _ := os.UserHomeDir()
		cfgPath := filepath.Join(home, ".docker", "config.json")
		os.MkdirAll(filepath.Dir(cfgPath), 0o755)
		cfg := map[string]any{}
		if b, err := os.ReadFile(cfgPath); err == nil {
			json.Unmarshal(b, &cfg)
		}
		cfg["cliPluginsExtraDirs"] = []string{"/opt/homebrew/lib/docker/cli-plugins", "/usr/local/lib/docker/cli-plugins"}
		b, _ := json.MarshalIndent(cfg, "", "  ")
		os.WriteFile(cfgPath, b, 0o644)
		if c := runStream(out, "", env, lookTool("colima"), "start"); c != 0 {
			return c
		}
		runStream(out, "", env, brew, "services", "start", "colima")
	case "windows":
		if c := installDockerWindows(out, env); c != 0 {
			return c
		}
	default:
		fmt.Fprintln(out, "Unsupported OS")
		return 1
	}
	pingMu.Lock()
	pingAt = time.Time{}
	pingMu.Unlock()
	return 0
}

func wingetPath() string {
	if p, err := exec.LookPath("winget"); err == nil {
		return p
	}
	arch := "x64"
	if runtime.GOARCH == "arm64" {
		arch = "arm64"
	}
	pf := os.Getenv("ProgramFiles")
	if pf == "" {
		pf = `C:\Program Files`
	}
	m, _ := filepath.Glob(filepath.Join(pf, "WindowsApps", "Microsoft.DesktopAppInstaller_*_"+arch+"__8wekyb3d8bbwe", "winget.exe"))
	if len(m) > 0 {
		sort.Strings(m)
		return m[len(m)-1]
	}
	return ""
}

func downloadTo(out io.Writer, url, dst string) error {
	resp, err := http.Get(url)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return fmt.Errorf("download: HTTP %d", resp.StatusCode)
	}
	f, err := os.Create(dst)
	if err != nil {
		return err
	}
	defer f.Close()
	total, done, step := resp.ContentLength, int64(0), int64(-1)
	buf := make([]byte, 1<<20)
	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			if _, err := f.Write(buf[:n]); err != nil {
				return err
			}
			done += int64(n)
			if total > 0 && done*10/total != step {
				step = done * 10 / total
				fmt.Fprintf(out, "  %d%% · %d / %d MB\n", step*10, done>>20, total>>20)
			}
		}
		if rerr == io.EOF {
			return nil
		}
		if rerr != nil {
			return rerr
		}
	}
}

func installDockerWindows(out io.Writer, env []string) int {
	env = append(env, "WSL_UTF8=1")
	step(out, "wsl")
	need, err := wslPrepare(out, env)
	if err != nil {
		fmt.Fprintln(out, err)
		return 1
	}
	reboot := need
	installed := false
	step(out, "download")
	if w := wingetPath(); w != "" {
		c := runStream(out, "", env, w, "install", "-e", "--id", "Docker.DockerDesktop", "--accept-package-agreements", "--accept-source-agreements", "--silent", "--scope", "machine")
		installed = c == 0 || c == 3010
		if !installed {
			fmt.Fprintln(out, "winget did not finish, downloading the installer instead")
		}
	}
	if !installed {
		arch := "amd64"
		if runtime.GOARCH == "arm64" {
			arch = "arm64"
		}
		url := "https://desktop.docker.com/win/main/" + arch + "/Docker%20Desktop%20Installer.exe"
		dst := filepath.Join(os.TempDir(), "DockerDesktopInstaller.exe")
		fmt.Fprintf(out, "$ download %s\n", url)
		if err := downloadTo(out, url, dst); err != nil {
			fmt.Fprintln(out, err)
			return 1
		}
		defer os.Remove(dst)
		step(out, "install")
		c := runStream(out, "", env, dst, "install", "--quiet", "--accept-license", "--backend=wsl-2", "--always-run-service")
		if c != 0 && c != 3010 {
			return c
		}
		if c == 3010 {
			reboot = true
		}
	}
	if reboot {
		step(out, "reboot")
		fmt.Fprintln(out, "\nDocker Desktop is installed. Restart the computer and sign in; then press Start Docker in SolipOS.")
		return 0
	}
	return startDocker(out)
}

// wideWriter turns UTF-16LE output (wsl.exe, some Windows tools) into UTF-8.
type wideWriter struct {
	w    io.Writer
	mode int // 0 unknown, 1 utf8, 2 utf16
	odd  []byte
}

func (x *wideWriter) Write(b []byte) (int, error) {
	n := len(b)
	if x.mode == 0 {
		b = append(x.odd, b...)
		x.odd = nil
		if len(b) < 2 {
			x.odd = b
			return n, nil
		}
		x.mode = 1
		if bytes.IndexByte(b, 0) >= 0 || (b[0] == 0xff && b[1] == 0xfe) || (b[1] < 0x20 && b[1] != '\n' && b[1] != '\r' && b[1] != '\t') {
			x.mode = 2
		}
	}
	if x.mode == 1 {
		_, err := x.w.Write(b)
		return n, err
	}
	b = append(x.odd, b...)
	if len(b)%2 == 1 {
		x.odd = []byte{b[len(b)-1]}
		b = b[:len(b)-1]
	} else {
		x.odd = nil
	}
	u := make([]uint16, 0, len(b)/2)
	for i := 0; i+1 < len(b); i += 2 {
		c := uint16(b[i]) | uint16(b[i+1])<<8
		if c != 0xfeff {
			u = append(u, c)
		}
	}
	_, err := x.w.Write([]byte(string(utf16.Decode(u))))
	return n, err
}

func runWide(out io.Writer, env []string, name string, args ...string) int {
	return runStream(&wideWriter{w: out}, "", env, name, args...)
}

func psOut(env []string, script string) string {
	cmd := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script)
	cmd.Env = env
	b, _ := cmd.Output()
	return strings.TrimSpace(string(b))
}

// wslPrepare makes sure the Windows features and the WSL package Docker Desktop needs are present.
// It returns true when a restart is required before WSL can run.
func wslPrepare(out io.Writer, env []string) (bool, error) {
	reboot := false
	if v := psOut(env, "$p=Get-CimInstance Win32_Processor|Select-Object -First 1;$c=Get-CimInstance Win32_ComputerSystem;\"$($p.VirtualizationFirmwareEnabled) $($c.HypervisorPresent)\""); v == "False False" {
		fmt.Fprintln(out, "Warning: hardware virtualization (VT-x / AMD-V / SVM) is turned off in BIOS/UEFI. WSL 2 and Docker will not start until it is turned on.")
	}
	for _, f := range []string{"Microsoft-Windows-Subsystem-Linux", "VirtualMachinePlatform"} {
		st := psOut(env, "(Get-WindowsOptionalFeature -Online -FeatureName "+f+").State")
		fmt.Fprintf(out, "%s: %s\n", f, st)
		if st == "Enabled" {
			continue
		}
		c := runWide(out, env, "dism.exe", "/online", "/enable-feature", "/featurename:"+f, "/all", "/norestart")
		if c != 0 && c != 3010 {
			return reboot, fmt.Errorf("could not turn on %s (code %d)", f, c)
		}
		reboot = true
	}
	wslExe := filepath.Join(os.Getenv("ProgramFiles"), "WSL", "wsl.exe")
	if _, err := os.Stat(wslExe); err == nil {
		fmt.Fprintln(out, "WSL package: installed")
		runWide(io.Discard, env, wslExe, "--update")
		return reboot, nil
	}
	fmt.Fprintln(out, "WSL package: missing, installing")
	if c := runWide(out, env, "wsl.exe", "--update", "--web-download"); c == 0 {
		if _, err := os.Stat(wslExe); err == nil {
			return reboot, nil
		}
	}
	url, err := wslMsiURL()
	if err != nil {
		return reboot, fmt.Errorf("WSL package: %v", err)
	}
	dst := filepath.Join(os.TempDir(), "wsl-setup.msi")
	fmt.Fprintf(out, "$ download %s\n", url)
	if err := downloadTo(out, url, dst); err != nil {
		return reboot, err
	}
	defer os.Remove(dst)
	c := runStream(out, "", env, "msiexec.exe", "/i", dst, "/quiet", "/norestart")
	switch c {
	case 0:
	case 3010, 1641:
		reboot = true
	default:
		return reboot, fmt.Errorf("WSL package install failed (msiexec %d)", c)
	}
	return reboot, nil
}

func wslMsiURL() (string, error) {
	req, _ := http.NewRequest("GET", "https://api.github.com/repos/microsoft/WSL/releases/latest", nil)
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "solipos-agent")
	resp, err := (&http.Client{Timeout: 30 * time.Second}).Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	var rel struct {
		Assets []struct {
			Name string `json:"name"`
			URL  string `json:"browser_download_url"`
		} `json:"assets"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&rel); err != nil {
		return "", err
	}
	arch := "x64"
	if runtime.GOARCH == "arm64" {
		arch = "arm64"
	}
	for _, a := range rel.Assets {
		if strings.HasSuffix(a.Name, "."+arch+".msi") {
			return a.URL, nil
		}
	}
	return "", fmt.Errorf("no %s installer in the latest release", arch)
}

func startDockerDesktop(out io.Writer, env []string) int {
	exe := dockerDesktopExe()
	if os.Getenv("USERNAME") != "" && !strings.HasSuffix(os.Getenv("USERNAME"), "$") {
		c := exec.Command(exe)
		if err := c.Start(); err != nil {
			fmt.Fprintln(out, err)
			return 1
		}
		return 0
	}
	o, _ := exec.Command("powershell", "-NoProfile", "-Command", "(Get-CimInstance Win32_ComputerSystem).UserName").Output()
	user := strings.TrimSpace(string(o))
	if user == "" {
		fmt.Fprintln(out, "Nobody is signed in to Windows. Docker Desktop runs inside a user session: sign in on this computer, then press Start Docker again.")
		return 2
	}
	fmt.Fprintf(out, "Starting Docker Desktop for %s\n", user)
	task := "SoliposDockerDesktop"
	runStream(io.Discard, "", env, "schtasks", "/Create", "/F", "/TN", task, "/SC", "ONCE", "/ST", "23:59", "/TR", `"`+exe+`"`, "/RU", user, "/IT")
	code := runStream(out, "", env, "schtasks", "/Run", "/TN", task)
	go func() { time.Sleep(time.Minute); exec.Command("schtasks", "/Delete", "/F", "/TN", task).Run() }()
	if code != 0 {
		fmt.Fprintln(out, "Could not start Docker Desktop. Open it on this computer.")
		return code
	}
	return 0
}
