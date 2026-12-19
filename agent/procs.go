package main

import (
	"os/user"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/shirou/gopsutil/v4/process"
)

type procPrev struct {
	cpu float64
	at  time.Time
}

type procState struct {
	at    time.Time
	prev  map[int32]procPrev
	users map[string]string
	rows  []map[string]any
	gcpu  map[string]float64
	gmem  map[string]float64
	total int
}

var appGroups = []struct{ group, pats string }{
	{"solipos", "solipos-agent"},
	{"docker", "dockerd containerd docker-proxy containerd-shim* runc"},
	{"database", "postgres* mysqld mariadbd mongod redis-server* clickhouse* influxd"},
	{"web", "nginx* apache2 httpd caddy traefik haproxy"},
	{"media", "Plex* plex* jellyfin* emby* ffmpeg* transmission* qbittorrent* sonarr radarr"},
	{"python", "python* uvicorn gunicorn"},
	{"node", "node npm bun deno"},
	{"java", "java"},
	{"browser", "chrome* Google* firefox* msedge* Safari* WebKit*"},
	{"ssh", "sshd ssh sftp-server"},
	{"shell", "bash zsh sh fish dash tmux* screen powershell* pwsh cmd.exe conhost*"},
	{"system", "systemd* udevd dbus* journald rsyslogd cron* polkitd snapd launchd kernel_task WindowServer svchost* lsass* services.exe wininit* csrss* smss* System"},
	{"vm", "qemu* kvm* VBox* vmware*"},
}

func matchGlob(p, name string) bool {
	ok, _ := filepath.Match(strings.ToLower(p), strings.ToLower(name))
	return ok
}

func groupOf(name string) string {
	for _, g := range appGroups {
		for _, p := range strings.Fields(g.pats) {
			if matchGlob(p, name) {
				return g.group
			}
		}
	}
	return "other"
}

func newProcState() *procState {
	return &procState{prev: map[int32]procPrev{}, users: map[string]string{}}
}

func (p *procState) userName(pr *process.Process) string {
	uids, err := pr.Uids()
	if err != nil || len(uids) == 0 {
		if u, err := pr.Username(); err == nil {
			return u
		}
		return ""
	}
	k := strconv.Itoa(int(uids[0]))
	if n, ok := p.users[k]; ok {
		return n
	}
	n := k
	if u, err := user.LookupId(k); err == nil {
		n = u.Username
	}
	p.users[k] = n
	return n
}

func (p *procState) collect(f *Frame) {
	if time.Since(p.at) >= 3*time.Second {
		p.refresh()
	}
	groups := make([]string, 0, len(p.gcpu))
	for g := range p.gcpu {
		groups = append(groups, g)
	}
	sort.Strings(groups)
	dims := make([]Dim, len(groups))
	for i, g := range groups {
		dims[i] = Dim{ID: g, Name: g}
	}
	if len(dims) > 0 {
		f.chart(Chart{ID: "apps.cpu", Section: "apps", Family: "cpu", Title: "apps_cpu", Units: "%", Type: "stacked", Prio: 100, Min: fp(0), Dims: dims})
		f.chart(Chart{ID: "apps.mem", Section: "apps", Family: "mem", Title: "apps_mem", Units: "MiB", Type: "stacked", Prio: 110, Min: fp(0), Dims: dims})
		for _, g := range groups {
			f.set("apps.cpu", g, p.gcpu[g])
			f.set("apps.mem", g, p.gmem[g])
		}
	}
	f.chart(Chart{ID: "system.processes", Section: "system", Family: "processes", Title: "processes", Units: "", Type: "line", Prio: 300, Dims: []Dim{{"total", "total", false}}})
	f.set("system.processes", "total", float64(p.total))
	f.tables["processes"] = p.rows
}

func (p *procState) refresh() {
	now := time.Now()
	list, err := process.Processes()
	if err != nil {
		return
	}
	next := map[int32]procPrev{}
	rows := make([]map[string]any, 0, len(list))
	gcpu, gmem := map[string]float64{}, map[string]float64{}
	for _, pr := range list {
		name, err := pr.Name()
		if err != nil {
			continue
		}
		var cpuPct float64
		if t, err := pr.Times(); err == nil {
			tot := t.User + t.System
			if pv, ok := p.prev[pr.Pid]; ok {
				if el := now.Sub(pv.at).Seconds(); el > 0 && tot >= pv.cpu {
					cpuPct = (tot - pv.cpu) / el * 100
				}
			}
			next[pr.Pid] = procPrev{tot, now}
		}
		var rss uint64
		if m, err := pr.MemoryInfo(); err == nil {
			rss = m.RSS
		}
		g := groupOf(name)
		gcpu[g] += cpuPct
		gmem[g] += float64(rss) / MiB
		rows = append(rows, map[string]any{"pid": pr.Pid, "name": name, "cpu": cpuPct, "mem": rss, "group": g, "pr": pr})
	}
	sort.Slice(rows, func(i, j int) bool {
		a, b := rows[i]["cpu"].(float64), rows[j]["cpu"].(float64)
		if a != b {
			return a > b
		}
		return rows[i]["mem"].(uint64) > rows[j]["mem"].(uint64)
	})
	if len(rows) > 150 {
		rows = rows[:150]
	}
	for _, r := range rows {
		pr := r["pr"].(*process.Process)
		delete(r, "pr")
		r["user"] = p.userName(pr)
		if th, err := pr.NumThreads(); err == nil {
			r["threads"] = th
		}
		if cmd, err := pr.Cmdline(); err == nil {
			r["cmd"] = shortName(cmd, 200)
		}
	}
	p.prev, p.rows, p.gcpu, p.gmem, p.total, p.at = next, rows, gcpu, gmem, len(list), now
}
