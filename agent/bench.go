package main

import (
	"bufio"
	"bytes"
	"compress/flate"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	mrand "math/rand"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/shirou/gopsutil/v4/disk"
)

type Metric struct {
	Value  float64 `json:"value"`
	Unit   string  `json:"unit"`
	Detail string  `json:"detail,omitempty"`
}

type benchStep struct {
	ID  string `json:"id"`
	Est int    `json:"est"`
}

type BenchState struct {
	Running  bool              `json:"running"`
	ID       string            `json:"id"`
	Profile  string            `json:"profile"`
	Steps    []benchStep       `json:"steps"`
	Step     string            `json:"step"`
	StepIdx  int               `json:"stepIdx"`
	Progress float64           `json:"progress"`
	ETA      int               `json:"eta"`
	Started  int64             `json:"started"`
	Finished int64             `json:"finished"`
	Error    string            `json:"error,omitempty"`
	Results  map[string]Metric `json:"results"`
	MaxTemp  float64           `json:"maxTemp,omitempty"`
	TempAt   string            `json:"tempAt,omitempty"`
	Throttle bool              `json:"throttle,omitempty"`
}

var bench = struct {
	sync.Mutex
	st      BenchState
	cancel  context.CancelFunc
	stepAt  time.Time
	lastRun time.Time
}{st: BenchState{Results: map[string]Metric{}}}

var lastSnap atomic.Pointer[Snapshot]

var benchSteps = []struct {
	id         string
	quick, all int
}{
	{"cpu_int_1t", 5, 12}, {"cpu_int_mt", 8, 20}, {"cpu_fp_1t", 4, 10}, {"cpu_fp_mt", 6, 15},
	{"cpu_hash", 3, 6}, {"mem_bw", 5, 12}, {"disk", 20, 60}, {"gpu", 40, 120},
}

type benchArgs struct {
	Profile string             `json:"profile"`
	Tests   []string           `json:"tests"`
	Dir     string             `json:"dir"`
	Limits  map[string]float64 `json:"limits"`
}

func powerCall(cmd string, raw json.RawMessage) (any, error) {
	if len(cmd) > 4 && cmd[:4] == "vpn." {
		return vpnCall(cmd, raw)
	}
	switch cmd {
	case "gpu.procs":
		return gpuProcs(raw)
	case "gpu.http":
		return gpuHTTP(raw)
	case "gpu.park":
		return gpuPark(raw)
	case "gpu.unpark":
		return gpuUnpark(raw)
	case "gpu.parked":
		return gpuParked()
	case "gpu.waitwake":
		return gpuWaitWake(raw)
	case "gpu.go":
		return gpuGo(raw)
	case "inventory":
		return inventory(string(raw) == `{"refresh":true}`), nil
	case "status":
		bench.Lock()
		defer bench.Unlock()
		s := bench.st
		s.Results = map[string]Metric{}
		for k, v := range bench.st.Results {
			s.Results[k] = v
		}
		if s.Running {
			s.Progress, s.ETA = benchProgress()
		}
		return s, nil
	case "start":
		var a benchArgs
		json.Unmarshal(raw, &a)
		return startBench(a)
	case "cancel":
		bench.Lock()
		if bench.cancel != nil {
			bench.cancel()
		}
		bench.Unlock()
		return map[string]bool{"ok": true}, nil
	}
	return nil, errors.New("unknown_cmd")
}

func benchProgress() (float64, int) {
	total, done := 0, 0
	for i, s := range bench.st.Steps {
		total += s.Est
		if i < bench.st.StepIdx {
			done += s.Est
		}
	}
	if bench.st.StepIdx < len(bench.st.Steps) {
		cur := bench.st.Steps[bench.st.StepIdx].Est
		el := int(time.Since(bench.stepAt).Seconds())
		if el > cur {
			el = cur
		}
		done += el
	}
	if total == 0 {
		return 0, 0
	}
	return float64(done) / float64(total), total - done
}

func startBench(a benchArgs) (any, error) {
	bench.Lock()
	defer bench.Unlock()
	if bench.st.Running {
		return nil, errors.New("bench_busy")
	}
	if time.Since(bench.lastRun) < 15*time.Second {
		return nil, errors.New("bench_rate")
	}
	if hot := hotNow(a.Limits, false); hot != "" {
		return nil, errors.New("bench_hot")
	}
	full := a.Profile == "full"
	want := map[string]bool{}
	for _, t := range a.Tests {
		want[t] = true
	}
	steps := []benchStep{}
	for _, s := range benchSteps {
		if len(want) > 0 && !want[s.id] && !(s.id == "disk" && want["disk"]) {
			continue
		}
		if s.id == "gpu" && clpeakBin() == "" {
			continue
		}
		est := s.quick
		if full {
			est = s.all
		}
		steps = append(steps, benchStep{s.id, est})
	}
	ctx, cancel := context.WithCancel(context.Background())
	bench.cancel = cancel
	bench.lastRun = time.Now()
	bench.st = BenchState{Running: true, ID: strconv.FormatInt(time.Now().UnixNano(), 36), Profile: map[bool]string{true: "full", false: "quick"}[full], Steps: steps, Started: time.Now().Unix(), Results: map[string]Metric{}}
	bench.stepAt = time.Now()
	go runBench(ctx, a)
	return bench.st, nil
}

func hotNow(limits map[string]float64, diskStep bool) string {
	s := lastSnap.Load()
	if s == nil {
		return ""
	}
	for _, g := range s.Gauges {
		if g.Value == nil {
			continue
		}
		lim, ok := limits[g.Threshold]
		if !ok || lim <= 0 {
			continue
		}
		if (g.Threshold == "nvme_temp" || strings.HasPrefix(g.Threshold, "smart_")) && !diskStep {
			continue
		}
		if *g.Value >= lim {
			return fmt.Sprintf("%s %s %.0f°C", g.Label, g.Detail, *g.Value)
		}
	}
	return ""
}

func tempMax() (float64, string) {
	s := lastSnap.Load()
	if s == nil {
		return 0, ""
	}
	var mx float64
	var at string
	for _, g := range s.Gauges {
		if g.Value != nil && (g.Threshold == "cpu_temp" || g.Threshold == "gpu_temp") && *g.Value > mx {
			mx, at = *g.Value, g.Label+" "+g.Detail
		}
	}
	return mx, strings.TrimSpace(at)
}

func cpuFreqAvg() float64 {
	s := lastSnap.Load()
	if s == nil {
		return 0
	}
	var sum float64
	n := 0
	for k, v := range s.Values {
		if strings.HasPrefix(k, "cpu.freq.") {
			sum += v
			n++
		}
	}
	if n == 0 {
		return 0
	}
	return sum / float64(n)
}

func runBench(ctx context.Context, a benchArgs) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := make(chan struct{})
	var abort atomic.Value
	go func() {
		t := time.NewTicker(time.Second)
		defer t.Stop()
		var f0, fmin float64
		for {
			select {
			case <-stop:
				return
			case <-t.C:
			}
			bench.Lock()
			step := bench.st.Step
			if mx, at := tempMax(); mx > bench.st.MaxTemp {
				bench.st.MaxTemp, bench.st.TempAt = mx, at
			}
			bench.Unlock()
			if hot := hotNow(a.Limits, step == "disk"); hot != "" {
				abort.Store("bench_overheat:" + hot)
				cancel()
				return
			}
			if f := cpuFreqAvg(); f > 0 && strings.HasPrefix(step, "cpu") {
				if f0 == 0 {
					f0, fmin = f, f
				}
				if f < fmin {
					fmin = f
				}
				if fmin < f0*0.75 {
					bench.Lock()
					bench.st.Throttle = true
					bench.Unlock()
				}
			}
		}
	}()
	bench.Lock()
	steps := bench.st.Steps
	full := bench.st.Profile == "full"
	bench.Unlock()
	for i, s := range steps {
		if ctx.Err() != nil {
			break
		}
		bench.Lock()
		bench.st.StepIdx, bench.st.Step, bench.stepAt = i, s.ID, time.Now()
		bench.Unlock()
		res, err := runStep(ctx, s, a, full)
		bench.Lock()
		for k, v := range res {
			bench.st.Results[k] = v
		}
		if err != nil && ctx.Err() == nil {
			bench.st.Error = s.ID + ": " + err.Error()
		}
		bench.Unlock()
	}
	close(stop)
	bench.Lock()
	if v := abort.Load(); v != nil {
		bench.st.Error = v.(string)
	} else if ctx.Err() != nil && bench.st.Error == "" {
		bench.st.Error = "bench_cancelled"
	}
	bench.st.Running, bench.st.Finished, bench.st.StepIdx, bench.st.Step = false, time.Now().Unix(), len(steps), ""
	bench.cancel = nil
	bench.Unlock()
}

func runStep(ctx context.Context, s benchStep, a benchArgs, full bool) (map[string]Metric, error) {
	d := time.Duration(s.Est) * time.Second
	threads := runtime.NumCPU()
	switch s.ID {
	case "cpu_int_1t":
		return map[string]Metric{"cpu_int_1t": {parallel(ctx, 1, d, compressWork), "MB/s", "deflate"}}, nil
	case "cpu_int_mt":
		v := parallel(ctx, threads, d, compressWork)
		return map[string]Metric{"cpu_int_mt": {v, "MB/s", fmt.Sprintf("deflate × %d", threads)}}, nil
	case "cpu_fp_1t":
		return map[string]Metric{"cpu_fp_1t": {parallel(ctx, 1, d, fpWork) / 1000, "GFLOPS", "fp64"}}, nil
	case "cpu_fp_mt":
		v := parallel(ctx, threads, d, fpWork) / 1000
		return map[string]Metric{"cpu_fp_mt": {v, "GFLOPS", fmt.Sprintf("fp64 × %d", threads)}}, nil
	case "cpu_hash":
		return map[string]Metric{"cpu_hash_1t": {parallel(ctx, 1, d, hashWork), "MB/s", "SHA-256"}}, nil
	case "mem_bw":
		return map[string]Metric{"mem_bw_gbs": {memBench(ctx, d), "GB/s", "copy"}}, nil
	case "disk":
		return diskBench(ctx, a.Dir, full, d)
	case "gpu":
		return gpuBench(ctx, d)
	}
	return nil, nil
}

type workFn func(ctx context.Context, until time.Time) float64

func parallel(ctx context.Context, n int, d time.Duration, fn workFn) float64 {
	until := time.Now().Add(d)
	var wg sync.WaitGroup
	var mu sync.Mutex
	total := 0.0
	start := time.Now()
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			v := fn(ctx, until)
			mu.Lock()
			total += v
			mu.Unlock()
		}()
	}
	wg.Wait()
	el := time.Since(start).Seconds()
	if el <= 0 {
		return 0
	}
	return total / el
}

var corpus = func() []byte {
	words := strings.Fields("the of and to in is that for it as was with be by on not he this are or his from at which but have an they you were her she there would their we him been has when who will more no if out so said what up its about into than them can only other new some could time these two may then do first any my now such like our over man me even most made after also did many before must through back years where much your way well down should because each just those people how too little state good very make world still own see men work long get here between both life being under never day same another know while last might us great old year off come since against go came right used take three")
	var b bytes.Buffer
	r := mrand.New(mrand.NewSource(7))
	for b.Len() < 1<<20 {
		b.WriteString(words[r.Intn(len(words))])
		if r.Intn(9) == 0 {
			fmt.Fprintf(&b, " %d", r.Intn(100000))
		}
		b.WriteByte(' ')
	}
	return b.Bytes()[:1<<20]
}()

func compressWork(ctx context.Context, until time.Time) float64 {
	w, _ := flate.NewWriter(nil, 6)
	var out bytes.Buffer
	n := 0.0
	for time.Now().Before(until) && ctx.Err() == nil {
		out.Reset()
		w.Reset(&out)
		w.Write(corpus)
		w.Close()
		n += float64(len(corpus)) / 1e6
	}
	return n
}

func hashWork(ctx context.Context, until time.Time) float64 {
	n := 0.0
	for time.Now().Before(until) && ctx.Err() == nil {
		for i := 0; i < 16; i++ {
			sha256.Sum256(corpus)
		}
		n += 16 * float64(len(corpus)) / 1e6
	}
	return n
}

var fpSink atomic.Uint64

func fpWork(ctx context.Context, until time.Time) float64 {
	a0, a1, a2, a3, a4, a5, a6, a7 := 1.0, 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7
	const m, c = 0.999999, 0.000001
	ops := 0.0
	for time.Now().Before(until) && ctx.Err() == nil {
		for i := 0; i < 1<<20; i++ {
			a0 = a0*m + c
			a1 = a1*m + c
			a2 = a2*m + c
			a3 = a3*m + c
			a4 = a4*m + c
			a5 = a5*m + c
			a6 = a6*m + c
			a7 = a7*m + c
		}
		ops += 16 * (1 << 20) / 1e6
	}
	fpSink.Add(uint64(a0 + a1 + a2 + a3 + a4 + a5 + a6 + a7))
	return ops
}

func memBench(ctx context.Context, d time.Duration) float64 {
	threads := runtime.NumCPU()
	per := (512 << 20) / threads / 2
	if per > 64<<20 {
		per = 64 << 20
	}
	if per < 4<<20 {
		per = 4 << 20
	}
	return parallel(ctx, threads, d, func(ctx context.Context, until time.Time) float64 {
		src, dst := make([]byte, per), make([]byte, per)
		for i := range src {
			src[i] = byte(i)
		}
		n := 0.0
		for time.Now().Before(until) && ctx.Err() == nil {
			copy(dst, src)
			copy(src, dst)
			n += 4 * float64(per) / 1e9
		}
		return n
	}) * 1
}

func diskBench(ctx context.Context, dir string, full bool, d time.Duration) (map[string]Metric, error) {
	if dir == "" {
		dir = os.TempDir()
	}
	if st, err := os.Stat(dir); err != nil || !st.IsDir() {
		dir = os.TempDir()
	}
	size := int64(256 << 20)
	if full {
		size = 1 << 30
	}
	if u, err := disk.Usage(dir); err == nil {
		for size > 32<<20 && int64(u.Free) < size*3 {
			size /= 2
		}
		if int64(u.Free) < size*2 {
			return nil, errors.New("bench_nospace")
		}
	}
	path := filepath.Join(dir, ".solipos-bench.tmp")
	defer os.Remove(path)
	block := 4 << 20
	buf := alignedBuf(block)
	rand.Read(buf)
	f, err := os.OpenFile(path, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, err
	}
	t0 := time.Now()
	var written int64
	for written < size && ctx.Err() == nil {
		n, err := f.Write(buf)
		if err != nil {
			f.Close()
			return nil, err
		}
		written += int64(n)
	}
	f.Sync()
	f.Close()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	res := map[string]Metric{"disk_seq_write_mbs": {float64(written) / 1e6 / time.Since(t0).Seconds(), "MB/s", shortName(dir, 60)}}
	rf, direct, err := openDirect(path)
	if err != nil {
		return res, err
	}
	t0 = time.Now()
	var read int64
	for ctx.Err() == nil {
		n, err := rf.Read(buf)
		read += int64(n)
		if err != nil || n == 0 {
			break
		}
	}
	rf.Close()
	detail := shortName(dir, 60)
	if !direct {
		detail += " · cache"
	}
	res["disk_seq_read_mbs"] = Metric{float64(read) / 1e6 / time.Since(t0).Seconds(), "MB/s", detail}
	if direct && ctx.Err() == nil {
		iops := randIOPS(ctx, path, written, d/3)
		if iops > 0 {
			res["disk_rand_iops"] = Metric{iops, "IOPS", "4K · QD32"}
		}
	}
	return res, nil
}

func alignedBuf(n int) []byte {
	b := make([]byte, n+4096)
	off := 4096 - int(uintptrOf(b)&4095)
	if off == 4096 {
		off = 0
	}
	return b[off : off+n]
}

func randIOPS(ctx context.Context, path string, size int64, d time.Duration) float64 {
	blocks := size / 4096
	if blocks < 16 {
		return 0
	}
	until := time.Now().Add(d)
	var ops atomic.Int64
	var wg sync.WaitGroup
	start := time.Now()
	for i := 0; i < 32; i++ {
		wg.Add(1)
		go func(seed int64) {
			defer wg.Done()
			f, direct, err := openDirect(path)
			if err != nil || !direct {
				return
			}
			defer f.Close()
			buf := alignedBuf(4096)
			r := mrand.New(mrand.NewSource(seed))
			for time.Now().Before(until) && ctx.Err() == nil {
				if _, err := f.ReadAt(buf, r.Int63n(blocks)*4096); err != nil {
					return
				}
				ops.Add(1)
			}
		}(int64(i + 1))
	}
	wg.Wait()
	return float64(ops.Load()) / time.Since(start).Seconds()
}

var reClDev = regexp.MustCompile(`Device:\s*(.+)$`)
var reClVal = regexp.MustCompile(`^[\w\d]+\s*:\s*([\d.]+)`)

func clpeakBin() string { return haveTool("clpeak") }

func gpuBench(ctx context.Context, d time.Duration) (map[string]Metric, error) {
	bin := clpeakBin()
	if bin == "" {
		return nil, nil
	}
	cctx, cancel := context.WithTimeout(ctx, d+60*time.Second)
	defer cancel()
	cmd := toolCmd(bin, "--compute-sp", "--compute-hp", "--global-bandwidth")
	out, err := runCtx(cctx, cmd)
	if err != nil && len(out) == 0 {
		return nil, err
	}
	type dev struct{ fp32, fp16, bw float64 }
	var devs []*dev
	var cur *dev
	sect := ""
	sc := bufio.NewScanner(bytes.NewReader(out))
	for sc.Scan() {
		l := strings.TrimSpace(sc.Text())
		low := strings.ToLower(l)
		if reClDev.MatchString(l) {
			cur = &dev{}
			devs = append(devs, cur)
			sect = ""
			continue
		}
		if cur == nil {
			continue
		}
		switch {
		case strings.HasPrefix(low, "global memory bandwidth"):
			sect = "bw"
		case strings.HasPrefix(low, "single-precision compute"):
			sect = "fp32"
		case strings.HasPrefix(low, "half-precision compute"):
			sect = "fp16"
		default:
			if m := reClVal.FindStringSubmatch(l); m != nil {
				v, _ := strconv.ParseFloat(m[1], 64)
				switch sect {
				case "bw":
					cur.bw = max(cur.bw, v)
				case "fp32":
					cur.fp32 = max(cur.fp32, v)
				case "fp16":
					cur.fp16 = max(cur.fp16, v)
				}
			}
		}
	}
	var fp32, fp16, bw float64
	for _, x := range devs {
		if x.fp32 > 100 {
			fp32 += x.fp32
			fp16 += x.fp16
			bw += x.bw
		}
	}
	if fp32 == 0 {
		return nil, errors.New("clpeak")
	}
	return map[string]Metric{"gpu_fp32_gflops": {fp32, "GFLOPS", "OpenCL"}, "gpu_fp16_gflops": {fp16, "GFLOPS", "OpenCL"}, "gpu_mem_bw_gbs": {bw, "GB/s", "OpenCL"}}, nil
}

func (a *Agent) handlePower(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Cmd  string          `json:"cmd"`
		Args json.RawMessage `json:"args"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		jsonErr(w, 400, "bad_request")
		return
	}
	v, err := powerCall(req.Cmd, req.Args)
	if err != nil {
		jsonErr(w, 409, err.Error())
		return
	}
	writeJSON(w, v)
}

func (a *Agent) handleNetBench(w http.ResponseWriter, r *http.Request) {
	mb, _ := strconv.Atoi(r.URL.Query().Get("mb"))
	if mb <= 0 || mb > 2048 {
		mb = 64
	}
	buf := make([]byte, 1<<20)
	rand.Read(buf)
	w.Header().Set("content-type", "application/octet-stream")
	w.Header().Set("content-length", strconv.Itoa(mb<<20))
	for i := 0; i < mb; i++ {
		if _, err := w.Write(buf); err != nil {
			return
		}
	}
}
