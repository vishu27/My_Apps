package main

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/windows"

	"github.com/vishu27/My_Apps/ZeroWait/agent/internal/device"
)

type lockedBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}
func (l *lockedBuffer) String() string { l.mu.Lock(); defer l.mu.Unlock(); return l.b.String() }

// TestStopCleansUp stops the print service, stops the agent, and expects the agent to leave the
// computer as it found it. It needs administrator rights, so it only runs when asked for.
func TestStopCleansUp(t *testing.T) {
	exe := os.Getenv("ZW_STOP_TEST")
	if exe == "" {
		t.Skip("set ZW_STOP_TEST to the path of zerowait.exe")
	}
	dir := t.TempDir()
	// Automatic fixes are off, so only the cleanup can start the print service again.
	if err := os.WriteFile(filepath.Join(dir, "state.json"), []byte(`{"settings":{"auto_fix":false},"next_ticket":1}`), 0o600); err != nil {
		t.Fatal(err)
	}
	// The signal needs a console. This does nothing when there already is one.
	_, _, _ = windows.NewLazySystemDLL("kernel32.dll").NewProc("AllocConsole").Call()
	cmd := exec.Command(exe, "--demo", "--no-open", "--port", "0", "--state", dir)
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NEW_PROCESS_GROUP}
	var out lockedBuffer
	cmd.Stdout, cmd.Stderr = &out, &out
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 120 && !strings.Contains(out.String(), "Window:"); i++ {
		time.Sleep(500 * time.Millisecond)
	}
	time.Sleep(3 * time.Second)

	ctx, dev := context.Background(), device.New()
	left := filepath.Join(os.TempDir(), "ZeroWaitDemo")
	if err := os.MkdirAll(left, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := dev.DemoStopService(ctx); err != nil {
		t.Fatal(err)
	}
	defer dev.StartService(ctx, "Spooler")

	start := time.Now()
	if err := windows.GenerateConsoleCtrlEvent(windows.CTRL_BREAK_EVENT, uint32(cmd.Process.Pid)); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	// Windows ends a program about 5 seconds after its window is closed, so the service must be back before that.
	for {
		if s, _ := dev.Service(ctx, "Spooler"); s.Running {
			break
		}
		if time.Since(start) > 4*time.Second {
			t.Errorf("the print service was not started within 4 seconds\n%s", out.String())
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Logf("print service was back after %s", time.Since(start).Round(100*time.Millisecond))
	select {
	case err := <-done:
		if err != nil {
			t.Errorf("exit: %v\n%s", err, out.String())
		}
		t.Logf("agent ended after %s", time.Since(start).Round(100*time.Millisecond))
	case <-time.After(20 * time.Second):
		_ = cmd.Process.Kill()
		t.Fatalf("the agent did not stop\n%s", out.String())
	}
	if _, err := os.Stat(left); err == nil {
		t.Error("the demo files were left behind")
	}
}
