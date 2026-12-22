package agent

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path"
	"runtime"
	"time"

	"github.com/vishu27/My_Apps/ZeroWait/agent/internal/device"
)

// The demo buttons create real faults on this computer. Each fault is harmless, is made only
// from things the agent owns or can start again, and is cleaned up when the agent closes.

const (
	demoFiles    = 6
	demoFileSize = 50 << 20
	demoLoadMax  = 5 * time.Minute
)

type demoLoad struct {
	cmd  *exec.Cmd
	done chan struct{}
	at   time.Time
}

func (l *demoLoad) pid() int { return l.cmd.Process.Pid }

var errNoDemo = errors.New("start the agent with --demo to use this")

func (e *Engine) DemoFault(ctx context.Context, kind string) (string, error) {
	if !e.demo {
		return "", errNoDemo
	}
	switch kind {
	case "service":
		_, label := e.dev.DemoService()
		err := e.dev.DemoStopService(ctx)
		if errors.Is(err, device.ErrNeedsAdmin) {
			return "", errors.New("stopping " + label + " needs administrator rights. Close ZeroWait, then right-click it and choose Run as administrator")
		}
		return label + " was stopped. Watch ZeroWait start it again.", err
	case "disk":
		return fmt.Sprintf("%d old temporary files (%s) were created. Watch ZeroWait clear them.", demoFiles, gb(demoFiles*demoFileSize)), e.makeClutter()
	case "load":
		return "A runaway task is using the processor. Watch ZeroWait find and stop it.", e.startLoad()
	case "outage":
		e.mu.Lock()
		defer e.mu.Unlock()
		if e.outage != nil {
			e.outage = nil
			return "The sample outage was removed.", nil
		}
		e.outage = &Outage{ID: "SAMPLE-1", Title: "Email is slow for everyone", Text: "Sample outage for the demo", Sample: true}
		return "A sample outage is showing. Real outages will come from your ticket tool.", nil
	}
	return "", ErrUnknown
}

func (e *Engine) JoinOutage() {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.outage != nil {
		e.outage.Joined = true
	}
}

func (e *Engine) makeClutter() error {
	d, err := e.dev.Disk()
	if err != nil {
		return err
	}
	if d.Free < 2<<30 {
		return errors.New("this computer has less than 2 GB free, so the demo will not add files")
	}
	r, _, err := openTemp(e.dev.TempDirs()[0])
	if err != nil {
		return err
	}
	defer r.Close()
	stage := demoDir + "-new"
	_ = r.RemoveAll(stage)
	if err := r.MkdirAll(stage, 0o700); err != nil {
		return err
	}
	block := make([]byte, 1<<20)
	for i := range block {
		block[i] = byte(i * 31)
	}
	old := time.Now().Add(-30 * 24 * time.Hour)
	for i := 0; i < demoFiles; i++ {
		name := path.Join(stage, fmt.Sprintf("old-installer-%d.tmp", i+1))
		f, err := r.OpenFile(name, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
		if err != nil {
			return err
		}
		for n := 0; n < demoFileSize && err == nil; n += len(block) {
			_, err = f.Write(block)
		}
		if err2 := f.Close(); err == nil {
			err = err2
		}
		if err == nil {
			err = r.Chtimes(name, old, old)
		}
		if err != nil {
			_ = r.RemoveAll(stage)
			return err
		}
	}
	// Publish all files in one move, so the cleaner sees the full set.
	_ = r.RemoveAll(demoDir)
	return r.Rename(stage, demoDir)
}

// cleanUpDemo removes everything the demo buttons made and starts the demo service again.
func (e *Engine) cleanUpDemo() {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if err := e.stopLoad(); err != nil {
		e.log.Printf("demo load: %v", err)
	}
	e.dev.DemoCleanup(ctx)
	if r, _, err := openTemp(e.dev.TempDirs()[0]); err == nil {
		_ = r.RemoveAll(demoDir)
		_ = r.RemoveAll(demoDir + "-new")
		r.Close()
	}
	e.mu.Lock()
	var ids []string
	for _, o := range e.st.Activity {
		if o.Pack == "demo-disk" && o.Batch != "" && !o.Undone && !o.Purged {
			ids = append(ids, o.ID)
		}
	}
	e.mu.Unlock()
	for _, id := range ids {
		_ = e.Purge(id)
	}
}

func (e *Engine) startLoad() error {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.load != nil {
		return errors.New("the runaway task is already running")
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	cmd := exec.Command(exe, "demo-load")
	if err := cmd.Start(); err != nil {
		return err
	}
	l := &demoLoad{cmd: cmd, done: make(chan struct{}), at: time.Now()}
	e.load = l
	go func() {
		_ = cmd.Wait()
		close(l.done)
		e.mu.Lock()
		if e.load == l {
			e.load = nil
		}
		e.mu.Unlock()
	}()
	return nil
}

// loadStuck is true when three readings in a row show the demo task using a large share of the processor.
func (e *Engine) loadStuck() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.load == nil {
		return false
	}
	hot := 0
	for i := len(e.perf) - 1; i >= 0 && e.perf[i].at.After(e.load.at); i-- {
		busy := e.perf[i].CPU > 60
		for _, p := range e.perf[i].Procs {
			if p.PID == e.load.pid() {
				busy = p.CPU > 25
			}
		}
		if !busy {
			break
		}
		hot++
	}
	return hot >= 3
}

func (e *Engine) stopLoad() error {
	e.mu.Lock()
	l := e.load
	e.mu.Unlock()
	if l == nil {
		return nil
	}
	if err := l.cmd.Process.Kill(); err != nil && !errors.Is(err, os.ErrProcessDone) {
		return err
	}
	select {
	case <-l.done:
	case <-time.After(5 * time.Second):
		return errors.New("the task did not stop")
	}
	e.mu.Lock()
	if e.load == l {
		e.load = nil
	}
	e.mu.Unlock()
	return nil
}

// BurnCPU is the runaway task. It ends by itself in case the agent is no longer there to stop it.
func BurnCPU() {
	n := max(1, runtime.NumCPU()*3/4)
	for i := 0; i < n; i++ {
		go func() {
			for x := uint64(1); ; x = x*6364136223846793005 + 1442695040888963407 {
				_ = x
			}
		}()
	}
	time.Sleep(demoLoadMax)
}
