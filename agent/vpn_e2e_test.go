package main

import (
	"encoding/json"
	"os"
	"testing"
)

// run inside the "srv" network namespace: go test -run TestVPNE2E (see /tmp/topo.sh)
func TestVPNE2E(t *testing.T) {
	if os.Getenv("VPN_E2E") == "" {
		t.Skip("needs the netns lab")
	}
	r, err := wgCreate(wgCreateArgs{Iface: "wg0", Port: 51820, Subnet: "10.8.0.0/24"})
	if err != nil {
		t.Fatal("create:", err)
	}
	t.Logf("create: %v", r)
	os.MkdirAll("/tmp/e2e", 0o755)
	for _, m := range []string{"server", "home", "full"} {
		r, err := wgAdd(wgAddArgs{Iface: "wg0", Name: "dev-" + m, Mode: m, Endpoint: "203.0.113.1:51820"})
		if err != nil {
			t.Fatal("add", m, err)
		}
		b, _ := json.Marshal(r)
		t.Logf("add %s: %s", m, b)
		os.WriteFile("/tmp/e2e/"+m+".conf", []byte(r.(map[string]any)["config"].(string)), 0o600)
	}
	st := vpnStatus()
	b, _ := json.MarshalIndent(st, "", " ")
	t.Logf("status: %s", b)
}

func TestVPNNatFix(t *testing.T) {
	if os.Getenv("VPN_E2E") == "" {
		t.Skip("needs the netns lab")
	}
	t.Logf("before fix: internet=%v", wgInternetOK("10.8.0.1/24", "wg0"))
	r, err := wgEnableInternet("wg0")
	t.Logf("fix: %v %v", r, err)
	t.Logf("after fix: internet=%v", wgInternetOK("10.8.0.1/24", "wg0"))
}

func TestOVE2E(t *testing.T) {
	if os.Getenv("VPN_E2E") == "" {
		t.Skip("needs the netns lab")
	}
	r, err := ovCreate(ovCreateArgs{Name: "home", Port: 1194, Subnet: "10.9.0.0/24"})
	if err != nil {
		t.Fatal("create:", err)
	}
	t.Logf("create: %v", r)
	for _, m := range []string{"server", "home", "full"} {
		r, err := ovAdd(ovArgs{Tunnel: "home", Name: "ov-" + m, Mode: m, Endpoint: "203.0.113.1"})
		if err != nil {
			t.Fatal("add", m, err)
		}
		os.WriteFile("/tmp/e2e/ov-"+m+".ovpn", []byte(r.(map[string]string)["config"]), 0o600)
	}
	for _, tn := range ovFind() {
		if tn.Name == "home" {
			t.Logf("found: active=%v pki=%v clients=%d", tn.Active, tn.Pki, len(tn.Clients))
		}
	}
}

func TestVPNRemove(t *testing.T) {
	if os.Getenv("VPN_E2E") == "" {
		t.Skip("needs the netns lab")
	}
	b, _ := os.ReadFile("/tmp/e2e/home.conf")
	pub := ""
	for _, tn := range vpnStatus().WireGuard {
		for _, p := range tn.Peers {
			if p.Name == "dev-home" {
				pub = p.PublicKey
			}
		}
	}
	_ = b
	r, err := wgRemove("wg0", pub)
	t.Logf("wg remove: %v %v", r, err)
	r, err = ovRevoke(ovArgs{Tunnel: "home", Name: "ov-home"})
	t.Logf("ov revoke: %v %v", r, err)
}

func TestOVRevokeClean(t *testing.T) {
	if os.Getenv("VPN_E2E") == "" {
		t.Skip("needs the netns lab")
	}
	_, err := ovAdd(ovArgs{Tunnel: "home", Name: "ov-tmp", Mode: "server", Endpoint: "203.0.113.1"})
	t.Logf("add: %v", err)
	r, err := ovRevoke(ovArgs{Tunnel: "home", Name: "ov-tmp"})
	t.Logf("revoke: %v %v", r, err)
}
