package main

import (
	"bufio"
	"bytes"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"path"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
)

type wgPeer struct {
	Name       string `json:"name"`
	PublicKey  string `json:"publicKey"`
	AllowedIPs string `json:"allowedIps"`
	Endpoint   string `json:"endpoint"`
	Handshake  int64  `json:"handshake"`
	Rx         int64  `json:"rx"`
	Tx         int64  `json:"tx"`
	HasConfig  bool   `json:"hasConfig"`
}

type wgTun struct {
	Name      string   `json:"name"`
	File      string   `json:"file"`
	Address   string   `json:"address"`
	Port      int      `json:"port"`
	PublicKey string   `json:"publicKey"`
	Up        bool     `json:"up"`
	Internet  *bool    `json:"internet,omitempty"` // can full-route devices reach the internet through this server
	Peers     []wgPeer `json:"peers"`
	Hint      *devConf `json:"hint,omitempty"`
}

type devConf struct {
	File     string `json:"-"`
	Name     string `json:"-"`
	Pub      string `json:"-"`
	IP       string `json:"-"`
	Endpoint string `json:"endpoint"`
	DNS      string `json:"dns"`
}

var reIfName = regexp.MustCompile(`(?mi)^#+\s*(?:name|friendly_name|client)\s*[=:]\s*(.+?)\s*$`)

func wgDeviceConfs() []devConf {
	var out []devConf
	seen := map[string]bool{}
	for _, pat := range []string{"/etc/wireguard/*.conf", "/etc/wireguard/clients/*.conf", "/etc/wireguard/*/*.conf", "/root/*.conf", "/root/*/*.conf", "/home/*/*.conf"} {
		for _, f := range hostGlob(pat) {
			if seen[f] {
				continue
			}
			seen[f] = true
			text, err := hostRead(f)
			if err != nil || len(text) > 16384 || !strings.Contains(text, "[Interface]") {
				continue
			}
			iface, blocks, _ := wgParse(text)
			if iface["privatekey"] == "" || iface["listenport"] != "" || len(blocks) != 1 || blocks[0].keys["endpoint"] == "" {
				continue
			}
			d := devConf{File: f, Pub: wgPub(iface["privatekey"]), Endpoint: blocks[0].keys["endpoint"], DNS: iface["dns"]}
			if ip, _ := ip4(iface["address"]); ip != nil {
				d.IP = ip.String()
			}
			if m := reIfName.FindStringSubmatch(text); m != nil {
				d.Name = m[1]
			} else {
				n := strings.TrimSuffix(path.Base(f), ".conf")
				for _, pre := range []string{"wg0-client-", "wg1-client-", "wg-client-", "client-", "peer_"} {
					n = strings.TrimPrefix(n, pre)
				}
				d.Name = n
			}
			out = append(out, d)
		}
	}
	return out
}

func peerIP(allowed string) string {
	for _, a := range strings.Split(allowed, ",") {
		a = strings.TrimSpace(a)
		if strings.HasSuffix(a, "/32") {
			return strings.TrimSuffix(a, "/32")
		}
	}
	return ""
}

func devFor(devs []devConf, pub, allowed string) *devConf {
	for i := range devs {
		if devs[i].Pub != "" && devs[i].Pub == pub {
			return &devs[i]
		}
	}
	if ip := peerIP(allowed); ip != "" {
		for i := range devs {
			if devs[i].IP == ip {
				return &devs[i]
			}
		}
	}
	return nil
}

type ovClient struct {
	Name      string `json:"name"`
	Status    string `json:"status"`
	Expires   string `json:"expires"`
	Connected bool   `json:"connected"`
	Real      string `json:"real,omitempty"`
	Virtual   string `json:"virtual,omitempty"`
	Since     string `json:"since,omitempty"`
	Rx        int64  `json:"rx"`
	Tx        int64  `json:"tx"`
}

type ovTun struct {
	Name     string     `json:"name"`
	File     string     `json:"file"`
	Unit     string     `json:"unit"`
	Active   bool       `json:"active"`
	Port     int        `json:"port"`
	Proto    string     `json:"proto"`
	Network  string     `json:"network"`
	Pki      bool       `json:"pki"`
	Template bool       `json:"template"`
	Clients  []ovClient `json:"clients"`
	Problem  string     `json:"problem,omitempty"`
}

type vpnState struct {
	Supported bool            `json:"supported"`
	OS        string          `json:"os"`
	Tools     map[string]bool `json:"tools"`
	LAN       string          `json:"lan"`
	LANIP     string          `json:"lanIp"`
	WAN       string          `json:"wan"`
	WireGuard []wgTun         `json:"wireguard"`
	OpenVPN   []ovTun         `json:"openvpn"`
	Tailscale map[string]any  `json:"tailscale,omitempty"`
}

var (
	reIface   = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,15}$`)
	reClient  = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)
	reNameTag = regexp.MustCompile(`(?i)^#+\s*(?:name|friendly_name|client|peer)\s*[=:]\s*(.+?)\s*$`)
	reBegin   = regexp.MustCompile(`^###\s*begin\s+(\S+)\s*###`)
	reEnd     = regexp.MustCompile(`^###\s*end\s+(\S+)\s*###`)
)

func hostSh(script string, stdin []byte, args ...string) ([]byte, error) {
	c := toolCmd("sh", append([]string{"-c", script, "sh"}, args...)...)
	if stdin != nil {
		c.Stdin = bytes.NewReader(stdin)
	}
	var out, errb bytes.Buffer
	c.Stdout, c.Stderr = &out, &errb
	err := c.Run()
	if err != nil {
		msg := strings.TrimSpace(errb.String())
		if msg == "" {
			msg = strings.TrimSpace(out.String())
		}
		if msg == "" {
			msg = err.Error()
		}
		if len(msg) > 400 {
			msg = msg[len(msg)-400:]
		}
		return out.Bytes(), errors.New(msg)
	}
	return out.Bytes(), nil
}

func hostRead(p string) (string, error) {
	b, err := hostSh(`cat "$1"`, nil, p)
	return string(b), err
}

func hostWrite(p string, data string) error {
	_, err := hostSh(`umask 077; mkdir -p "$(dirname "$1")" && cat > "$1.solipos" && mv "$1.solipos" "$1"`, []byte(data), p)
	return err
}

func hostExists(p string) bool {
	_, err := hostSh(`test -e "$1"`, nil, p)
	return err == nil
}

func hostGlob(pat string) []string {
	b, _ := hostSh(`for f in `+pat+`; do [ -f "$f" ] && echo "$f"; done; true`, nil)
	var out []string
	for _, l := range strings.Split(strings.TrimSpace(string(b)), "\n") {
		if l != "" {
			out = append(out, l)
		}
	}
	return out
}

func hostHasCmd(name string) bool {
	_, err := hostSh(`command -v "$1" >/dev/null 2>&1`, nil, name)
	return err == nil
}

func hostSystemd() bool { return hostHasCmd("systemctl") && hostExists("/run/systemd/system") }

// wgInternetOK: forwarding on and some masquerade/SNAT rule that covers the tunnel subnet (iptables or nftables).
func wgInternetOK(addr, name string) bool {
	f, _ := hostRead("/proc/sys/net/ipv4/ip_forward")
	if strings.TrimSpace(f) != "1" {
		return false
	}
	_, sn := ip4(addr)
	// Docker sets the FORWARD policy to DROP; then the tunnel needs its own ACCEPT rule
	if fw, err := hostSh(`iptables -S FORWARD 2>/dev/null`, nil); err == nil && strings.Contains(string(fw), "-P FORWARD DROP") && !strings.Contains(string(fw), "-i "+name+" -j ACCEPT") {
		return false
	}
	b, _ := hostSh(`iptables -t nat -S POSTROUTING 2>/dev/null; iptables-legacy -t nat -S POSTROUTING 2>/dev/null; nft list ruleset 2>/dev/null | grep -iE 'masquerade|snat'`, nil)
	for _, l := range strings.Split(string(b), "\n") {
		u := strings.ToUpper(l)
		if !strings.Contains(u, "MASQUERADE") && !strings.Contains(u, "SNAT") {
			continue
		}
		if !strings.Contains(l, "-s ") && !strings.Contains(l, "saddr") {
			return true // masquerades everything leaving the server
		}
		for _, w := range strings.Fields(l) {
			if _, n, err := net.ParseCIDR(w); err == nil && sn != nil && n.Contains(sn.IP) {
				return true
			}
		}
	}
	return false
}

// wgEnableInternet turns on forwarding and masquerading for the tunnel subnet, now and on every start (PostUp/PostDown).
func wgEnableInternet(iface string) (any, error) {
	if !reIface.MatchString(iface) {
		return nil, errors.New("bad_request")
	}
	file := "/etc/wireguard/" + iface + ".conf"
	text, err := hostRead(file)
	if err != nil {
		return nil, errors.New("tunnel_not_found")
	}
	ic, _, lines := wgParse(text)
	_, sn := ip4(ic["address"])
	_, _, wan := lanInfo()
	if sn == nil || wan == "" {
		return nil, errors.New("no_default_route")
	}
	up := fmt.Sprintf("iptables -t nat -A POSTROUTING -s %s -o %s -j MASQUERADE; iptables -I FORWARD 1 -i %%i -j ACCEPT; iptables -I FORWARD 1 -o %%i -j ACCEPT", sn.String(), wan)
	down := fmt.Sprintf("iptables -t nat -D POSTROUTING -s %s -o %s -j MASQUERADE; iptables -D FORWARD -i %%i -j ACCEPT; iptables -D FORWARD -o %%i -j ACCEPT", sn.String(), wan)
	if !strings.Contains(strings.ToUpper(text), "MASQUERADE") {
		out := []string{}
		done := false
		for _, l := range lines {
			out = append(out, l)
			if !done && strings.EqualFold(strings.TrimSpace(l), "[Interface]") {
				out = append(out, "PostUp = "+up, "PostDown = "+down)
				done = true
			}
		}
		if err := hostWrite(file, strings.Join(out, "\n")); err != nil {
			return nil, err
		}
	}
	hostWrite("/etc/sysctl.d/99-solipos-wireguard.conf", "net.ipv4.ip_forward = 1\n")
	hostSh(`sysctl -w net.ipv4.ip_forward=1 >/dev/null`, nil)
	if lp, err := strconv.Atoi(ic["listenport"]); err == nil {
		openFirewall(iface, lp)
	}
	if !hostHasCmd("iptables") {
		return nil, errors.New("no_iptables")
	}
	if !wgInternetOK(ic["address"], iface) {
		now := strings.ReplaceAll(up, "%i", iface)
		if _, err := hostSh(now, nil); err != nil {
			return nil, err
		}
	}
	return map[string]any{"ok": wgInternetOK(ic["address"], iface)}, nil
}

func lanInfo() (lan, ip, wan string) {
	b, _ := hostSh(`ip -4 route show default 2>/dev/null | head -n1`, nil)
	f := strings.Fields(string(b))
	for i := 0; i+1 < len(f); i++ {
		if f[i] == "dev" {
			wan = f[i+1]
		}
	}
	if wan == "" {
		return
	}
	b, _ = hostSh(`ip -4 -o addr show dev "$1" 2>/dev/null | head -n1`, nil, wan)
	for _, w := range strings.Fields(string(b)) {
		if strings.Contains(w, "/") {
			if a, n, err := net.ParseCIDR(w); err == nil {
				ip, lan = a.String(), n.String()
			}
			break
		}
	}
	return
}

func vpnStatus() vpnState {
	st := vpnState{OS: runtime.GOOS, Tools: map[string]bool{}, WireGuard: []wgTun{}, OpenVPN: []ovTun{}}
	if runtime.GOOS != "linux" {
		return st
	}
	st.Supported = true
	for _, t := range []string{"wg", "wg-quick", "openvpn", "iptables", "tailscale"} {
		st.Tools[t] = hostHasCmd(t)
	}
	st.LAN, st.LANIP, st.WAN = lanInfo()
	live := wgLive(st.Tools["wg"])
	devs := wgDeviceConfs()
	isDev := map[string]bool{}
	for _, d := range devs {
		isDev[d.File] = true
	}
	for _, f := range hostGlob("/etc/wireguard/*.conf") {
		if isDev[f] && live[strings.TrimSuffix(path.Base(f), ".conf")] == nil {
			continue
		}
		if t, err := wgParseTun(f, live, devs); err == nil {
			st.WireGuard = append(st.WireGuard, t)
		}
	}
	st.OpenVPN = ovFind()
	if st.Tools["tailscale"] {
		if b, err := hostSh(`tailscale status --json 2>/dev/null`, nil); err == nil {
			var ts struct {
				BackendState string
				Self         struct {
					TailscaleIPs []string
					HostName     string
				}
				Peer map[string]struct{ Online bool }
			}
			if json.Unmarshal(b, &ts) == nil {
				on := 0
				for _, p := range ts.Peer {
					if p.Online {
						on++
					}
				}
				st.Tailscale = map[string]any{"state": ts.BackendState, "ips": ts.Self.TailscaleIPs, "peers": len(ts.Peer), "online": on}
			}
		}
	}
	return st
}

type wgLiveTun struct {
	up    bool
	peers map[string]wgPeer
}

func wgLive(have bool) map[string]*wgLiveTun {
	m := map[string]*wgLiveTun{}
	if !have {
		return m
	}
	b, err := hostSh(`wg show all dump`, nil)
	if err != nil {
		return m
	}
	for _, l := range strings.Split(string(b), "\n") {
		f := strings.Split(l, "\t")
		if len(f) == 5 {
			m[f[0]] = &wgLiveTun{up: true, peers: map[string]wgPeer{}}
		} else if len(f) >= 9 {
			t := m[f[0]]
			if t == nil {
				t = &wgLiveTun{up: true, peers: map[string]wgPeer{}}
				m[f[0]] = t
			}
			hs, _ := strconv.ParseInt(f[5], 10, 64)
			rx, _ := strconv.ParseInt(f[6], 10, 64)
			tx, _ := strconv.ParseInt(f[7], 10, 64)
			ep := f[3]
			if ep == "(none)" {
				ep = ""
			}
			t.peers[f[1]] = wgPeer{Endpoint: ep, Handshake: hs, Rx: rx, Tx: tx}
		}
	}
	return m
}

type wgBlock struct {
	name       string
	keys       map[string]string
	start, end int
}

func wgParse(text string) (map[string]string, []wgBlock, []string) {
	lines := strings.Split(text, "\n")
	iface := map[string]string{}
	var blocks []wgBlock
	sect := ""
	var cur *wgBlock
	closeBlock := func(i int) {
		if cur != nil {
			e := i
			for e > cur.start && strings.TrimSpace(lines[e-1]) == "" {
				e--
			}
			for e > cur.start && strings.HasPrefix(strings.TrimSpace(lines[e-1]), "#") && !reEnd.MatchString(strings.TrimSpace(lines[e-1])) && i < len(lines) {
				e--
			}
			cur.end = e
			blocks = append(blocks, *cur)
			cur = nil
		}
	}
	for i, raw := range lines {
		l := strings.TrimSpace(raw)
		if strings.HasPrefix(l, "[") {
			closeBlock(i)
			sect = strings.ToLower(strings.Trim(l, "[] "))
			if sect == "peer" {
				st := i
				name := ""
				for st > 0 {
					p := strings.TrimSpace(lines[st-1])
					if !strings.HasPrefix(p, "#") {
						break
					}
					if m := reNameTag.FindStringSubmatch(p); m != nil && name == "" {
						name = m[1]
					} else if m := reBegin.FindStringSubmatch(p); m != nil && name == "" {
						name = m[1]
					} else if name == "" && !strings.HasPrefix(p, "##") {
						name = strings.TrimSpace(strings.TrimLeft(p, "#"))
					}
					st--
				}
				cur = &wgBlock{name: name, keys: map[string]string{}, start: st}
			}
			continue
		}
		if strings.HasPrefix(l, "#") {
			if cur != nil {
				if m := reNameTag.FindStringSubmatch(l); m != nil {
					cur.name = m[1]
				}
				if reEnd.MatchString(l) {
					cur.end = i + 1
					blocks = append(blocks, *cur)
					cur = nil
				}
			}
			continue
		}
		k, v, ok := strings.Cut(l, "=")
		if !ok {
			continue
		}
		k, v = strings.ToLower(strings.TrimSpace(k)), strings.TrimSpace(v)
		if sect == "interface" {
			iface[k] = v
		} else if cur != nil {
			cur.keys[k] = v
		}
	}
	closeBlock(len(lines))
	return iface, blocks, lines
}

func wgPub(priv string) string {
	b, err := base64.StdEncoding.DecodeString(priv)
	if err != nil || len(b) != 32 {
		return ""
	}
	k, err := ecdh.X25519().NewPrivateKey(b)
	if err != nil {
		return ""
	}
	return base64.StdEncoding.EncodeToString(k.PublicKey().Bytes())
}

func keyID(pub string) string {
	return strings.NewReplacer("+", "-", "/", "_", "=", "").Replace(pub)[:12]
}

func wgClientFile(iface, pub string) string {
	return "/etc/wireguard/clients/" + iface + "-" + keyID(pub) + ".conf"
}

func wgParseTun(file string, live map[string]*wgLiveTun, devs []devConf) (wgTun, error) {
	text, err := hostRead(file)
	if err != nil {
		return wgTun{}, err
	}
	name := strings.TrimSuffix(path.Base(file), ".conf")
	iface, blocks, _ := wgParse(text)
	t := wgTun{Name: name, File: file, Address: iface["address"], PublicKey: wgPub(iface["privatekey"]), Peers: []wgPeer{}}
	t.Port, _ = strconv.Atoi(iface["listenport"])
	lv := live[name]
	t.Up = lv != nil
	if t.Up {
		ok := wgInternetOK(iface["address"], name)
		t.Internet = &ok
	}
	have := map[string]bool{}
	for _, f := range hostGlob("/etc/wireguard/clients/" + name + "-*.conf") {
		have[f] = true
	}
	for _, b := range blocks {
		p := wgPeer{Name: b.name, PublicKey: b.keys["publickey"], AllowedIPs: b.keys["allowedips"]}
		if lv != nil {
			if x, ok := lv.peers[p.PublicKey]; ok {
				p.Endpoint, p.Handshake, p.Rx, p.Tx = x.Endpoint, x.Handshake, x.Rx, x.Tx
			}
		}
		if p.PublicKey != "" {
			p.HasConfig = have[wgClientFile(name, p.PublicKey)]
		}
		if d := devFor(devs, p.PublicKey, p.AllowedIPs); d != nil && d.File != file {
			if p.Name == "" {
				p.Name = d.Name
			}
			p.HasConfig = true
			if t.Hint == nil {
				t.Hint = d
			}
		}
		t.Peers = append(t.Peers, p)
	}
	return t, nil
}

func ip4(s string) (net.IP, *net.IPNet) {
	for _, part := range strings.Split(s, ",") {
		a, n, err := net.ParseCIDR(strings.TrimSpace(part))
		if err == nil && a.To4() != nil {
			return a.To4(), n
		}
	}
	return nil, nil
}

func nextFree(addr string, blocks []wgBlock) (string, error) {
	me, n := ip4(addr)
	if me == nil {
		return "", errors.New("no_ipv4")
	}
	used := map[uint32]bool{binary.BigEndian.Uint32(me): true}
	for _, b := range blocks {
		for _, a := range strings.Split(b.keys["allowedips"], ",") {
			if ip, _, err := net.ParseCIDR(strings.TrimSpace(a)); err == nil && ip.To4() != nil {
				used[binary.BigEndian.Uint32(ip.To4())] = true
			}
		}
	}
	base := binary.BigEndian.Uint32(n.IP.To4())
	ones, bits := n.Mask.Size()
	size := uint32(1) << uint(bits-ones)
	for i := uint32(2); i+1 < size; i++ {
		if !used[base+i] {
			ip := make(net.IP, 4)
			binary.BigEndian.PutUint32(ip, base+i)
			return ip.String(), nil
		}
	}
	return "", errors.New("subnet_full")
}

func wgApply(iface string) error {
	if _, err := hostSh(`ip link show "$1" >/dev/null 2>&1`, nil, iface); err != nil {
		return nil
	}
	// feed the stripped config through a pipe, the same way wg-quick does it: hosts with an AppArmor/SELinux
	// profile for wg refuse to let it open arbitrary files (fopen: Permission denied), but allow stdin.
	_, err := hostSh(`set -o pipefail 2>/dev/null; wg-quick strip "$1" | wg syncconf "$1" /dev/stdin`, nil, iface)
	if err == nil {
		return nil
	}
	if _, err2 := hostSh(`command -v bash >/dev/null && bash -c 'wg syncconf "$1" <(wg-quick strip "$1")' sh "$1"`, nil, iface); err2 == nil {
		return nil
	}
	if _, err3 := hostSh(`t="/etc/wireguard/.solipos-$1.conf"; umask 077; wg-quick strip "$1" > "$t" && wg syncconf "$1" "$t"; r=$?; rm -f "$t"; exit $r`, nil, iface); err3 == nil {
		return nil
	}
	return err
}

type wgAddArgs struct {
	Iface    string `json:"iface"`
	Name     string `json:"name"`
	Full     bool   `json:"full"`
	Mode     string `json:"mode"` // server (tunnel only) | home (+ home LAN) | full (all traffic)
	DNS      string `json:"dns"`
	Endpoint string `json:"endpoint"`
}

func wgAdd(a wgAddArgs) (any, error) {
	if !reIface.MatchString(a.Iface) {
		return nil, errors.New("bad_iface")
	}
	a.Name = strings.TrimSpace(a.Name)
	if a.Name == "" || len(a.Name) > 40 || strings.ContainsAny(a.Name, "\n\r#[]=") {
		return nil, errors.New("bad_name")
	}
	if a.Endpoint == "" {
		return nil, errors.New("need_endpoint")
	}
	file := "/etc/wireguard/" + a.Iface + ".conf"
	text, err := hostRead(file)
	if err != nil {
		return nil, errors.New("tunnel_not_found")
	}
	iface, blocks, _ := wgParse(text)
	for _, b := range blocks {
		if strings.EqualFold(b.name, a.Name) {
			return nil, errors.New("name_taken")
		}
	}
	ip, err := nextFree(iface["address"], blocks)
	if err != nil {
		return nil, err
	}
	srvPub := wgPub(iface["privatekey"])
	if srvPub == "" {
		return nil, errors.New("bad_server_key")
	}
	priv, _ := ecdh.X25519().GenerateKey(rand.Reader)
	psk := make([]byte, 32)
	rand.Read(psk)
	pub := base64.StdEncoding.EncodeToString(priv.PublicKey().Bytes())
	pskS := base64.StdEncoding.EncodeToString(psk)
	add := fmt.Sprintf("\n[Peer]\n# Name = %s\nPublicKey = %s\nPresharedKey = %s\nAllowedIPs = %s/32\n", a.Name, pub, pskS, ip)
	if !strings.HasSuffix(text, "\n") {
		text += "\n"
	}
	// all traffic, split in halves: same routing as 0.0.0.0/0, but WireGuard for Windows does not turn on its
	// kill-switch, so the home network (and SolipOS reaching this machine) keeps working while the tunnel is up
	// IPv6 goes into the tunnel only when the tunnel has IPv6 itself; otherwise ::/0 would swallow the device's IPv6
	// internet with nowhere to send it (sites and apps that prefer IPv6 hang).
	mode := a.Mode
	if mode == "" {
		mode = map[bool]string{true: "full", false: "home"}[a.Full]
	}
	a.Full = mode == "full"
	allowed := "0.0.0.0/1, 128.0.0.0/1"
	if strings.Contains(iface["address"], ":") {
		allowed += ", ::/1, 8000::/1"
	}
	if !a.Full {
		// split tunnel: the internet stays direct; only the tunnel network (the server is 10.x.x.1 there) and,
		// for "home", the home LAN go through it
		_, sn := ip4(iface["address"])
		allowed = sn.String()
		if lan, _, _ := lanInfo(); lan != "" && mode == "home" {
			allowed += ", " + lan
		}
	}
	var cfg strings.Builder
	fmt.Fprintf(&cfg, "[Interface]\n# Name = %s\nPrivateKey = %s\nAddress = %s/32\n", a.Name, base64.StdEncoding.EncodeToString(priv.Bytes()), ip)
	dns := a.DNS
	if dns == "" && a.Full {
		// with everything routed into the tunnel the home router's DNS is out of reach (WireGuard for Windows blocks the LAN)
		dns = "1.1.1.1, 8.8.8.8"
	}
	if dns != "" {
		fmt.Fprintf(&cfg, "DNS = %s\n", dns)
	}
	fmt.Fprintf(&cfg, "\n[Peer]\nPublicKey = %s\nPresharedKey = %s\nEndpoint = %s\nAllowedIPs = %s\nPersistentKeepalive = 25\n", srvPub, pskS, a.Endpoint, allowed)
	if err := hostWrite(wgClientFile(a.Iface, pub), cfg.String()); err != nil {
		return nil, err
	}
	if err := hostWrite(file, text+add); err != nil {
		return nil, err
	}
	if err := wgApply(a.Iface); err != nil {
		// live sync refused: add just this peer to the running interface
		if _, err2 := hostSh(`wg set "$1" peer "$2" preshared-key /dev/stdin allowed-ips "$3/32"`, []byte(pskS+"\n"), a.Iface, pub, ip); err2 != nil {
			return map[string]any{"config": cfg.String(), "address": ip, "publicKey": pub, "warning": "live_sync"}, nil
		}
	}
	return map[string]any{"config": cfg.String(), "address": ip, "publicKey": pub}, nil
}

func wgRemove(iface, pub string) (any, error) {
	if !reIface.MatchString(iface) || pub == "" {
		return nil, errors.New("bad_request")
	}
	file := "/etc/wireguard/" + iface + ".conf"
	text, err := hostRead(file)
	if err != nil {
		return nil, errors.New("tunnel_not_found")
	}
	_, blocks, lines := wgParse(text)
	for _, b := range blocks {
		if b.keys["publickey"] == pub {
			out := append(append([]string{}, lines[:b.start]...), lines[b.end:]...)
			res := strings.Join(out, "\n")
			for strings.Contains(res, "\n\n\n") {
				res = strings.ReplaceAll(res, "\n\n\n", "\n\n")
			}
			if err := hostWrite(file, res); err != nil {
				return nil, err
			}
			hostSh(`rm -f "$1"`, nil, wgClientFile(iface, pub))
			if err := wgApply(iface); err != nil {
				if _, err2 := hostSh(`wg set "$1" peer "$2" remove`, nil, iface, pub); err2 != nil {
					return map[string]any{"ok": true, "warning": "live_sync"}, nil
				}
			}
			return map[string]bool{"ok": true}, nil
		}
	}
	return nil, errors.New("peer_not_found")
}

func wgRename(iface, pub, name string) (any, error) {
	name = strings.TrimSpace(name)
	if !reIface.MatchString(iface) || pub == "" {
		return nil, errors.New("bad_request")
	}
	if name == "" || len(name) > 40 || strings.ContainsAny(name, "\n\r#[]=") {
		return nil, errors.New("bad_name")
	}
	file := "/etc/wireguard/" + iface + ".conf"
	text, err := hostRead(file)
	if err != nil {
		return nil, errors.New("tunnel_not_found")
	}
	_, blocks, lines := wgParse(text)
	for _, b := range blocks {
		if b.keys["publickey"] != pub {
			continue
		}
		at := -1
		for i := b.start; i < b.end && i < len(lines); i++ {
			l := strings.TrimSpace(lines[i])
			if reNameTag.MatchString(l) {
				lines[i] = "# Name = " + name
				at = -2
				break
			}
			if strings.EqualFold(l, "[Peer]") && at == -1 {
				at = i
			}
		}
		if at >= 0 {
			lines = append(lines[:at+1], append([]string{"# Name = " + name}, lines[at+1:]...)...)
		}
		return map[string]bool{"ok": true}, hostWrite(file, strings.Join(lines, "\n"))
	}
	return nil, errors.New("peer_not_found")
}

func wgClientConf(iface, pub string) (any, error) {
	if !reIface.MatchString(iface) || pub == "" {
		return nil, errors.New("bad_request")
	}
	if s, err := hostRead(wgClientFile(iface, pub)); err == nil {
		return map[string]string{"config": s}, nil
	}
	text, err := hostRead("/etc/wireguard/" + iface + ".conf")
	if err != nil {
		return nil, errors.New("tunnel_not_found")
	}
	_, blocks, _ := wgParse(text)
	for _, b := range blocks {
		if b.keys["publickey"] == pub {
			if d := devFor(wgDeviceConfs(), pub, b.keys["allowedips"]); d != nil {
				if s, err := hostRead(d.File); err == nil {
					return map[string]string{"config": s}, nil
				}
			}
		}
	}
	return nil, errors.New("no_config")
}

func svcToggle(unit string, up bool, fallback string) error {
	act := "stop"
	if up {
		act = "start"
	}
	if hostSystemd() {
		_, err := hostSh(`systemctl "$1" "$2"`, nil, act, unit)
		return err
	}
	if fallback == "" {
		return errors.New("no_systemd")
	}
	_, err := hostSh(fallback, nil)
	return err
}

func wgToggle(iface string, up bool) (any, error) {
	if !reIface.MatchString(iface) {
		return nil, errors.New("bad_iface")
	}
	fb := "wg-quick down " + iface
	if up {
		fb = "wg-quick up " + iface
	}
	if hostSystemd() && up {
		hostSh(`systemctl enable "$1" >/dev/null 2>&1`, nil, "wg-quick@"+iface)
	}
	return map[string]bool{"ok": true}, svcToggle("wg-quick@"+iface, up, fb)
}

func installPkg(pkgs map[string]string) error {
	for _, pm := range []string{"apt-get", "dnf", "yum", "apk", "pacman", "zypper"} {
		if !hostHasCmd(pm) {
			continue
		}
		p := pkgs[pm]
		if p == "" {
			p = pkgs["*"]
		}
		var script string
		switch pm {
		case "apt-get":
			script = `export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get install -y -qq ` + p
		case "dnf", "yum":
			script = pm + ` install -y ` + p
		case "apk":
			script = `apk add --no-cache ` + p
		case "pacman":
			script = `pacman -Sy --noconfirm ` + p
		case "zypper":
			script = `zypper --non-interactive install ` + p
		}
		_, err := hostSh(script, nil)
		return err
	}
	return errors.New("no_package_manager")
}

type wgCreateArgs struct {
	Iface  string `json:"iface"`
	Port   int    `json:"port"`
	Subnet string `json:"subnet"`
}

func wgCreate(a wgCreateArgs) (any, error) {
	if a.Iface == "" {
		a.Iface = "wg0"
	}
	if !reIface.MatchString(a.Iface) {
		return nil, errors.New("bad_iface")
	}
	if a.Port <= 0 || a.Port > 65535 {
		a.Port = 51820
	}
	if a.Subnet == "" {
		a.Subnet = "10.8.0.0/24"
	}
	_, n, err := net.ParseCIDR(a.Subnet)
	if err != nil || n.IP.To4() == nil {
		return nil, errors.New("bad_subnet")
	}
	if ones, _ := n.Mask.Size(); ones > 29 || ones < 16 {
		return nil, errors.New("bad_subnet")
	}
	file := "/etc/wireguard/" + a.Iface + ".conf"
	if hostExists(file) {
		return nil, errors.New("tunnel_exists")
	}
	if !hostHasCmd("wg-quick") || !hostHasCmd("wg") {
		if err := installPkg(map[string]string{"*": "wireguard-tools", "apk": "wireguard-tools", "pacman": "wireguard-tools"}); err != nil {
			return nil, fmt.Errorf("install wireguard-tools: %v", err)
		}
	}
	_, _, wan := lanInfo()
	if wan == "" {
		return nil, errors.New("no_default_route")
	}
	// PostUp needs iptables; without it wg-quick refuses to bring the tunnel up
	if !hostHasCmd("iptables") {
		if err := installPkg(map[string]string{"*": "iptables"}); err != nil {
			return nil, fmt.Errorf("install iptables: %v", err)
		}
	}
	if b, _ := hostSh(`ss -lun 2>/dev/null | awk '{print $4}' | grep -E "[:.]$1$" | head -n1`, nil, strconv.Itoa(a.Port)); strings.TrimSpace(string(b)) != "" {
		return nil, errors.New("port_busy")
	}
	srv := make(net.IP, 4)
	binary.BigEndian.PutUint32(srv, binary.BigEndian.Uint32(n.IP.To4())+1)
	ones, _ := n.Mask.Size()
	priv, _ := ecdh.X25519().GenerateKey(rand.Reader)
	up := fmt.Sprintf("iptables -t nat -A POSTROUTING -s %s -o %s -j MASQUERADE; iptables -I FORWARD 1 -i %%i -j ACCEPT; iptables -I FORWARD 1 -o %%i -j ACCEPT", n.String(), wan)
	down := fmt.Sprintf("iptables -t nat -D POSTROUTING -s %s -o %s -j MASQUERADE; iptables -D FORWARD -i %%i -j ACCEPT; iptables -D FORWARD -o %%i -j ACCEPT", n.String(), wan)
	conf := fmt.Sprintf("# Created by SolipOS %s\n[Interface]\nAddress = %s/%d\nListenPort = %d\nPrivateKey = %s\nPostUp = %s\nPostDown = %s\n", time.Now().Format("2006-01-02"), srv, ones, a.Port, base64.StdEncoding.EncodeToString(priv.Bytes()), up, down)
	if err := hostWrite(file, conf); err != nil {
		return nil, err
	}
	hostWrite("/etc/sysctl.d/99-solipos-wireguard.conf", "net.ipv4.ip_forward = 1\n")
	hostSh(`sysctl -w net.ipv4.ip_forward=1 >/dev/null`, nil)
	openFirewall(a.Iface, a.Port)
	if hostSystemd() {
		if _, err := hostSh(`systemctl enable --now "wg-quick@$1"`, nil, a.Iface); err != nil {
			return map[string]any{"ok": true, "warning": err.Error()}, nil
		}
	} else if _, err := hostSh(`wg-quick up "$1"`, nil, a.Iface); err != nil {
		return map[string]any{"ok": true, "warning": err.Error()}, nil
	}
	return map[string]any{"ok": true, "iface": a.Iface}, nil
}

// openFirewall lets the WireGuard port in and traffic from the tunnel through, on hosts with ufw or firewalld turned on
// (both drop it by default, and then devices never connect or reach nothing).
func openFirewall(iface string, port int) {
	p := strconv.Itoa(port)
	if b, _ := hostSh(`command -v ufw >/dev/null && ufw status 2>/dev/null | head -n1`, nil); strings.Contains(string(b), "active") && !strings.Contains(string(b), "inactive") {
		hostSh(`ufw allow "$1/udp" comment SolipOS >/dev/null; ufw allow in on "$2" >/dev/null; ufw route allow in on "$2" >/dev/null`, nil, p, iface)
	}
	if b, _ := hostSh(`command -v firewall-cmd >/dev/null && firewall-cmd --state 2>/dev/null`, nil); strings.TrimSpace(string(b)) == "running" {
		hostSh(`firewall-cmd -q --permanent --add-port="$1/udp"; firewall-cmd -q --permanent --zone=trusted --add-interface="$2"; firewall-cmd -q --reload`, nil, p, iface)
	}
}

type ovConf struct {
	file, dir string
	kv        map[string]string
	raw       string
}

func ovRead(file string) (*ovConf, bool) {
	s, err := hostRead(file)
	if err != nil {
		return nil, false
	}
	c := &ovConf{file: file, dir: path.Dir(file), kv: map[string]string{}, raw: s}
	server := false
	sc := bufio.NewScanner(strings.NewReader(s))
	for sc.Scan() {
		l := strings.TrimSpace(sc.Text())
		if l == "" || l[0] == '#' || l[0] == ';' {
			continue
		}
		k, v, _ := strings.Cut(l, " ")
		k = strings.ToLower(k)
		if k == "server" || (k == "mode" && strings.TrimSpace(v) == "server") {
			server = true
		}
		if _, ok := c.kv[k]; !ok {
			c.kv[k] = strings.TrimSpace(v)
		}
	}
	return c, server
}

func (c *ovConf) path(k string) string {
	v := strings.Fields(c.kv[k])
	if len(v) == 0 {
		return ""
	}
	if strings.HasPrefix(v[0], "/") {
		return v[0]
	}
	return path.Join(c.dir, v[0])
}

func (c *ovConf) pkiDir() string {
	for _, d := range []string{strings.TrimSuffix(c.file, ".conf") + "-easy-rsa", c.dir + "/easy-rsa", "/etc/openvpn/easy-rsa", "/etc/openvpn/server/easy-rsa", "/etc/openvpn/easyrsa", "/etc/easy-rsa", "/root/easy-rsa", "/root/openvpn-ca"} {
		if hostExists(d+"/pki/index.txt") && hostExists(d+"/easyrsa") {
			return d
		}
	}
	return ""
}

func (c *ovConf) template() string {
	for _, f := range []string{c.dir + "/client-common.txt", "/etc/openvpn/server/client-common.txt", "/etc/openvpn/client-template.txt", c.dir + "/client-template.txt"} {
		if hostExists(f) {
			return f
		}
	}
	return ""
}

func (c *ovConf) unit() string {
	name := strings.TrimSuffix(path.Base(c.file), ".conf")
	if strings.HasSuffix(c.dir, "/server") {
		return "openvpn-server@" + name
	}
	return "openvpn@" + name
}

func ovFind() []ovTun {
	out := []ovTun{}
	for _, f := range append(hostGlob("/etc/openvpn/server/*.conf"), hostGlob("/etc/openvpn/*.conf")...) {
		c, server := ovRead(f)
		if !server {
			continue
		}
		t := ovTun{Name: strings.TrimSuffix(path.Base(f), ".conf"), File: f, Unit: c.unit(), Clients: []ovClient{}}
		t.Port, _ = strconv.Atoi(c.kv["port"])
		if t.Port == 0 {
			t.Port = 1194
		}
		t.Proto = c.kv["proto"]
		if t.Proto == "" {
			t.Proto = "udp"
		}
		t.Network = c.kv["server"]
		if hostSystemd() {
			b, _ := hostSh(`systemctl is-active "$1"`, nil, t.Unit)
			t.Active = strings.TrimSpace(string(b)) == "active"
		} else {
			b, _ := hostSh(`for p in $(pgrep -x openvpn 2>/dev/null); do tr '\0' ' ' < /proc/$p/cmdline; echo; done`, nil)
			t.Active = strings.Contains(string(b), path.Base(f))
		}
		if c.kv["tls-crypt-v2"] != "" {
			t.Problem = "tls_crypt_v2"
		}
		pki := c.pkiDir()
		t.Pki = pki != ""
		t.Template = c.template() != ""
		conn := ovConnected(c.path("status"))
		self := strings.TrimSuffix(path.Base(c.path("cert")), ".crt")
		if pki != "" {
			idx, _ := hostRead(pki + "/pki/index.txt")
			for _, l := range strings.Split(idx, "\n") {
				f := strings.Split(l, "\t")
				if len(f) < 6 {
					continue
				}
				cn := ""
				for _, p := range strings.Split(f[5], "/") {
					if strings.HasPrefix(p, "CN=") {
						cn = p[3:]
					}
				}
				if cn == "" || cn == self || strings.HasPrefix(cn, "server") {
					continue
				}
				cl := ovClient{Name: cn, Status: map[string]string{"V": "valid", "R": "revoked", "E": "expired"}[f[0]], Expires: ovDate(f[1])}
				if x, ok := conn[cn]; ok && cl.Status == "valid" {
					cl.Connected, cl.Real, cl.Virtual, cl.Since, cl.Rx, cl.Tx = true, x.Real, x.Virtual, x.Since, x.Rx, x.Tx
				}
				replaced := false
				for i := range t.Clients {
					if t.Clients[i].Name == cn {
						if cl.Status == "valid" {
							t.Clients[i] = cl
						}
						replaced = true
					}
				}
				if !replaced {
					t.Clients = append(t.Clients, cl)
				}
			}
		}
		out = append(out, t)
	}
	return out
}

func ovDate(s string) string {
	s = strings.TrimSuffix(s, "Z")
	if len(s) == 12 {
		s = "20" + s
	}
	if len(s) >= 8 {
		return s[:4] + "-" + s[4:6] + "-" + s[6:8]
	}
	return ""
}

func ovConnected(file string) map[string]ovClient {
	m := map[string]ovClient{}
	if file == "" {
		return m
	}
	s, err := hostRead(file)
	if err != nil {
		return m
	}
	v1 := false
	for _, l := range strings.Split(s, "\n") {
		sep := ","
		if strings.Contains(l, "\t") {
			sep = "\t"
		}
		f := strings.Split(strings.TrimSpace(l), sep)
		if len(f) > 0 && f[0] == "Common Name" {
			v1 = true
			continue
		}
		if len(f) > 0 && (f[0] == "ROUTING TABLE" || f[0] == "GLOBAL STATS") {
			v1 = false
		}
		if len(f) >= 8 && f[0] == "CLIENT_LIST" && f[1] != "Common Name" {
			rx, _ := strconv.ParseInt(f[5], 10, 64)
			tx, _ := strconv.ParseInt(f[6], 10, 64)
			m[f[1]] = ovClient{Real: f[2], Virtual: f[3], Rx: rx, Tx: tx, Since: f[7]}
		} else if v1 && len(f) >= 5 {
			rx, _ := strconv.ParseInt(f[2], 10, 64)
			tx, _ := strconv.ParseInt(f[3], 10, 64)
			m[f[0]] = ovClient{Real: f[1], Rx: rx, Tx: tx, Since: f[4]}
		}
	}
	return m
}

func ovTunnel(name string) (*ovConf, error) {
	if !reIface.MatchString(name) {
		return nil, errors.New("bad_request")
	}
	for _, f := range []string{"/etc/openvpn/server/" + name + ".conf", "/etc/openvpn/" + name + ".conf"} {
		if c, server := ovRead(f); c != nil && server {
			return c, nil
		}
	}
	return nil, errors.New("tunnel_not_found")
}

func pemBlock(s, kind string) string {
	b := "-----BEGIN " + kind + "-----"
	i := strings.Index(s, b)
	j := strings.Index(s, "-----END "+kind+"-----")
	if i < 0 || j < 0 {
		return strings.TrimSpace(s)
	}
	return s[i : j+len("-----END "+kind+"-----")]
}

// ovRoutes: what goes through the tunnel for this client, regardless of what the server pushes.
// server/home keep the device's own internet (redirect-gateway from the server is ignored), full sends everything.
func ovRoutes(c *ovConf, mode string) string {
	switch mode {
	case "full":
		return "redirect-gateway def1\ndhcp-option DNS 1.1.1.1\ndhcp-option DNS 8.8.8.8\n"
	case "server", "home":
		out := "pull-filter ignore \"redirect-gateway\"\npull-filter ignore \"dhcp-option DNS\"\n"
		if mode == "home" {
			if lan, _, _ := lanInfo(); lan != "" {
				if _, n, err := net.ParseCIDR(lan); err == nil {
					out += fmt.Sprintf("route %s %s\n", n.IP, net.IP(n.Mask))
				}
			}
		}
		return out
	}
	return ""
}

func ovModeFile(pki, name string) string { return pki + "/pki/solipos-" + name + ".mode" }

func ovBuild(c *ovConf, pki, name, endpoint string) (string, error) {
	var b strings.Builder
	mode, _ := hostRead(ovModeFile(pki, name))
	if tpl := c.template(); tpl != "" {
		s, _ := hostRead(tpl)
		if !regexp.MustCompile(`(?m)^\s*remote\s`).MatchString(s) {
			if endpoint == "" {
				return "", errors.New("need_endpoint")
			}
			host, _, _ := strings.Cut(endpoint, ":")
			fmt.Fprintf(&b, "remote %s %s\n", host, portOr(c.kv["port"], "1194"))
		}
		b.WriteString(strings.TrimRight(s, "\n") + "\n")
	} else {
		if endpoint == "" {
			return "", errors.New("need_endpoint")
		}
		host, _, _ := strings.Cut(endpoint, ":")
		proto := c.kv["proto"]
		if proto == "" {
			proto = "udp"
		}
		proto = strings.TrimSuffix(strings.TrimSuffix(proto, "-server"), "6")
		dev := strings.TrimRight(c.kv["dev"], "0123456789")
		if dev == "" {
			dev = "tun"
		}
		fmt.Fprintf(&b, "client\ndev %s\nproto %s\nremote %s %s\nresolv-retry infinite\nnobind\npersist-key\npersist-tun\nremote-cert-tls server\n", dev, proto, host, portOr(c.kv["port"], "1194"))
		for _, k := range []string{"auth", "cipher", "data-ciphers", "data-ciphers-fallback", "comp-lzo", "compress"} {
			if v, ok := c.kv[k]; ok {
				fmt.Fprintf(&b, "%s %s\n", k, v)
			}
		}
		b.WriteString("verb 3\n")
	}
	b.WriteString(ovRoutes(c, strings.TrimSpace(mode)))
	ca, err := hostRead(c.path("ca"))
	if err != nil {
		return "", errors.New("no_ca")
	}
	crt, err := hostRead(pki + "/pki/issued/" + name + ".crt")
	if err != nil {
		return "", errors.New("no_cert")
	}
	key, err := hostRead(pki + "/pki/private/" + name + ".key")
	if err != nil {
		return "", errors.New("no_key")
	}
	fmt.Fprintf(&b, "<ca>\n%s\n</ca>\n<cert>\n%s\n</cert>\n<key>\n%s\n</key>\n", strings.TrimSpace(ca), pemBlock(crt, "CERTIFICATE"), strings.TrimSpace(key))
	if p := c.path("tls-crypt"); p != "" {
		s, _ := hostRead(p)
		fmt.Fprintf(&b, "<tls-crypt>\n%s\n</tls-crypt>\n", strings.TrimSpace(s))
	} else if p := c.path("tls-auth"); p != "" {
		s, _ := hostRead(p)
		if !strings.Contains(b.String(), "key-direction") {
			b.WriteString("key-direction 1\n")
		}
		fmt.Fprintf(&b, "<tls-auth>\n%s\n</tls-auth>\n", strings.TrimSpace(s))
	}
	return b.String(), nil
}

func portOr(p, d string) string {
	if p == "" {
		return d
	}
	return p
}

type ovArgs struct {
	Tunnel   string `json:"tunnel"`
	Name     string `json:"name"`
	Endpoint string `json:"endpoint"`
	Mode     string `json:"mode"`
}

func ovAdd(a ovArgs) (any, error) {
	c, err := ovTunnel(a.Tunnel)
	if err != nil {
		return nil, err
	}
	if c.kv["tls-crypt-v2"] != "" {
		return nil, errors.New("tls_crypt_v2")
	}
	if !reClient.MatchString(a.Name) {
		return nil, errors.New("bad_client_name")
	}
	pki := c.pkiDir()
	if pki == "" {
		return nil, errors.New("no_pki")
	}
	if hostExists(pki + "/pki/issued/" + a.Name + ".crt") {
		return nil, errors.New("name_taken")
	}
	if c.template() == "" && a.Endpoint == "" {
		return nil, errors.New("need_endpoint")
	}
	if _, err := hostSh(`cd "$1" && EASYRSA_BATCH=1 ./easyrsa --batch build-client-full "$2" nopass`, nil, pki, a.Name); err != nil {
		return nil, err
	}
	if a.Mode == "server" || a.Mode == "home" || a.Mode == "full" {
		hostWrite(ovModeFile(pki, a.Name), a.Mode)
	}
	s, err := ovBuild(c, pki, a.Name, a.Endpoint)
	if err != nil {
		return nil, err
	}
	return map[string]string{"config": s}, nil
}

func ovConfOf(a ovArgs) (any, error) {
	c, err := ovTunnel(a.Tunnel)
	if err != nil {
		return nil, err
	}
	if !reClient.MatchString(a.Name) {
		return nil, errors.New("bad_client_name")
	}
	pki := c.pkiDir()
	if pki == "" {
		return nil, errors.New("no_pki")
	}
	s, err := ovBuild(c, pki, a.Name, a.Endpoint)
	if err != nil {
		return nil, err
	}
	return map[string]string{"config": s}, nil
}

func ovRevoke(a ovArgs) (any, error) {
	c, err := ovTunnel(a.Tunnel)
	if err != nil {
		return nil, err
	}
	if !reClient.MatchString(a.Name) {
		return nil, errors.New("bad_client_name")
	}
	pki := c.pkiDir()
	if pki == "" {
		return nil, errors.New("no_pki")
	}
	if _, err := hostSh(`cd "$1" && EASYRSA_BATCH=1 ./easyrsa --batch revoke "$2" && EASYRSA_CRL_DAYS=3650 EASYRSA_BATCH=1 ./easyrsa --batch gen-crl`, nil, pki, a.Name); err != nil {
		return nil, err
	}
	crl := c.path("crl-verify")
	restart := false
	if crl == "" {
		crl = c.dir + "/crl.pem"
		if err := hostWrite(c.file, strings.TrimRight(c.raw, "\n")+"\ncrl-verify crl.pem\n"); err != nil {
			return nil, err
		}
		restart = true
	}
	if _, err := hostSh(`[ "$1/pki/crl.pem" -ef "$2" ] || cp "$1/pki/crl.pem" "$2"; chmod 644 "$2"`, nil, pki, crl); err != nil {
		return nil, err
	}
	if restart && hostSystemd() {
		hostSh(`systemctl restart "$1"`, nil, c.unit())
	}
	return map[string]any{"ok": true, "restarted": restart}, nil
}

func vpnCall(cmd string, raw json.RawMessage) (any, error) {
	if runtime.GOOS != "linux" && cmd != "vpn.status" {
		return nil, errors.New("vpn_linux_only")
	}
	switch cmd {
	case "vpn.status":
		return vpnStatus(), nil
	case "vpn.wg.add":
		var a wgAddArgs
		json.Unmarshal(raw, &a)
		return wgAdd(a)
	case "vpn.wg.rename":
		var a struct{ Iface, PublicKey, Name string }
		json.Unmarshal(raw, &a)
		return wgRename(a.Iface, a.PublicKey, a.Name)
	case "vpn.wg.remove", "vpn.wg.conf":
		var a struct{ Iface, PublicKey string }
		json.Unmarshal(raw, &a)
		if cmd == "vpn.wg.conf" {
			return wgClientConf(a.Iface, a.PublicKey)
		}
		return wgRemove(a.Iface, a.PublicKey)
	case "vpn.wg.nat":
		var a struct{ Iface string }
		json.Unmarshal(raw, &a)
		return wgEnableInternet(a.Iface)
	case "vpn.wg.toggle":
		var a struct {
			Iface string
			Up    bool
		}
		json.Unmarshal(raw, &a)
		return wgToggle(a.Iface, a.Up)
	case "vpn.wg.create":
		var a wgCreateArgs
		json.Unmarshal(raw, &a)
		return wgCreate(a)
	case "vpn.ov.add", "vpn.ov.conf", "vpn.ov.revoke":
		var a ovArgs
		json.Unmarshal(raw, &a)
		switch cmd {
		case "vpn.ov.add":
			return ovAdd(a)
		case "vpn.ov.conf":
			return ovConfOf(a)
		}
		return ovRevoke(a)
	case "vpn.ov.toggle":
		var a struct {
			Tunnel string
			Up     bool
		}
		json.Unmarshal(raw, &a)
		c, err := ovTunnel(a.Tunnel)
		if err != nil {
			return nil, err
		}
		fb := `pkill -f "openvpn .*--config $1" ; true`
		if a.Up {
			fb = `openvpn --config "$1" --cd "$2" --daemon "solipos-$3"`
		}
		if hostSystemd() {

		}
		_, err = hostSh(fb, nil, c.file, c.dir, path.Base(strings.TrimSuffix(c.file, ".conf")))
		return map[string]bool{"ok": true}, err
	case "vpn.ov.create":
		var a ovCreateArgs
		json.Unmarshal(raw, &a)
		return ovCreate(a)
	}
	return nil, errors.New("unknown_cmd")
}

type ovCreateArgs struct {
	Name   string `json:"name"`
	Port   int    `json:"port"`
	Proto  string `json:"proto"`
	Subnet string `json:"subnet"`
}

// ovCreate sets up a new OpenVPN server: its own PKI (easy-rsa), tls-crypt, NAT for clients that send all traffic
// through it, firewall, and the systemd unit (or a daemon where there is no systemd).
func ovCreate(a ovCreateArgs) (any, error) {
	if a.Name == "" {
		a.Name = "server"
	}
	if !reIface.MatchString(a.Name) {
		return nil, errors.New("bad_iface")
	}
	if a.Port <= 0 || a.Port > 65535 {
		a.Port = 1194
	}
	if a.Proto != "tcp" {
		a.Proto = "udp"
	}
	if a.Subnet == "" {
		a.Subnet = "10.9.0.0/24"
	}
	_, n, err := net.ParseCIDR(a.Subnet)
	if err != nil || n.IP.To4() == nil {
		return nil, errors.New("bad_subnet")
	}
	if ones, _ := n.Mask.Size(); ones > 29 || ones < 16 {
		return nil, errors.New("bad_subnet")
	}
	dir := "/etc/openvpn/server"
	file := dir + "/" + a.Name + ".conf"
	if hostExists(file) || hostExists("/etc/openvpn/"+a.Name+".conf") {
		return nil, errors.New("tunnel_exists")
	}
	if !hostHasCmd("openvpn") || !(hostExists("/usr/share/easy-rsa/easyrsa") || hostExists("/usr/share/easy-rsa/3/easyrsa")) || !hostHasCmd("iptables") {
		if err := installPkg(map[string]string{"*": "openvpn easy-rsa iptables", "pacman": "openvpn easy-rsa iptables"}); err != nil {
			return nil, fmt.Errorf("install openvpn: %v", err)
		}
	}
	_, _, wan := lanInfo()
	if wan == "" {
		return nil, errors.New("no_default_route")
	}
	if b, _ := hostSh(`ss -l"$2"n 2>/dev/null | awk '{print $4}' | grep -E "[:.]$1$" | head -n1`, nil, strconv.Itoa(a.Port), map[string]string{"udp": "u", "tcp": "t"}[a.Proto]); strings.TrimSpace(string(b)) != "" {
		return nil, errors.New("port_busy")
	}
	pki := dir + "/" + a.Name + "-easy-rsa"
	if _, err := hostSh(`set -e; mkdir -p "$1"; src=/usr/share/easy-rsa; [ -x $src/easyrsa ] || src=/usr/share/easy-rsa/3
rm -rf "$2"; mkdir -p "$2"; cp -r $src/. "$2"/; cd "$2"
export EASYRSA_BATCH=1 EASYRSA_CRL_DAYS=3650
./easyrsa init-pki >/dev/null 2>&1; EASYRSA_REQ_CN="SolipOS $3 CA" ./easyrsa --batch build-ca nopass >/dev/null 2>&1
./easyrsa --batch build-server-full server nopass >/dev/null 2>&1; ./easyrsa gen-crl >/dev/null 2>&1
chmod 644 pki/crl.pem
openvpn --genkey secret "$1/$3-tc.key" 2>/dev/null || openvpn --genkey --secret "$1/$3-tc.key"`, nil, dir, pki, a.Name); err != nil {
		return nil, fmt.Errorf("pki: %v", err)
	}
	ones, _ := n.Mask.Size()
	mask := net.IP(net.CIDRMask(ones, 32)).String()
	up := dir + "/" + a.Name + "-up.sh"
	down := dir + "/" + a.Name + "-down.sh"
	hostWrite(up, fmt.Sprintf("#!/bin/sh\n# SolipOS: let OpenVPN clients reach the internet and the home network\nsysctl -qw net.ipv4.ip_forward=1\niptables -t nat -C POSTROUTING -s %[1]s -o %[2]s -j MASQUERADE 2>/dev/null || iptables -t nat -A POSTROUTING -s %[1]s -o %[2]s -j MASQUERADE\niptables -C FORWARD -i \"$1\" -j ACCEPT 2>/dev/null || iptables -I FORWARD 1 -i \"$1\" -j ACCEPT\niptables -C FORWARD -o \"$1\" -j ACCEPT 2>/dev/null || iptables -I FORWARD 1 -o \"$1\" -j ACCEPT\nexit 0\n", n.String(), wan))
	hostWrite(down, fmt.Sprintf("#!/bin/sh\niptables -t nat -D POSTROUTING -s %[1]s -o %[2]s -j MASQUERADE 2>/dev/null\niptables -D FORWARD -i \"$1\" -j ACCEPT 2>/dev/null\niptables -D FORWARD -o \"$1\" -j ACCEPT 2>/dev/null\nexit 0\n", n.String(), wan))
	hostSh(`chmod 755 "$1" "$2"`, nil, up, down)
	conf := fmt.Sprintf(`# Created by SolipOS %[1]s
port %[2]d
proto %[3]s
dev tun
topology subnet
server %[4]s %[5]s
ca %[6]s/pki/ca.crt
cert %[6]s/pki/issued/server.crt
key %[6]s/pki/private/server.key
dh none
crl-verify %[6]s/pki/crl.pem
tls-crypt %[7]s/%[8]s-tc.key
data-ciphers AES-256-GCM:AES-128-GCM:CHACHA20-POLY1305
keepalive 10 120
persist-key
persist-tun
status %[7]s/%[8]s-status.log 10
status-version 2
script-security 2
up %[9]s
down %[10]s
verb 3
`, time.Now().Format("2006-01-02"), a.Port, a.Proto, n.IP, mask, pki, dir, a.Name, up, down)
	if err := hostWrite(file, conf); err != nil {
		return nil, err
	}
	hostWrite("/etc/sysctl.d/99-solipos-wireguard.conf", "net.ipv4.ip_forward = 1\n")
	hostSh(`sysctl -w net.ipv4.ip_forward=1 >/dev/null`, nil)
	if b, _ := hostSh(`command -v ufw >/dev/null && ufw status 2>/dev/null | head -n1`, nil); strings.Contains(string(b), "active") && !strings.Contains(string(b), "inactive") {
		hostSh(`ufw allow "$1/$2" comment SolipOS >/dev/null; ufw route allow in on tun0 >/dev/null`, nil, strconv.Itoa(a.Port), a.Proto)
	}
	if b, _ := hostSh(`command -v firewall-cmd >/dev/null && firewall-cmd --state 2>/dev/null`, nil); strings.TrimSpace(string(b)) == "running" {
		hostSh(`firewall-cmd -q --permanent --add-port="$1/$2"; firewall-cmd -q --permanent --add-masquerade; firewall-cmd -q --reload`, nil, strconv.Itoa(a.Port), a.Proto)
	}
	var serr error
	if hostSystemd() {
		_, serr = hostSh(`systemctl enable --now "openvpn-server@$1"`, nil, a.Name)
	} else {
		_, serr = hostSh(`openvpn --config "$1" --cd "$2" --daemon "solipos-$3"`, nil, file, dir, a.Name)
	}
	if serr != nil {
		return map[string]any{"ok": true, "name": a.Name, "warning": serr.Error()}, nil
	}
	return map[string]any{"ok": true, "name": a.Name}, nil
}
