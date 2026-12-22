// Package agent holds the engine: detect, decide, act, verify, record, and hand over to IT.
package agent

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/vishu27/My_Apps/ZeroWait/agent/internal/device"
)

// Step results.
const (
	Done       = "done"
	Skipped    = "skipped"
	Failed     = "failed"
	NeedsAdmin = "needs_admin"
)

type Step struct {
	Title  string `json:"title"`
	Result string `json:"result"`
	Detail string `json:"detail"`
}

// Outcome results: healthy (nothing was wrong), fixed, needs_user, needs_admin, failed.
type Outcome struct {
	ID      string         `json:"id"`
	At      time.Time      `json:"at"`
	Pack    string         `json:"pack"`
	Trigger string         `json:"trigger"` // auto or user
	Result  string         `json:"result"`
	Title   string         `json:"title"`
	Sub     string         `json:"sub"`
	Checks  []device.Check `json:"checks"`
	Steps   []Step         `json:"steps"`
	Seconds float64        `json:"seconds"`
	Batch   string         `json:"batch"` // quarantine batch that Undo can restore
	Undone  bool           `json:"undone"`
	Purged  bool           `json:"purged"`
	Ticket  string         `json:"ticket"`
}

type Action struct {
	Label string `json:"label"`
	Do    string `json:"do"` // fix, go, undo, purge, tell
	Arg   string `json:"arg"`
}

type Toast struct {
	Key     string    `json:"key"`
	Kind    string    `json:"kind"` // ok, ask
	Icon    string    `json:"icon"`
	Title   string    `json:"title"`
	Text    string    `json:"text"`
	Actions []Action  `json:"actions"`
	At      time.Time `json:"at"`
}

type sample struct {
	at time.Time
	device.Perf
}

type Engine struct {
	dev  device.Platform
	cfg  Config
	dir  string
	demo bool
	conn Connector
	log  *log.Logger

	mu       sync.Mutex
	st       state
	audit    *audit
	auditErr error
	perf     []sample
	seen     time.Time // last time the window asked for data
	disk     device.Disk
	wifi     device.Wifi
	reboot   device.Reboot
	password device.Password
	uptime   time.Duration
	posture  []device.Check
	health   []device.Check
	checked  time.Time
	checking bool
	toasts   []Toast
	runs     map[string][]time.Time // when each fix last ran by itself
	failedAt map[string]time.Time   // when each fix last failed by itself
	busy     map[string]bool
	apps     map[string]string // app id to installed, installing or failed
	load     *demoLoad
	outage   *Outage
	wake     chan struct{}
}

type Outage struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Text   string `json:"text"`
	Sample bool   `json:"sample"`
	Joined bool   `json:"joined"`
}

// New prepares the state folder and loads what the agent remembers.
func New(dev device.Platform, dir string, demo bool, lg *log.Logger) (*Engine, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	dirs := []string{dir}
	if exe, err := os.Executable(); err == nil {
		dirs = []string{filepath.Dir(exe), dir}
	}
	cfg, err := loadConfig(dev.Info(context.Background()).OS, dirs...)
	if err != nil {
		return nil, err
	}
	conn, err := newConnector(cfg)
	if err != nil {
		return nil, err
	}
	st, err := loadState(dir)
	if err != nil {
		bad := filepath.Join(dir, "state.json")
		lg.Printf("state.json is damaged (%v). Starting fresh and keeping the old file as state.json.bad", err)
		if err := os.Rename(bad, bad+".bad"); err != nil {
			return nil, err
		}
		st, _ = loadState(dir)
	}
	e := &Engine{dev: dev, cfg: cfg, dir: dir, demo: demo, conn: conn, log: lg, st: st,
		runs: map[string][]time.Time{}, failedAt: map[string]time.Time{}, busy: map[string]bool{}, apps: map[string]string{}, wake: make(chan struct{}, 1)}
	if e.audit, e.auditErr = openAudit(dir); e.auditErr != nil {
		lg.Printf("WARNING: %v", e.auditErr)
	}
	if demo {
		name, _ := dev.DemoService()
		if !slices.Contains(e.cfg.WatchServices, name) {
			e.cfg.WatchServices = append(slices.Clone(e.cfg.WatchServices), name)
		}
	}
	e.disk, _ = dev.Disk()
	return e, e.st.save(dir)
}

// save must be called with the lock held.
func (e *Engine) save() {
	if err := e.st.save(e.dir); err != nil {
		e.log.Printf("could not save state: %v", err)
	}
}

func (e *Engine) record(pack, step, risk, trigger, result, detail string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if err := e.audit.write(AuditRecord{Pack: pack, Step: step, Risk: risk, Trigger: trigger, Result: result, Detail: redact(detail)}); err != nil {
		e.log.Printf("could not write the audit log: %v", err)
	}
	e.log.Printf("%s: %s: %s %s", pack, step, result, detail)
}

// ---------- the resolution loop ----------

type finding struct {
	bad    bool
	checks []device.Check
	facts  map[string]string
	batch  string
}

type packStep struct {
	title string
	risk  string // low, medium or high, as in the spec
	run   func(ctx context.Context, f *finding) (detail string, skipped bool, err error)
}

type pack struct {
	id, name string
	priority string
	good     [2]string // title and text when nothing is wrong
	fixed    [2]string
	failed   [2]string
	detect   func(ctx context.Context, trigger string) finding
	steps    []packStep
	noTicket bool // a failed run is explained to the user, who decides whether to tell IT
}

const (
	maxAutoRunsPerHour = 3
	retryAfterFailure  = 15 * time.Minute
)

var (
	ErrBusy    = errors.New("this fix is already running")
	ErrUnknown = errors.New("unknown fix")
	ErrOff     = errors.New("IT has switched this fix off")
)

// Run executes one fix from start to finish. Only one copy of each fix runs at a time.
func (e *Engine) Run(ctx context.Context, id, trigger string) (Outcome, error) {
	p, ok := e.packs()[id]
	if !ok {
		return Outcome{}, ErrUnknown
	}
	if slices.Contains(e.cfg.Disabled, id) {
		return Outcome{}, ErrOff
	}
	e.mu.Lock()
	if e.busy[id] {
		e.mu.Unlock()
		return Outcome{}, ErrBusy
	}
	e.busy[id] = true
	e.mu.Unlock()
	defer func() { e.mu.Lock(); delete(e.busy, id); e.mu.Unlock() }()

	start := time.Now()
	f := p.detect(ctx, trigger)
	o := Outcome{ID: randomID(), At: start, Pack: id, Trigger: trigger, Checks: f.checks, Steps: []Step{}}
	if !f.bad {
		o.Result, o.Title, o.Sub = "healthy", p.good[0], p.good[1]
		if t := f.facts["title"]; t != "" {
			o.Title, o.Sub = t, ""
		} else if len(f.checks) > 0 && !slices.ContainsFunc(f.checks, func(c device.Check) bool { return c.Level != device.Unknown }) {
			// Never say that all is well when nothing could be read.
			o.Result, o.Title, o.Sub = "needs_user", "We could not check this", "Your computer did not give an answer. Ask IT if something is wrong."
		}
		return o, nil
	}
	if e.cfg.Observe {
		o.Result, o.Title, o.Sub = "needs_user", p.failed[0], "ZeroWait is set to look only, so nothing was changed."
		return o, nil
	}
	if trigger == "auto" && !e.allowed(id, start) {
		return o, nil
	}

	o.Result = "failed"
	for _, s := range p.steps {
		detail, skipped, err := s.run(ctx, &f)
		r := Step{Title: s.title, Result: Done, Detail: detail}
		switch {
		case errors.Is(err, device.ErrNeedsAdmin):
			r.Result, r.Detail, o.Result = NeedsAdmin, "Needs administrator rights", "needs_admin"
		case errors.Is(err, device.ErrUnsupported):
			r.Result, r.Detail = Skipped, "Not available on this computer"
		case err != nil:
			r.Result, r.Detail = Failed, err.Error()
		case skipped:
			r.Result = Skipped
		}
		o.Steps = append(o.Steps, r)
		e.record(id, s.title, s.risk, trigger, r.Result, r.Detail)
		if r.Result != Done {
			continue
		}
		// Verify with the same check that found the problem.
		batch := f.batch
		f2 := p.detect(ctx, trigger)
		f2.batch = batch
		f, o.Checks = f2, f2.checks
		if !f.bad {
			o.Result = "fixed"
			break
		}
	}
	o.Batch = f.batch
	o.Seconds = time.Since(start).Seconds()
	if o.Result == "fixed" {
		o.Title, o.Sub = p.fixed[0], p.fixed[1]
		if d := f.facts["fixed_title"]; d != "" {
			o.Title = d
		}
	} else {
		o.Title, o.Sub = p.failed[0], p.failed[1]
		if o.Result == "needs_admin" {
			o.Sub = "ZeroWait is running without administrator rights, so it could not finish this fix."
		}
		if p.noTicket && trigger == "user" && o.Result == "failed" {
			o.Result = "needs_user"
		}
	}
	e.finish(p, &o, f)
	return o, nil
}

func (e *Engine) allowed(id string, now time.Time) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	if t, ok := e.failedAt[id]; ok && now.Sub(t) < retryAfterFailure {
		return false // IT already has a ticket, so do not try the same thing every few seconds
	}
	recent := slices.DeleteFunc(e.runs[id], func(t time.Time) bool { return now.Sub(t) > time.Hour })
	limit := maxAutoRunsPerHour
	if e.demo {
		limit = 20 // a presenter repeats the same fault many times
	}
	if len(recent) >= limit {
		e.runs[id] = recent
		return false
	}
	e.runs[id] = append(recent, now)
	return true
}

// finish stores the outcome, tells the user, and opens or closes the matching ticket.
func (e *Engine) finish(p pack, o *Outcome, f finding) {
	if o.Result == "failed" || o.Result == "needs_admin" {
		t := e.Raise(Ticket{Kind: "incident", Issue: p.id, Priority: p.priority, Title: p.failed[0], Summary: o.Sub, Attempted: o.Steps, Diagnostics: factsOf(o.Checks, f.facts), Source: "agent_escalation"}, true)
		o.Ticket = t.ID
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if o.Trigger == "auto" && o.Result != "fixed" {
		e.failedAt[p.id] = o.At
	}
	if o.Result == "fixed" {
		delete(e.failedAt, p.id)
		for i := range e.st.Tickets {
			if t := &e.st.Tickets[i]; t.Issue == p.id && t.Source == "agent_escalation" && t.open() {
				t.Notes = append(t.Notes, Note{At: time.Now(), Text: "Auto-resolved by ZeroWait: " + o.Title, Done: true})
				if e.conn.Name() == "local" {
					t.Status = "resolved"
				}
			}
		}
	}
	e.st.Activity = append([]Outcome{*o}, e.st.Activity...)
	if len(e.st.Activity) > 200 {
		e.st.Activity = e.st.Activity[:200]
	}
	e.save()
	e.nudge()
	if o.Trigger != "auto" {
		return
	}
	t := Toast{Key: "fix-" + p.id, Kind: "ok", Icon: p.id, Title: o.Title, Text: o.Sub, Actions: []Action{{"Show details", "go", "activity"}}}
	if o.Batch != "" {
		t.Actions = []Action{{"Undo", "undo", o.ID}, {"Free the space now", "purge", o.ID}}
	}
	if o.Result != "fixed" {
		t.Kind, t.Text, t.Actions = "ask", o.Sub+" We saved a request for IT with the details.", []Action{{"See the request", "go", "tickets"}}
	}
	e.toastLocked(t)
}

func (e *Engine) toast(t Toast) { e.mu.Lock(); defer e.mu.Unlock(); e.toastLocked(t) }

func (e *Engine) toastLocked(t Toast) {
	t.At = time.Now()
	if t.Kind == "ask" {
		if until, ok := e.st.Dismissed[t.Key]; ok && t.At.Before(until) {
			return
		}
	}
	for _, old := range e.toasts {
		// The same open question is not asked twice.
		if old.Key == t.Key && old.Kind == "ask" && old.Title == t.Title && old.Text == t.Text {
			return
		}
	}
	e.toasts = slices.DeleteFunc(e.toasts, func(x Toast) bool { return x.Key == t.Key })
	e.toasts = append([]Toast{t}, e.toasts...)
	if len(e.toasts) > 8 {
		e.toasts = e.toasts[:8]
	}
}

func (e *Engine) clearToast(key string) {
	e.toasts = slices.DeleteFunc(e.toasts, func(x Toast) bool { return x.Key == key })
}

// Dismiss hides a message. A question comes back the next day if it still applies.
func (e *Engine) Dismiss(key string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.clearToast(key)
	e.st.Dismissed[key] = time.Now().Add(24 * time.Hour)
	e.save()
}

func factsOf(checks []device.Check, facts map[string]string) map[string]string {
	m := map[string]string{}
	for _, c := range checks {
		m[c.Name] = redact(c.Pill + ". " + c.Detail)
	}
	for k, v := range facts {
		if k != "fixed_title" && k != "title" {
			m[k] = redact(v)
		}
	}
	return m
}

func sortedKeys(m map[string]string) []string {
	k := make([]string, 0, len(m))
	for x := range m {
		k = append(k, x)
	}
	sort.Strings(k)
	return k
}

// ---------- undo ----------

func (e *Engine) outcome(id string) *Outcome {
	for i := range e.st.Activity {
		if e.st.Activity[i].ID == id {
			return &e.st.Activity[i]
		}
	}
	return nil
}

// Undo puts quarantined files back. Purge deletes them for good.
func (e *Engine) Undo(id string) (int, error) { return e.settle(id, true) }
func (e *Engine) Purge(id string) error       { _, err := e.settle(id, false); return err }

func (e *Engine) settle(id string, undo bool) (n int, err error) {
	e.mu.Lock()
	o := e.outcome(id)
	if o == nil || o.Batch == "" || o.Undone || o.Purged {
		e.mu.Unlock()
		return 0, errors.New("there is nothing left to change here")
	}
	b, pack := e.st.Batches[o.Batch], o.Pack
	if undo {
		n, err = b.restore()
	} else {
		n, err = len(b.Files), b.purge()
	}
	if err == nil {
		o.Undone, o.Purged = undo, !undo
		delete(e.st.Batches, b.ID)
		e.clearToast("fix-" + pack)
		e.save()
	}
	e.disk, _ = e.dev.Disk()
	e.mu.Unlock()
	step, detail := "Undo", fmt.Sprintf("%d of %d files put back", n, len(b.Files))
	if !undo {
		step, detail = "Empty quarantine", fmt.Sprintf("%d files deleted", n)
	}
	result := Done
	if err != nil {
		result, detail = Failed, err.Error()
	}
	e.record(pack, step, "low", "user", result, detail)
	return n, err
}

func (e *Engine) purgeExpired(now time.Time) {
	e.mu.Lock()
	var ids []string
	for i := range e.st.Activity {
		o := &e.st.Activity[i]
		if b, ok := e.st.Batches[o.Batch]; ok && !o.Undone && !o.Purged && now.Sub(b.At) > quarantineAge {
			ids = append(ids, o.ID)
		}
	}
	e.mu.Unlock()
	for _, id := range ids {
		_ = e.Purge(id)
	}
}

// ---------- tickets ----------

// Raise saves a ticket and sends it in the background. With dedupe on, a repeat of an
// open problem becomes a note on the first ticket.
func (e *Engine) Raise(t Ticket, dedupe bool) Ticket {
	info := e.dev.Info(context.Background())
	e.mu.Lock()
	defer e.mu.Unlock()
	now := time.Now()
	if dedupe {
		for i := range e.st.Tickets {
			if old := &e.st.Tickets[i]; old.Issue == t.Issue && old.Source == t.Source && old.open() {
				if n := len(old.Notes); n > 0 && now.Sub(old.Notes[n-1].At) < 24*time.Hour || n == 0 && now.Sub(old.CreatedAt) < time.Hour {
					return *old // one note a day is enough
				}
				old.Notes = append(old.Notes, Note{At: now, Text: "Happened again: " + t.Summary})
				e.save()
				e.nudge()
				return *old
			}
		}
	}
	t.ID = fmt.Sprintf("ZW-%04d", e.st.NextTicket)
	t.Key = fmt.Sprintf("%s:%s:%s:%d", e.st.DeviceID, t.Issue, now.Format("2006-01-02"), e.st.NextTicket)
	e.st.NextTicket++
	t.CreatedAt, t.Status = now, "queued"
	t.Requester = info.User
	t.Device = map[string]string{"id": e.st.DeviceID, "hostname": info.Hostname, "os": info.OSName, "model": info.Model, "serial": info.Serial}
	if t.Diagnostics == nil {
		t.Diagnostics = map[string]string{}
	}
	if len(e.perf) > 0 {
		p := e.perf[len(e.perf)-1]
		t.Diagnostics["CPU"] = fmt.Sprintf("%.0f%%", p.CPU)
		t.Diagnostics["Memory"] = gb(p.RAMUsed) + " of " + gb(p.RAMTotal)
	}
	t.Diagnostics["Free disk space"] = gb(e.disk.Free) + " of " + gb(e.disk.Total)
	if e.conn.Name() == "local" {
		t.Status, t.Ref, t.Number = "saved", t.ID, t.ID
	}
	e.st.Tickets = append([]Ticket{t}, e.st.Tickets...)
	e.save()
	e.nudge()
	return t
}

func (e *Engine) nudge() {
	select {
	case e.wake <- struct{}{}:
	default:
	}
}

// deliver sends queued tickets and notes. A ticket that cannot be sent is kept and tried again later.
func (e *Engine) deliver(ctx context.Context) {
	if e.conn.Name() == "local" {
		return
	}
	e.mu.Lock()
	list := slices.Clone(e.st.Tickets)
	for i := range list {
		list[i].Notes = slices.Clone(list[i].Notes)
	}
	e.mu.Unlock()
	now := time.Now()
	for _, t := range slices.Backward(list) {
		if now.Before(t.NextTry) {
			continue
		}
		var err error
		if t.Ref == "" {
			t.Ref, t.Number, t.Status, err = e.conn.Create(ctx, t)
			if err != nil {
				t.Status = "queued"
			}
		}
		sent := 0
		for i := range t.Notes {
			if err != nil || t.Ref == "" {
				break
			}
			if n := t.Notes[i]; !n.Sent {
				if err = e.conn.Update(ctx, t.Ref, n.Text, n.Done); err == nil {
					t.Notes[i].Sent, sent = true, i+1
					if n.Done {
						t.Status = "resolved"
					}
				}
			}
		}
		e.mu.Lock()
		for i := range e.st.Tickets {
			if x := &e.st.Tickets[i]; x.ID == t.ID {
				x.Ref, x.Number, x.Status = t.Ref, t.Number, t.Status
				for n := 0; n < sent; n++ {
					x.Notes[n].Sent = true
				}
				if err != nil {
					x.Tries++
					x.LastErr = err.Error()
					x.NextTry = now.Add(min(time.Hour, 15*time.Second<<min(x.Tries, 8)))
					e.log.Printf("ticket %s is waiting: %v", x.ID, err)
				} else {
					x.Tries, x.LastErr, x.NextTry = 0, "", time.Time{}
				}
			}
		}
		e.save()
		e.mu.Unlock()
	}
}

func (e *Engine) syncStatus(ctx context.Context) {
	e.mu.Lock()
	list := slices.Clone(e.st.Tickets)
	e.mu.Unlock()
	for _, t := range list {
		if t.Ref == "" || !t.open() || e.conn.Name() == "local" {
			continue
		}
		s, err := e.conn.Status(ctx, t.Ref)
		if err != nil || s == "" {
			continue
		}
		e.mu.Lock()
		for i := range e.st.Tickets {
			if e.st.Tickets[i].ID == t.ID {
				e.st.Tickets[i].Status = s
			}
		}
		e.save()
		e.mu.Unlock()
	}
}

// ---------- restart ----------

var ErrPast = errors.New("choose a time in the future")

func (e *Engine) PlanRestart(at *time.Time) error {
	if at != nil && (time.Until(*at) < 0 || time.Until(*at) > 8*24*time.Hour) {
		return ErrPast
	}
	e.mu.Lock()
	e.st.RestartAt = at
	e.clearToast("restart")
	e.clearToast("restart-soon")
	e.save()
	e.mu.Unlock()
	if at == nil {
		e.record("reboot", "Cancel the planned restart", "low", "user", Done, "")
	} else {
		e.record("reboot", "Plan a restart", "high", "user", Done, at.Format(time.RFC3339))
	}
	return nil
}

// checkRestart warns 5 minutes ahead. A plan that was missed, because the computer was off
// or the agent was closed, is dropped and never carried out late.
func (e *Engine) checkRestart(ctx context.Context, now time.Time) {
	e.mu.Lock()
	at := e.st.RestartAt
	e.mu.Unlock()
	if at == nil {
		return
	}
	left := at.Sub(now)
	switch {
	case left < -2*time.Minute:
		e.mu.Lock()
		e.st.RestartAt = nil
		e.save()
		e.mu.Unlock()
		e.record("reboot", "Restart", "high", "auto", Skipped, "the planned time had already passed")
	case left <= 0:
		e.mu.Lock()
		e.st.RestartAt = nil
		e.save()
		e.mu.Unlock()
		err := e.dev.Restart(ctx)
		if err != nil {
			e.record("reboot", "Restart", "high", "auto", Failed, err.Error())
			e.toast(Toast{Key: "restart-soon", Kind: "ask", Icon: "restart", Title: "We could not restart your computer", Text: "Please restart it yourself when you are ready."})
			return
		}
		e.record("reboot", "Restart", "high", "auto", Done, "as planned by the user")
	case left <= 5*time.Minute:
		e.toast(Toast{Key: "restart-soon", Kind: "ask", Icon: "restart", Title: "Restarting at " + at.Local().Format("3:04 PM"), Text: "Save your work now, or cancel the restart.", Actions: []Action{{"Cancel restart", "cancel-restart", ""}}})
	}
}

// ---------- background loop ----------

// Start runs the background checks until ctx ends.
func (e *Engine) Start(ctx context.Context) {
	if e.demo {
		if err := e.dev.DemoPrepare(ctx, e.dir); err != nil {
			e.log.Printf("demo service: %v", err)
		}
	}
	var wg sync.WaitGroup
	loop := func(every time.Duration, now bool, f func()) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if now {
				f()
			}
			t := time.NewTicker(every)
			defer t.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-t.C:
					f()
				}
			}
		}()
	}
	loop(2*time.Second, true, func() { e.sampleTick(ctx) })
	loop(5*time.Second, true, func() { e.fastTick(ctx) })
	loop(30*time.Second, true, func() { e.checkRestart(ctx, time.Now()) })
	loop(time.Minute, true, func() { e.minuteTick(ctx) })
	loop(10*time.Minute, true, func() { e.printTick(ctx) })
	loop(time.Hour, true, func() { e.purgeExpired(time.Now()); e.Recheck(ctx) })
	loop(5*time.Minute, false, func() { e.syncStatus(ctx) })
	wg.Add(1)
	go func() {
		defer wg.Done()
		t := time.NewTicker(15 * time.Second)
		defer t.Stop()
		for {
			e.deliver(ctx)
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			case <-e.wake:
			}
		}
	}()
	go e.findApps(ctx)
	<-ctx.Done()
	if e.demo {
		e.cleanUpDemo() // first, because Windows allows only a few seconds when its window is closed
	}
	wg.Wait()
}

func (e *Engine) watching() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return time.Since(e.seen) < 15*time.Second
}

// sampleTick reads CPU and memory every 2 seconds while the window is open, and once a minute otherwise.
func (e *Engine) sampleTick(ctx context.Context) {
	e.mu.Lock()
	var last time.Time
	if n := len(e.perf); n > 0 {
		last = e.perf[n-1].at
	}
	loadOn := e.load != nil
	e.mu.Unlock()
	if !e.watching() && !loadOn && time.Since(last) < time.Minute {
		return
	}
	p, err := e.dev.Sample(ctx)
	if err != nil {
		e.log.Printf("reading CPU and memory: %v", err)
		return
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.load != nil {
		for i := range p.Procs {
			if p.Procs[i].PID == e.load.pid() {
				p.Procs[i].Name = "ZeroWait demo load"
			}
		}
	}
	e.perf = append(e.perf, sample{time.Now(), p})
	if len(e.perf) > 300 {
		e.perf = slices.Clone(e.perf[len(e.perf)-300:])
	}
}

// fastTick covers the problems that must be fixed within seconds.
func (e *Engine) fastTick(ctx context.Context) {
	e.mu.Lock()
	auto := e.st.Settings.AutoFix
	e.mu.Unlock()
	if !auto {
		return
	}
	for _, id := range []string{"service", "runaway", "demo-disk"} {
		if id == "demo-disk" && !e.demo {
			continue
		}
		_, _ = e.Run(ctx, id, "auto")
	}
}

func (e *Engine) minuteTick(ctx context.Context) {
	d, err := e.dev.Disk()
	r := e.dev.Reboot(ctx)
	up, _ := e.dev.Uptime(ctx)
	w := e.dev.Wifi(ctx)
	e.mu.Lock()
	if err == nil {
		e.disk = d
	}
	e.reboot, e.uptime, e.wifi = r, up, w
	auto := e.st.Settings.AutoFix
	planned := e.st.RestartAt != nil
	e.mu.Unlock()
	if r.Pending && !planned {
		e.toast(Toast{Key: "restart", Kind: "ask", Icon: "restart", Title: "A restart will finish an update", Text: "It was asked for by " + r.Reason + ". Pick a time that suits you.", Actions: []Action{{"Choose a time", "go", "restart"}}})
	}
	if auto && low(d) {
		_, _ = e.Run(ctx, "disk", "auto")
	}
	if len(e.sustained(10*time.Minute)) > 0 {
		e.toast(Toast{Key: "slow", Kind: "ask", Icon: "runaway", Title: "Your computer is working hard", Text: "It has been very busy for 10 minutes. We can show you which app is the cause.", Actions: []Action{{"Show me", "fix", "slow"}}})
	}
}

func (e *Engine) printTick(ctx context.Context) {
	st, err := e.dev.Print(ctx)
	if err == nil && len(staleJobs(st)) > 0 {
		e.toast(Toast{Key: "printer", Kind: "ask", Icon: "printer", Title: "A print job looks stuck", Text: "It has waited more than 15 minutes. We can cancel it and restart printing.", Actions: []Action{{"Fix printer", "fix", "printer"}}})
	}
}

// Recheck reads the slow security and health checks again.
func (e *Engine) Recheck(ctx context.Context) {
	e.mu.Lock()
	if e.checking {
		e.mu.Unlock()
		return
	}
	e.checking = true
	e.mu.Unlock()
	posture, health := e.dev.Posture(ctx), e.dev.Health(ctx)
	pw, cr := e.dev.Password(ctx), e.dev.Crashes(ctx)
	e.mu.Lock()
	e.posture, e.health, e.password = posture, health, pw
	e.checked, e.checking = time.Now(), false
	auto := e.st.Settings.AutoFix
	e.mu.Unlock()
	if ctx.Err() != nil {
		return
	}
	for _, c := range posture {
		if c.ID == "antivirus" && (c.Level == device.Bad || c.Level == device.Warn) && auto {
			_, _ = e.Run(ctx, "antivirus", "auto")
		}
	}
	for _, c := range health {
		if c.Level == device.Bad || c.Level == device.Warn {
			e.toast(Toast{Key: "health-" + c.ID, Kind: "ask", Icon: c.ID, Title: c.Name + ": " + strings.ToLower(c.Pill), Text: c.Detail, Actions: []Action{{"Tell IT", "tell", c.Name + ": " + c.Detail}}})
		}
	}
	if pw.Known && !pw.Never && time.Until(pw.Expires) < 7*24*time.Hour {
		e.toast(Toast{Key: "password", Kind: "ask", Icon: "password", Title: "Your password expires soon", Text: "Change it now and avoid being locked out.", Actions: []Action{{"Change now", "go", "pwd"}}})
	}
	if cr.System > 0 {
		e.toast(Toast{Key: "crash", Kind: "ask", Icon: "crash", Title: "Your computer crashed this week", Text: fmt.Sprintf("We found %d crash report(s). IT can find the cause from the details.", cr.System), Actions: []Action{{"Tell IT", "tell", fmt.Sprintf("The computer crashed %d time(s) in the last 7 days. Newest report: %s", cr.System, cr.SystemNote)}}})
	}
	for app, n := range cr.Apps {
		if n >= 3 {
			e.toast(Toast{Key: "app-" + app, Kind: "ask", Icon: "crash", Title: app + " keeps crashing", Text: fmt.Sprintf("It crashed %d times in the last day.", n), Actions: []Action{{"Tell IT", "tell", fmt.Sprintf("%s crashed %d times in the last 24 hours", app, n)}}})
		}
	}
}
