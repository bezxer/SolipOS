package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math/big"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const codeTTL = 15 * time.Minute
const maxTries = 5

var codeMu sync.Mutex

type codeState struct {
	Code    string `json:"code"`
	Expires int64  `json:"expires"`
	Tries   int    `json:"tries"`
}

func codeFile(c *Config) string { return filepath.Join(c.dir, "pairing-code.json") }

func readCode(c *Config) codeState {
	var s codeState
	if b, err := os.ReadFile(codeFile(c)); err == nil {
		json.Unmarshal(b, &s)
	}
	return s
}

func newCode(c *Config) (codeState, error) {
	n, _ := rand.Int(rand.Reader, big.NewInt(1000000))
	s := codeState{Code: fmt.Sprintf("%06d", n.Int64()), Expires: time.Now().Add(codeTTL).Unix()}
	b, _ := json.Marshal(s)
	return s, os.WriteFile(codeFile(c), b, 0o600)
}

func currentCode(c *Config) (string, error) {
	codeMu.Lock()
	defer codeMu.Unlock()
	s := readCode(c)
	if s.Code == "" || time.Now().Unix() > s.Expires || s.Tries >= maxTries {
		var err error
		if s, err = newCode(c); err != nil {
			return "", err
		}
	}
	return s.Code, nil
}

func tokenHash(t string) string {
	h := sha256.Sum256([]byte(t))
	return hex.EncodeToString(h[:])
}

func (a *Agent) authorized(r *http.Request) bool {
	t := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	if t == "" {
		return false
	}
	h := tokenHash(t)
	a.cfg.mu.Lock()
	defer a.cfg.mu.Unlock()
	for _, p := range a.cfg.Peers {
		if subtle.ConstantTimeCompare([]byte(p.TokenHash), []byte(h)) == 1 {
			return true
		}
	}
	return false
}

func (a *Agent) handlePair(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodDelete {
		if !a.authorized(r) {
			jsonErr(w, 401, "unauthorized")
			return
		}
		h := tokenHash(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
		a.cfg.mu.Lock()
		keep := a.cfg.Peers[:0]
		for _, p := range a.cfg.Peers {
			if p.TokenHash != h {
				keep = append(keep, p)
			}
		}
		a.cfg.Peers = keep
		a.cfg.save()
		a.cfg.mu.Unlock()
		writeJSON(w, map[string]bool{"ok": true})
		return
	}
	var req struct {
		Nonce  string `json:"nonce"`
		Proof  string `json:"proof"`
		Server struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"server"`
	}
	if json.NewDecoder(r.Body).Decode(&req) != nil || len(req.Nonce) < 16 || req.Server.ID == "" {
		jsonErr(w, 400, "bad_request")
		return
	}
	codeMu.Lock()
	s := readCode(a.cfg)
	valid := s.Code != "" && time.Now().Unix() <= s.Expires && s.Tries < maxTries
	ok := false
	if valid {
		m := hmac.New(sha256.New, []byte(s.Code))
		m.Write([]byte(a.fingerprint + req.Nonce))
		ok = hmac.Equal([]byte(hex.EncodeToString(m.Sum(nil))), []byte(strings.ToLower(req.Proof)))
	}
	if !ok {
		s.Tries++
		b, _ := json.Marshal(s)
		os.WriteFile(codeFile(a.cfg), b, 0o600)
		codeMu.Unlock()
		time.Sleep(time.Second)
		if !valid || s.Tries >= maxTries {
			jsonErr(w, 403, "code_expired")
		} else {
			jsonErr(w, 403, "wrong_code")
		}
		return
	}
	newCode(a.cfg)
	codeMu.Unlock()

	token := randHex(32)
	a.cfg.mu.Lock()
	peers := a.cfg.Peers[:0]
	for _, p := range a.cfg.Peers {
		if p.ServerID != req.Server.ID {
			peers = append(peers, p)
		}
	}
	a.cfg.Peers = append(peers, Peer{ServerID: req.Server.ID, ServerName: req.Server.Name, TokenHash: tokenHash(token), Paired: time.Now().Unix()})
	err := a.cfg.save()
	a.cfg.mu.Unlock()
	if err != nil {
		jsonErr(w, 500, err.Error())
		return
	}
	logf("paired with %s (%s)", req.Server.Name, req.Server.ID)
	writeJSON(w, map[string]any{"token": token, "info": a.info()})
}
