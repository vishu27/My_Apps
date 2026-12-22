package agent

import (
	"context"
	"errors"
	"math"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/vishu27/My_Apps/ZeroWait/agent/internal/device"
)

// App is one entry in the approved catalog.
type App struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Tags   string `json:"tags"`
	Letter string `json:"letter"`
	Tint   string `json:"tint"`
	Ink    string `json:"ink"`
	winget string
	brew   string
	State  string `json:"state"` // install, request, installing, installed, failed
}

var catalog = []App{
	{ID: "pdf", Name: "PDF reader", Tags: "pdf acrobat reader document sumatra skim", Letter: "P", Tint: "#FDE8E8", Ink: "#B91C1C", winget: "SumatraPDF.SumatraPDF", brew: "skim"},
	{ID: "zoom", Name: "Zoom", Tags: "video meeting call", Letter: "Z", Tint: "#E6F0FF", Ink: "#1D4ED8", winget: "Zoom.Zoom"}, // the Mac package needs an admin password
	{ID: "visio", Name: "Visio", Tags: "diagram drawing flowchart", Letter: "V", Tint: "#E8EEFF", Ink: "#3730A3"},
	{ID: "figma", Name: "Figma", Tags: "design prototype ui", Letter: "F", Tint: "#F3EAFE", Ink: "#7E22CE", winget: "Figma.Figma", brew: "figma"},
}

func (e *Engine) packageID(a App) string {
	if a.winget == "" && a.brew == "" {
		return ""
	}
	return e.dev.PackageID(a.winget, a.brew)
}

func (e *Engine) findApps(ctx context.Context) {
	for _, a := range catalog {
		s := "request"
		if id := e.packageID(a); id != "" {
			s = "install"
			if e.dev.Installed(ctx, id) {
				s = "installed"
			}
		}
		e.mu.Lock()
		if e.apps[a.ID] == "" {
			e.apps[a.ID] = s
		}
		e.mu.Unlock()
	}
}

// Install starts installing an approved app, or raises a request when it cannot be installed from here.
func (e *Engine) Install(ctx context.Context, id string) (string, error) {
	i := slices.IndexFunc(catalog, func(a App) bool { return a.ID == id })
	if i < 0 {
		return "", errors.New("this app is not in the approved catalog")
	}
	a := catalog[i]
	pkg := e.packageID(a)
	if pkg == "" || e.cfg.Observe {
		t := e.Raise(Ticket{Kind: "request", Issue: "software-" + a.ID, Priority: "P4", Title: "Software request: " + a.Name, Summary: "The user asked for " + a.Name + ".", Source: "user"}, true)
		return t.ID, nil
	}
	e.mu.Lock()
	if e.apps[id] == "installing" {
		e.mu.Unlock()
		return "", ErrBusy
	}
	e.apps[id] = "installing"
	e.mu.Unlock()
	go func() {
		start := time.Now()
		err := e.dev.Install(ctx, pkg)
		o := Outcome{ID: randomID(), At: start, Pack: "software", Trigger: "user", Result: "fixed", Title: "Installed " + a.Name, Seconds: time.Since(start).Seconds(), Steps: []Step{{"Install " + pkg, Done, ""}}}
		state := "installed"
		if err != nil {
			state = "failed"
			o.Result, o.Title, o.Steps[0].Result, o.Steps[0].Detail = "failed", a.Name+" did not install", Failed, err.Error()
			t := e.Raise(Ticket{Kind: "request", Issue: "software-" + a.ID, Priority: "P4", Title: a.Name + " did not install", Summary: "The approved package " + pkg + " failed to install.", Attempted: o.Steps, Source: "agent_escalation"}, true)
			o.Ticket = t.ID
		}
		e.record("software", "Install "+pkg, "medium", "user", o.Steps[0].Result, o.Steps[0].Detail)
		e.mu.Lock()
		e.apps[id] = state
		e.st.Activity = append([]Outcome{o}, e.st.Activity...)
		e.save()
		e.mu.Unlock()
	}()
	return "", nil
}

// Open sends the user to one of two known pages. The page itself verifies who they are.
func (e *Engine) Open(what string) error {
	u := map[string]string{"password": e.cfg.PasswordURL, "mfa": e.cfg.MFAURL}[what]
	if u == "" || !strings.HasPrefix(u, "https://") {
		return ErrUnknown
	}
	e.record("identity", "Open the "+what+" page", "low", "user", Done, "")
	return e.dev.OpenURL(u)
}

func (e *Engine) SetSettings(s Settings) {
	e.mu.Lock()
	e.st.Settings = s
	e.save()
	e.mu.Unlock()
	state := "off"
	if s.AutoFix {
		state = "on"
	}
	e.record("settings", "Change settings", "low", "user", Done, "automatic fixes "+state)
}

type PerfView struct {
	CPU      []int   `json:"cpu"`
	RAM      []int   `json:"ram"`
	RAMUsed  float64 `json:"ram_used"`
	RAMTotal float64 `json:"ram_total"`
	Top      string  `json:"top"`
}

type View struct {
	Info      device.Info       `json:"info"`
	Demo      bool              `json:"demo"`
	Observe   bool              `json:"observe"`
	Connector string            `json:"connector"`
	Perf      PerfView          `json:"perf"`
	Disk      device.Disk       `json:"disk"`
	DiskLow   bool              `json:"disk_low"`
	Wifi      device.Wifi       `json:"wifi"`
	Password  device.Password   `json:"password"`
	Sites     map[string]string `json:"sites"` // host of each sign-in page
	Reboot    device.Reboot     `json:"reboot"`
	Uptime    int               `json:"uptime_days"`
	RestartAt *time.Time        `json:"restart_at"`
	Posture   []device.Check    `json:"posture"`
	Health    []device.Check    `json:"health"`
	Checked   *time.Time        `json:"checked"`
	Checking  bool              `json:"checking"`
	Activity  []Outcome         `json:"activity"`
	FixedWeek int               `json:"fixed_week"`
	Tickets   []Ticket          `json:"tickets"`
	Toasts    []Toast           `json:"toasts"`
	Settings  Settings          `json:"settings"`
	Apps      []App             `json:"apps"`
	Outage    *Outage           `json:"outage"`
	AuditOK   bool              `json:"audit_ok"`
	DemoName  string            `json:"demo_service"`
	Busy      []string          `json:"busy"`
}

// list copies a slice and is never null in JSON.
func list[T any](in []T) []T { return append([]T{}, in...) }

func host(s string) string {
	u, err := url.Parse(s)
	if err != nil {
		return ""
	}
	return u.Hostname()
}

func quiet(now time.Time) bool { return now.Hour() >= 19 || now.Hour() < 8 }

// View is everything the window shows. It holds real values only; a value the agent could not read is left empty.
func (e *Engine) View() View {
	info := e.dev.Info(context.Background())
	e.mu.Lock()
	defer e.mu.Unlock()
	e.seen = time.Now()
	v := View{Info: info, Demo: e.demo, Observe: e.cfg.Observe, Connector: e.conn.Name(), Disk: e.disk, DiskLow: low(e.disk), Wifi: e.wifi, Password: e.password, Sites: map[string]string{"password": host(e.cfg.PasswordURL), "mfa": host(e.cfg.MFAURL)},
		Reboot: e.reboot, Uptime: int(e.uptime.Hours() / 24), RestartAt: e.st.RestartAt, Posture: list(e.posture), Health: list(e.health),
		Checking: e.checking, Activity: list(e.st.Activity[:min(len(e.st.Activity), 50)]), Tickets: list(e.st.Tickets), Settings: e.st.Settings,
		AuditOK: e.auditErr == nil, Toasts: []Toast{}, Busy: []string{}, Perf: PerfView{CPU: []int{}, RAM: []int{}}}
	if !e.checked.IsZero() {
		t := e.checked
		v.Checked = &t
	}
	if e.outage != nil {
		o := *e.outage
		v.Outage = &o
	}
	if e.demo {
		_, v.DemoName = e.dev.DemoService()
	}
	for i := range v.Tickets {
		v.Tickets[i].Device = nil // the serial number stays in the ticket and off the screen
		v.Tickets[i].Notes = list(v.Tickets[i].Notes)
	}
	for _, o := range e.st.Activity {
		if o.Result == "fixed" && time.Since(o.At) < 7*24*time.Hour && !o.Undone {
			v.FixedWeek++
		}
	}
	for id := range e.busy {
		v.Busy = append(v.Busy, id)
	}
	// Quiet hours hold messages back. A demo always shows them.
	if e.demo || !e.st.Settings.QuietHours || !quiet(time.Now()) {
		v.Toasts = append(v.Toasts, e.toasts...)
	}
	for _, a := range catalog {
		a.State = e.apps[a.ID]
		v.Apps = append(v.Apps, a)
	}
	from := max(0, len(e.perf)-30)
	for _, s := range e.perf[from:] {
		v.Perf.CPU = append(v.Perf.CPU, int(math.Round(s.CPU)))
		if s.RAMTotal > 0 {
			v.Perf.RAM = append(v.Perf.RAM, int(math.Round(100*float64(s.RAMUsed)/float64(s.RAMTotal))))
		}
	}
	if n := len(e.perf); n > 0 {
		s := e.perf[n-1]
		v.Perf.RAMUsed, v.Perf.RAMTotal = float64(s.RAMUsed)/(1<<30), float64(s.RAMTotal)/(1<<30)
		if len(s.Procs) > 0 {
			v.Perf.Top = s.Procs[0].Name
		}
	}
	return v
}
