//go:build linux

package device

// Linux is not a supported device. This file exists so that the agent can be
// developed and tested on Linux build machines. It reads real CPU, memory and
// disk values and keeps one pretend service in memory.

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

type lin struct {
	mu        sync.Mutex
	idle, all uint64
	stopped   bool
}

func New() Platform { return &lin{} }

func prepare(*exec.Cmd) {}

func (l *lin) Info(context.Context) Info {
	i := Info{OS: "linux", OSName: "Linux (development only)", Model: "Build machine", Serial: "DEV-0001", Elevated: os.Geteuid() == 0}
	i.Hostname, _ = os.Hostname()
	if u, err := user.Current(); err == nil {
		i.User, i.FullName = u.Username, u.Name
	}
	return i
}

func (l *lin) Uptime(context.Context) (time.Duration, error) {
	b, err := os.ReadFile("/proc/uptime")
	var s float64
	fmt.Sscan(string(b), &s)
	return time.Duration(s * float64(time.Second)), err
}

func (l *lin) Sample(context.Context) (Perf, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	var p Perf
	b, err := os.ReadFile("/proc/stat")
	if err != nil {
		return p, err
	}
	var all, idle uint64
	line, _, _ := strings.Cut(string(b), "\n")
	for n, f := range strings.Fields(line)[1:] {
		var v uint64
		fmt.Sscan(f, &v)
		all += v
		if n == 3 {
			idle = v
		}
	}
	if d := all - l.all; l.all > 0 && d > 0 {
		p.CPU = 100 * (1 - float64(idle-l.idle)/float64(d))
	}
	l.all, l.idle = all, idle
	var avail uint64
	b, _ = os.ReadFile("/proc/meminfo")
	for _, x := range strings.Split(string(b), "\n") {
		var kb uint64
		if _, err := fmt.Sscanf(x, "MemTotal: %d kB", &kb); err == nil {
			p.RAMTotal = kb << 10
		}
		if _, err := fmt.Sscanf(x, "MemAvailable: %d kB", &kb); err == nil {
			avail = kb << 10
		}
	}
	p.RAMUsed = p.RAMTotal - avail
	return p, nil
}

func (l *lin) Disk() (Disk, error) {
	var s syscall.Statfs_t
	err := syscall.Statfs(os.TempDir(), &s)
	return Disk{Total: s.Blocks * uint64(s.Bsize), Free: s.Bavail * uint64(s.Bsize)}, err
}

func (l *lin) Wifi(context.Context) Wifi                  { return Wifi{State: "wired"} }
func (l *lin) SystemProxy(context.Context) (string, bool) { return os.Getenv("HTTPS_PROXY"), false }

func (l *lin) Service(_ context.Context, name string) (Service, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if name != "demo" {
		return Service{Name: name, Label: name}, nil
	}
	return Service{Name: name, Label: "Demo service", Found: true, Auto: true, Running: !l.stopped}, nil
}
func (l *lin) StartService(context.Context, string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.stopped = false
	return nil
}
func (l *lin) RestartService(ctx context.Context, n string) error { return l.StartService(ctx, n) }
func (l *lin) PrintService() string                               { return "cups" }
func (l *lin) Print(context.Context) (PrintState, error) {
	return PrintState{ServiceRunning: true}, nil
}
func (l *lin) CancelJob(context.Context, PrintJob) error   { return ErrUnsupported }
func (l *lin) ResumePrinter(context.Context, string) error { return ErrUnsupported }

func (l *lin) Posture(context.Context) []Check {
	return []Check{{"security", "Security checks", "Only available on Windows and macOS", Unknown, "Unknown"}}
}
func (l *lin) Health(context.Context) []Check {
	return []Check{{"battery", "Battery health", "Only available on Windows and macOS", Unknown, "Unknown"}}
}
func (l *lin) Meeting(context.Context) []Check {
	return []Check{{"av", "Sound and camera", "Only available on Windows and macOS", Unknown, "Unknown"}}
}
func (l *lin) Crashes(context.Context) Crashes           { return Crashes{} }
func (l *lin) Reboot(context.Context) Reboot             { return Reboot{} }
func (l *lin) Password(context.Context) Password         { return Password{} }
func (l *lin) UpdateAntivirus(context.Context) error     { return ErrUnsupported }
func (l *lin) FlushDNS(context.Context) error            { return nil }
func (l *lin) RenewNetwork(context.Context) error        { return ErrNeedsAdmin }
func (l *lin) OneDrive(context.Context) (bool, bool)     { return false, false }
func (l *lin) StartOneDrive(context.Context) error       { return ErrUnsupported }
func (l *lin) TempDirs() []string                        { return []string{os.TempDir()} }
func (l *lin) Restart(context.Context) error             { return ErrUnsupported }
func (l *lin) OpenURL(string) error                      { return ErrUnsupported }
func (l *lin) OpenApp(string) error                      { return ErrUnsupported }
func (l *lin) PackageID(string, string) string           { return "" }
func (l *lin) Installed(context.Context, string) bool    { return false }
func (l *lin) Install(context.Context, string) error     { return ErrUnsupported }
func (l *lin) DemoService() (string, string)             { return "demo", "Demo service" }
func (l *lin) DemoPrepare(context.Context, string) error { return nil }
func (l *lin) DemoCleanup(context.Context)               {}
func (l *lin) DemoStopService(context.Context) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.stopped = true
	return nil
}

func (l *lin) StateDir() (string, error) {
	d, err := os.UserConfigDir()
	return filepath.Join(d, "ZeroWait"), err
}
