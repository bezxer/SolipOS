package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Who is using the GPU: compute processes from nvidia-smi, with the Docker container each one runs in.

type gpuProc struct {
	GPU       int     `json:"gpu"`
	PID       int     `json:"pid"`
	Name      string  `json:"name"`
	MemMiB    float64 `json:"mem"`
	SM        float64 `json:"sm"` // % of the GPU's compute, -1 when unknown
	Container string  `json:"container,omitempty"`
}

type gpuInfo struct {
	Index    int     `json:"index"`
	Name     string  `json:"name"`
	Util     float64 `json:"util"`
	MemUsed  float64 `json:"memUsed"`
	MemTotal float64 `json:"memTotal"`
	Temp     float64 `json:"temp"`
	Power    float64 `json:"power"`
	PLimit   float64 `json:"plimit"`
}

var reCgroupID = regexp.MustCompile(`(?:docker[-/]|/docker/|containerd/|cri-containerd-|libpod-)([0-9a-f]{64})`)

func containerOfPid(pid int) string {
	b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/cgroup")
	if err != nil {
		return ""
	}
	if m := reCgroupID.FindSubmatch(b); m != nil {
		return string(m[1])
	}
	return ""
}

func gpuProcs(raw json.RawMessage) (any, error) {
	var a struct{ Lite bool }
	json.Unmarshal(raw, &a)
	bin := haveTool("nvidia-smi", "/usr/bin/nvidia-smi", `C:\Windows\System32\nvidia-smi.exe`, `C:\Program Files\NVIDIA Corporation\NVSMI\nvidia-smi.exe`)
	if bin == "" {
		return map[string]any{"gpus": []gpuInfo{}, "procs": []gpuProc{}, "nvidia": false}, nil
	}
	out, err := toolCmd(bin, "--query-gpu=index,uuid,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit", "--format=csv,noheader,nounits").Output()
	if err != nil {
		return nil, errors.New("nvidia_smi_failed")
	}
	gpus, byUUID := []gpuInfo{}, map[string]int{}
	for _, l := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		p := strings.Split(l, ",")
		if len(p) < 9 {
			continue
		}
		g := gpuInfo{Index: int(num(p[0])), Name: strings.TrimSpace(p[2]), Util: num(p[3]), MemUsed: num(p[4]), MemTotal: num(p[5]), Temp: num(p[6]), Power: num(p[7]), PLimit: num(p[8])}
		byUUID[strings.TrimSpace(p[1])] = g.Index
		gpus = append(gpus, g)
	}
	procs := []gpuProc{}
	if a.Lite {
		return map[string]any{"gpus": gpus, "procs": procs, "nvidia": true}, nil
	}
	if out, err := toolCmd(bin, "--query-compute-apps=gpu_uuid,pid,used_memory,process_name", "--format=csv,noheader,nounits").Output(); err == nil {
		for _, l := range strings.Split(strings.TrimSpace(string(out)), "\n") {
			p := strings.SplitN(l, ",", 4)
			if len(p) < 4 {
				continue
			}
			pid := int(num(p[1]))
			name := strings.TrimSpace(p[3])
			if i := strings.LastIndexAny(name, `/\`); i >= 0 {
				name = name[i+1:]
			}
			procs = append(procs, gpuProc{GPU: byUUID[strings.TrimSpace(p[0])], PID: pid, Name: name, MemMiB: num(p[2]), SM: -1, Container: containerOfPid(pid)})
		}
	}
	// per-process compute share; pmon is slow-ish (one sample) and missing on some drivers, so it is optional
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	if out, err := toolCmdCtx(ctx, bin, "pmon", "-c", "1", "-s", "u").Output(); err == nil {
		sm := map[int]float64{}
		for _, l := range strings.Split(string(out), "\n") {
			f := strings.Fields(l)
			if len(f) < 4 || strings.HasPrefix(f[0], "#") {
				continue
			}
			if pid, err := strconv.Atoi(f[1]); err == nil {
				if v, err := strconv.ParseFloat(f[3], 64); err == nil {
					sm[pid] += v
				}
			}
		}
		for i := range procs {
			if v, ok := sm[procs[i].PID]; ok {
				procs[i].SM = v
			} else {
				procs[i].SM = 0
			}
		}
	}
	return map[string]any{"gpus": gpus, "procs": procs, "nvidia": true}, nil
}

// gpuHTTP asks a service on this machine to let go of its models (ComfyUI /free, Ollama keep_alive 0, llama.cpp
// /models/unload …). Only private and loopback addresses: it is a way to reach containers, not a general proxy.
func gpuHTTP(raw json.RawMessage) (any, error) {
	var a struct {
		Method, URL, Body string
	}
	json.Unmarshal(raw, &a)
	u, err := url.Parse(a.URL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return nil, errors.New("bad_request")
	}
	ip := net.ParseIP(u.Hostname())
	if ip == nil || !(ip.IsLoopback() || ip.IsPrivate()) {
		return nil, errors.New("bad_request")
	}
	if a.Method == "" {
		a.Method = "GET"
	}
	req, _ := http.NewRequest(a.Method, a.URL, bytes.NewReader([]byte(a.Body)))
	if a.Body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := (&http.Client{Timeout: 20 * time.Second}).Do(req)
	if err != nil {
		return map[string]any{"status": 0, "error": err.Error()}, nil
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	return map[string]any{"status": resp.StatusCode, "body": string(b)}, nil
}
