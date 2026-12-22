// Package device reads real state from the computer and makes the few changes
// the agent is allowed to make. Each operating system has its own file; the
// parsers live in parse.go so they can be tested on any machine.
package device

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strings"
	"time"
)

// ErrNeedsAdmin means the change is possible, but not with the rights the agent has now.
var ErrNeedsAdmin = errors.New("this fix needs administrator rights")

// ErrUnsupported means the action does not exist on this operating system.
var ErrUnsupported = errors.New("not available on this operating system")

// Levels used by Check.
const (
	OK      = "ok"
	Warn    = "warn"
	Bad     = "bad"
	Unknown = "unknown"
)

// Check is one line the user can read: what was looked at and what was found.
type Check struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Detail string `json:"detail"`
	Level  string `json:"level"`
	Pill   string `json:"pill"`
}

type Info struct {
	Hostname string `json:"hostname"`
	User     string `json:"user"`
	FullName string `json:"full_name"`
	OS       string `json:"os"`      // windows, macos, linux
	OSName   string `json:"os_name"` // for example "Windows 11 Pro 24H2"
	Model    string `json:"model"`
	Serial   string `json:"-"` // only ever placed in a ticket
	Elevated bool   `json:"elevated"`
}

type Proc struct {
	PID  int     `json:"pid"`
	Name string  `json:"name"`
	CPU  float64 `json:"cpu"` // share of the whole machine, 0 to 100
}

type Perf struct {
	CPU      float64 `json:"cpu"`
	RAMUsed  uint64  `json:"ram_used"`
	RAMTotal uint64  `json:"ram_total"`
	Procs    []Proc  `json:"procs"` // busiest first
}

type Disk struct {
	Total uint64 `json:"total"`
	Free  uint64 `json:"free"`
}

type Wifi struct {
	State       string `json:"state"` // wifi, wired, offline, unknown
	SSID        string `json:"ssid"`
	NameBlocked bool   `json:"name_blocked"` // the OS hides the name until location access is granted
	Signal      int    `json:"signal"`       // 0 to 4 bars
	Band        string `json:"band"`
	VPN         bool   `json:"vpn"`
}

type Service struct {
	Name    string `json:"name"`
	Label   string `json:"label"`
	Found   bool   `json:"found"`
	Auto    bool   `json:"auto"` // set to start by itself
	Running bool   `json:"running"`
}

type PrintJob struct {
	ID      string
	Printer string
	Mine    bool
	Age     time.Duration
}

type PrintState struct {
	ServiceRunning bool
	Jobs           []PrintJob
	Paused         []string
}

type Password struct {
	Known   bool      `json:"known"`
	Never   bool      `json:"never"`
	Expires time.Time `json:"expires"`
	Source  string    `json:"source"`
}

type Reboot struct {
	Pending bool   `json:"pending"`
	Reason  string `json:"reason"`
}

type Crashes struct {
	System     int            // blue screens or kernel panics in the last 7 days
	SystemNote string         // newest stop code or report name
	Apps       map[string]int // app faults in the last 24 hours
	Unreadable bool
}

// Platform is everything the rest of the agent may ask of the computer.
type Platform interface {
	Info(ctx context.Context) Info
	Uptime(ctx context.Context) (time.Duration, error)
	Sample(ctx context.Context) (Perf, error)
	Disk() (Disk, error)
	Wifi(ctx context.Context) Wifi
	SystemProxy(ctx context.Context) (proxy string, pac bool)

	Service(ctx context.Context, name string) (Service, error)
	StartService(ctx context.Context, name string) error
	RestartService(ctx context.Context, name string) error
	PrintService() string

	Print(ctx context.Context) (PrintState, error)
	CancelJob(ctx context.Context, j PrintJob) error
	ResumePrinter(ctx context.Context, name string) error

	Posture(ctx context.Context) []Check
	Health(ctx context.Context) []Check
	Meeting(ctx context.Context) []Check
	Crashes(ctx context.Context) Crashes
	Reboot(ctx context.Context) Reboot
	Password(ctx context.Context) Password
	UpdateAntivirus(ctx context.Context) error

	FlushDNS(ctx context.Context) error
	RenewNetwork(ctx context.Context) error
	OneDrive(ctx context.Context) (installed, running bool)
	StartOneDrive(ctx context.Context) error

	TempDirs() []string
	StateDir() (string, error)
	Restart(ctx context.Context) error
	OpenURL(url string) error
	OpenApp(url string, width int) error // opens the ZeroWait window

	// PackageID picks the package this platform installs, or "" when it cannot install the app.
	PackageID(winget, brew string) string
	Installed(ctx context.Context, id string) bool
	Install(ctx context.Context, id string) error

	// Demo helpers create real, harmless faults.
	DemoService() (name, label string)
	DemoPrepare(ctx context.Context, stateDir string) error
	DemoStopService(ctx context.Context) error
	DemoCleanup(ctx context.Context)
}

// run executes a fixed program and returns its standard output.
func run(ctx context.Context, timeout time.Duration, name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.WaitDelay = 2 * time.Second
	prepare(cmd)
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	err := cmd.Run()
	if ctx.Err() == context.DeadlineExceeded {
		return out.String(), fmt.Errorf("%s took longer than %s", name, timeout)
	}
	if err != nil {
		msg := strings.TrimSpace(errb.String())
		if msg == "" {
			msg = strings.TrimSpace(out.String())
		}
		if len(msg) > 300 {
			msg = msg[:300]
		}
		return out.String(), fmt.Errorf("%s: %w: %s", name, err, msg)
	}
	return out.String(), nil
}
