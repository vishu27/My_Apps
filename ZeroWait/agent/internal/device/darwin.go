//go:build darwin

package device

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const demoLabel = "tech.zerowait.demo"

type mac struct {
	mu        sync.Mutex
	info      *Info
	ram       uint64
	demoPlist string
}

func New() Platform { return &mac{} }

func prepare(cmd *exec.Cmd) { cmd.Env = append(os.Environ(), "LC_ALL=C", "LANG=C") }

func firstLine(s string) string {
	s, _, _ = strings.Cut(strings.TrimSpace(s), "\n")
	return s
}

func (m *mac) Info(ctx context.Context) Info {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.info != nil {
		return *m.info
	}
	i := Info{OS: "macos", OSName: "macOS", Elevated: os.Geteuid() == 0}
	i.Hostname, _ = os.Hostname()
	if u, err := user.Current(); err == nil {
		i.User, i.FullName = u.Username, u.Name
	}
	if v, err := run(ctx, 10*time.Second, "/usr/bin/sw_vers", "-productVersion"); err == nil {
		i.OSName = "macOS " + strings.TrimSpace(v)
	}
	if v, err := run(ctx, 30*time.Second, "/usr/sbin/system_profiler", "SPHardwareDataType", "-json"); err == nil {
		var d struct {
			Items []struct {
				Name   string `json:"machine_name"`
				Model  string `json:"machine_model"`
				Serial string `json:"serial_number"`
			} `json:"SPHardwareDataType"`
		}
		if json.Unmarshal([]byte(v), &d) == nil && len(d.Items) > 0 {
			i.Model, i.Serial = d.Items[0].Name, d.Items[0].Serial
			if i.Model == "" {
				i.Model = d.Items[0].Model
			}
		}
	}
	m.info = &i
	return i
}

func (m *mac) Uptime(ctx context.Context) (time.Duration, error) {
	out, err := run(ctx, 5*time.Second, "/usr/sbin/sysctl", "-n", "kern.boottime")
	if err != nil {
		return 0, err
	}
	x := bootSec.FindStringSubmatch(out)
	if x == nil {
		return 0, errors.New("no boot time")
	}
	sec, _ := strconv.ParseInt(x[1], 10, 64)
	return time.Since(time.Unix(sec, 0)), nil
}

func (m *mac) Sample(ctx context.Context) (Perf, error) {
	var p Perf
	out, err := run(ctx, 15*time.Second, "/usr/bin/top", "-l", "2", "-s", "1", "-n", "12", "-o", "cpu", "-stats", "pid,cpu,command")
	if err != nil {
		return p, err
	}
	if p.CPU, p.Procs, err = parseTop(out, runtime.NumCPU()); err != nil {
		return p, err
	}
	m.mu.Lock()
	if m.ram == 0 {
		if v, err := run(ctx, 5*time.Second, "/usr/sbin/sysctl", "-n", "hw.memsize"); err == nil {
			m.ram, _ = strconv.ParseUint(strings.TrimSpace(v), 10, 64)
		}
	}
	p.RAMTotal = m.ram
	m.mu.Unlock()
	if v, err := run(ctx, 5*time.Second, "/usr/bin/vm_stat"); err == nil {
		p.RAMUsed, _ = parseVMStat(v)
	}
	return p, nil
}

func (m *mac) Disk() (Disk, error) {
	path := "/System/Volumes/Data"
	var s syscall.Statfs_t
	if err := syscall.Statfs(path, &s); err != nil {
		if err := syscall.Statfs("/", &s); err != nil {
			return Disk{}, err
		}
	}
	return Disk{Total: s.Blocks * uint64(s.Bsize), Free: s.Bavail * uint64(s.Bsize)}, nil
}

func (m *mac) Wifi(ctx context.Context) Wifi {
	w := Wifi{State: "unknown"}
	if out, err := run(ctx, 40*time.Second, "/usr/sbin/system_profiler", "SPAirPortDataType", "-json"); err == nil {
		w = parseAirport(out)
	}
	if w.State != "wifi" {
		if _, err := run(ctx, 5*time.Second, "/sbin/route", "-n", "get", "default"); err == nil {
			w.State = "wired"
		} else {
			w.State = "offline"
		}
	}
	if out, err := run(ctx, 10*time.Second, "/usr/sbin/scutil", "--nc", "list"); err == nil {
		w.VPN = strings.Contains(out, "(Connected)")
	}
	return w
}

func (m *mac) SystemProxy(ctx context.Context) (string, bool) {
	out, err := run(ctx, 5*time.Second, "/usr/sbin/scutil", "--proxy")
	if err != nil {
		return "", false
	}
	return parseProxy(out)
}

func (m *mac) FlushDNS(ctx context.Context) error {
	_, err := run(ctx, 10*time.Second, "/usr/bin/dscacheutil", "-flushcache")
	return err
}

func (m *mac) RenewNetwork(ctx context.Context) error {
	if os.Geteuid() != 0 {
		return ErrNeedsAdmin
	}
	out, err := run(ctx, 5*time.Second, "/sbin/route", "-n", "get", "default")
	if err != nil {
		return errors.New("no active network connection to renew")
	}
	for _, l := range strings.Split(out, "\n") {
		if k, v, ok := strings.Cut(strings.TrimSpace(l), ": "); ok && k == "interface" {
			_, err = run(ctx, 20*time.Second, "/usr/sbin/ipconfig", "set", v, "DHCP")
			return err
		}
	}
	return errors.New("no active network connection to renew")
}

// ---------- services (launchd) ----------

// domains lists where a job can live: the user's session first, then the system.
func domains() []string {
	uid := strconv.Itoa(os.Getuid())
	return []string{"gui/" + uid, "user/" + uid, "system"}
}

func findJob(ctx context.Context, label string) (target, state string) {
	for _, d := range domains() {
		if out, err := run(ctx, 8*time.Second, "/bin/launchctl", "print", d+"/"+label); err == nil {
			for _, l := range strings.Split(out, "\n") {
				if v, ok := strings.CutPrefix(strings.TrimSpace(l), "state = "); ok {
					return d + "/" + label, v
				}
			}
			return d + "/" + label, ""
		}
	}
	return "", ""
}

func (m *mac) Service(ctx context.Context, name string) (Service, error) {
	target, state := findJob(ctx, name)
	label := name
	if name == demoLabel {
		label = "ZeroWait demo service"
	}
	return Service{Name: name, Label: label, Found: target != "", Auto: target != "", Running: state == "running"}, nil
}

func (m *mac) kick(ctx context.Context, name string, args ...string) error {
	target, _ := findJob(ctx, name)
	if target == "" {
		return fmt.Errorf("%s is not installed", name)
	}
	if strings.HasPrefix(target, "system/") && os.Geteuid() != 0 {
		return ErrNeedsAdmin
	}
	_, err := run(ctx, 20*time.Second, "/bin/launchctl", append(append([]string{"kickstart"}, args...), target)...)
	return err
}

func (m *mac) StartService(ctx context.Context, name string) error { return m.kick(ctx, name) }

func (m *mac) RestartService(ctx context.Context, name string) error { return m.kick(ctx, name, "-k") }

func (m *mac) PrintService() string { return "org.cups.cupsd" }

func (m *mac) Print(ctx context.Context) (PrintState, error) {
	var st PrintState
	// Asking CUPS anything starts it when needed, so "-r" also proves that it can run.
	out, _ := run(ctx, 10*time.Second, "/usr/bin/lpstat", "-r")
	st.ServiceRunning = strings.Contains(out, "is running")
	if out, err := run(ctx, 10*time.Second, "/usr/bin/lpstat", "-o"); err == nil {
		st.Jobs = parseLpstat(out, m.Info(ctx).User, time.Now())
	}
	if out, err := run(ctx, 10*time.Second, "/usr/bin/lpstat", "-p"); err == nil {
		st.Paused = parsePausedPrinters(out)
	}
	return st, nil
}

func (m *mac) CancelJob(ctx context.Context, j PrintJob) error {
	if !j.Mine || strings.HasPrefix(j.ID, "-") {
		return errors.New("only your own print jobs can be cancelled")
	}
	_, err := run(ctx, 10*time.Second, "/usr/bin/cancel", j.ID)
	return err
}

func (m *mac) ResumePrinter(ctx context.Context, name string) error {
	if strings.HasPrefix(name, "-") {
		return errors.New("bad printer name")
	}
	_, err := run(ctx, 10*time.Second, "/usr/sbin/cupsenable", name)
	return err
}

// ---------- security and health ----------

func (m *mac) Posture(ctx context.Context) []Check {
	found := map[string]bool{}
	if out, err := run(ctx, 10*time.Second, "/bin/ps", "-axo", "comm="); err == nil {
		for _, l := range strings.Split(out, "\n") {
			found[strings.ToLower(filepath.Base(strings.TrimSpace(l)))] = true
		}
	}
	av := Check{"antivirus", "Antivirus and anti-malware", "macOS did not report it", Unknown, "Unknown"}
	for _, p := range []string{"/private/var/protected/xprotect/XProtect.bundle", "/Library/Apple/System/Library/CoreServices/XProtect.bundle"} {
		if v, err := run(ctx, 8*time.Second, "/usr/bin/defaults", "read", p+"/Contents/Info.plist", "CFBundleShortVersionString"); err == nil {
			av.Detail, av.Level, av.Pill = "Apple XProtect is active, version "+firstLine(v), OK, "On"
			break
		}
	}
	for _, p := range macEDR {
		if found[p.service] {
			av.Detail, av.Level, av.Pill = p.name+" is running", OK, "On"
		}
	}
	out := []Check{av,
		productCheck("web", "Web protection", macWeb, found),
		productCheck("dlp", "Data protection", macDLP, found),
		productCheck("edr", "Threat detection", macEDR, found)}

	out = append(out,
		m.ask(ctx, Check{ID: "firewall", Name: "Firewall"}, "is enabled|State = 1|State = 2", "is disabled|State = 0", "The macOS firewall is on", "The macOS firewall is off", "/usr/libexec/ApplicationFirewall/socketfilterfw", "--getglobalstate"),
		m.ask(ctx, Check{ID: "encryption", Name: "Disk encryption"}, "FileVault is On", "FileVault is Off", "FileVault is on", "FileVault is off", "/usr/bin/fdesetup", "status"),
		m.updates(ctx),
		m.ask(ctx, Check{ID: "platform", Name: "System protection"}, "status: enabled", "status: disabled", "System Integrity Protection is on", "System Integrity Protection is off", "/usr/bin/csrutil", "status"),
		m.ask(ctx, Check{ID: "gatekeeper", Name: "App checks"}, "assessments enabled", "assessments disabled", "Gatekeeper checks every new app", "Gatekeeper is off", "/usr/sbin/spctl", "--status"))
	return out
}

// ask runs a read-only status command and matches its answer against known texts.
func (m *mac) ask(ctx context.Context, c Check, on, off, onText, offText, exe string, args ...string) Check {
	out, err := run(ctx, 10*time.Second, exe, args...)
	if err != nil {
		out += err.Error() // some of these tools report "off" through stderr and a non-zero exit
	}
	c.Detail, c.Level, c.Pill = "macOS did not report it", Unknown, "Unknown"
	for _, s := range strings.Split(off, "|") {
		if strings.Contains(out, s) {
			c.Detail, c.Level, c.Pill = offText, Bad, "Off"
			return c
		}
	}
	for _, s := range strings.Split(on, "|") {
		if strings.Contains(out, s) {
			c.Detail, c.Level, c.Pill = onText, OK, "On"
		}
	}
	return c
}

func (m *mac) updates(ctx context.Context) Check {
	c := Check{"updates", "macOS updates", "Apple's update service did not answer", Unknown, "Unknown"}
	out, err := run(ctx, 90*time.Second, "/usr/sbin/softwareupdate", "-l")
	if err != nil {
		return c
	}
	n, restart := parseSoftwareUpdate(out)
	if n == 0 {
		return Check{"updates", "macOS updates", "Nothing waiting", OK, "Current"}
	}
	c.Detail, c.Level, c.Pill = countText(n, "update", "updates")+" waiting to install", Warn, countText(n, "update", "updates")
	if restart {
		c.Detail += ". It will need a restart."
	}
	return c
}

func (m *mac) Health(ctx context.Context) []Check {
	disk := Check{"disk-health", "Disk health", "macOS did not report it", Unknown, "Unknown"}
	if out, err := run(ctx, 20*time.Second, "/usr/sbin/diskutil", "info", "disk0"); err == nil {
		switch {
		case strings.Contains(out, "SMART Status:") && strings.Contains(out, "Verified"):
			disk = Check{"disk-health", "Disk health", "No warning signs from the drive", OK, "Healthy"}
		case strings.Contains(out, "Failing"):
			disk = Check{"disk-health", "Disk health", "The drive reports a problem. Back up your files.", Bad, "Failing"}
		}
	}
	bat := Check{"battery", "Battery health", "This Mac has no battery", Unknown, "None"}
	if out, err := run(ctx, 30*time.Second, "/usr/sbin/system_profiler", "SPPowerDataType", "-json"); err == nil {
		if c, ok := parseMacBattery(out); ok {
			bat = c
		}
	}
	return []Check{disk, bat}
}

func (m *mac) Meeting(ctx context.Context) []Check {
	out, err := run(ctx, 40*time.Second, "/usr/sbin/system_profiler", "SPAudioDataType", "SPCameraDataType", "-json")
	var d struct {
		Audio []struct {
			Items []map[string]any `json:"_items"`
		} `json:"SPAudioDataType"`
		Camera []struct {
			Name string `json:"_name"`
		} `json:"SPCameraDataType"`
	}
	if err != nil || json.Unmarshal([]byte(out), &d) != nil {
		return []Check{{"av", "Sound and camera", "macOS did not report them", Unknown, "Unknown"}}
	}
	mic := Check{"mic", "Microphone", "None connected", Warn, "Not found"}
	spk := Check{"speaker", "Speakers", "None connected", Warn, "Not found"}
	cam := Check{"camera", "Camera", "None connected", Warn, "Not found"}
	for _, g := range d.Audio {
		for _, i := range g.Items {
			name := fmt.Sprint(i["_name"])
			if i["coreaudio_device_input"] != nil && mic.Level != OK {
				mic = Check{"mic", "Microphone", name, OK, "Ready"}
			}
			if i["coreaudio_device_output"] != nil && spk.Level != OK {
				spk = Check{"speaker", "Speakers", name, OK, "Ready"}
			}
		}
	}
	if len(d.Camera) > 0 {
		cam = Check{"camera", "Camera", d.Camera[0].Name, OK, "Ready"}
	}
	return []Check{mic, spk, cam}
}

func (m *mac) Crashes(ctx context.Context) Crashes {
	c := Crashes{Apps: map[string]int{}}
	home, _ := os.UserHomeDir()
	for _, dir := range []string{"/Library/Logs/DiagnosticReports", filepath.Join(home, "Library/Logs/DiagnosticReports")} {
		list, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, e := range list {
			fi, err := e.Info()
			if err != nil {
				continue
			}
			age := time.Since(fi.ModTime())
			if strings.HasSuffix(e.Name(), ".panic") && age < 7*24*time.Hour {
				c.System++
				c.SystemNote = e.Name()
			}
			if app := crashedApp(e.Name()); app != "" && strings.HasSuffix(e.Name(), ".ips") && age < 24*time.Hour && app != "JetsamEvent" {
				c.Apps[app]++
			}
		}
	}
	return c
}

// Reboot: macOS restarts by itself when it installs an update, so there is no separate pending state to read.
func (m *mac) Reboot(context.Context) Reboot { return Reboot{} }

// Password: macOS has no reliable local answer. The identity provider will supply it.
func (m *mac) Password(context.Context) Password { return Password{} }

func (m *mac) UpdateAntivirus(context.Context) error { return ErrUnsupported }

// ---------- apps ----------

const oneDriveApp = "/Applications/OneDrive.app"

func (m *mac) OneDrive(ctx context.Context) (bool, bool) {
	if _, err := os.Stat(oneDriveApp); err != nil {
		return false, false
	}
	_, err := run(ctx, 5*time.Second, "/usr/bin/pgrep", "-x", "OneDrive")
	return true, err == nil
}

func (m *mac) StartOneDrive(ctx context.Context) error {
	_, err := run(ctx, 10*time.Second, "/usr/bin/open", "-g", oneDriveApp)
	return err
}

func (m *mac) TempDirs() []string { return []string{os.TempDir()} }

func (m *mac) StateDir() (string, error) {
	d, err := os.UserConfigDir() // ~/Library/Application Support
	return filepath.Join(d, "ZeroWait"), err
}

// Restart asks apps to close and does not force them, so unsaved work can still stop it.
func (m *mac) Restart(ctx context.Context) error {
	_, err := run(ctx, 60*time.Second, "/usr/bin/osascript", "-e", `tell application "System Events" to restart`)
	return err
}

func (m *mac) OpenURL(url string) error { return exec.Command("/usr/bin/open", url).Run() }

func (m *mac) OpenApp(url string, width int) error {
	for _, app := range []string{"/Applications/Google Chrome.app", "/Applications/Microsoft Edge.app"} {
		if _, err := os.Stat(app); err == nil {
			return exec.Command("/usr/bin/open", "-na", app, "--args", "--app="+url, fmt.Sprintf("--window-size=%d,900", width)).Run()
		}
	}
	return m.OpenURL(url)
}

func brew() string {
	for _, p := range []string{"/opt/homebrew/bin/brew", "/usr/local/bin/brew"} {
		if _, err := os.Stat(p); err == nil {
			return p
		}
	}
	return ""
}

func (m *mac) PackageID(_, cask string) string {
	if brew() == "" {
		return ""
	}
	return cask
}

func (m *mac) Installed(ctx context.Context, id string) bool {
	_, err := run(ctx, 30*time.Second, brew(), "list", "--cask", id)
	return err == nil
}

func (m *mac) Install(ctx context.Context, id string) error {
	_, err := run(ctx, 10*time.Minute, brew(), "install", "--cask", id)
	return err
}

// ---------- demo ----------

func (m *mac) DemoService() (string, string) { return demoLabel, "ZeroWait demo service" }

// DemoPrepare loads a harmless launchd job for this login session only. It lives in the
// agent's own folder, so nothing is left to start at the next login.
func (m *mac) DemoPrepare(ctx context.Context, stateDir string) error {
	m.demoPlist = filepath.Join(stateDir, demoLabel+".plist")
	plist := `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>` + demoLabel + `</string>
<key>ProgramArguments</key><array><string>/bin/sleep</string><string>86400</string></array>
<key>RunAtLoad</key><true/>
</dict></plist>
`
	if err := os.WriteFile(m.demoPlist, []byte(plist), 0o644); err != nil {
		return err
	}
	m.bootout(ctx)
	var err error
	for _, d := range domains()[:2] {
		if _, err = run(ctx, 10*time.Second, "/bin/launchctl", "bootstrap", d, m.demoPlist); err == nil {
			return nil
		}
	}
	return err
}

func (m *mac) DemoStopService(ctx context.Context) error {
	target, _ := findJob(ctx, demoLabel)
	if target == "" {
		return errors.New("the demo service is not loaded")
	}
	_, err := run(ctx, 10*time.Second, "/bin/launchctl", "kill", "SIGTERM", target)
	return err
}

func (m *mac) bootout(ctx context.Context) {
	if target, _ := findJob(ctx, demoLabel); target != "" {
		_, _ = run(ctx, 10*time.Second, "/bin/launchctl", "bootout", target)
	}
}

func (m *mac) DemoCleanup(ctx context.Context) {
	m.bootout(ctx)
	if m.demoPlist != "" {
		os.Remove(m.demoPlist)
	}
}
