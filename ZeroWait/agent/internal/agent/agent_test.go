package agent

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/vishu27/My_Apps/ZeroWait/agent/internal/device"
)

// fake is a computer whose faults the tests control.
type fake struct {
	device.Platform
	running  bool
	startErr error
	starts   int
	disk     device.Disk
	jobs     []device.PrintJob
	canceled []string
	restarts int
	temp     string
	av       string
	opened   string
}

func (f *fake) OpenURL(u string) error { f.opened = u; return nil }

func (f *fake) Info(context.Context) device.Info {
	return device.Info{Hostname: "PC1", User: "alex", OS: "test", OSName: "Test OS", Serial: "SER1"}
}
func (f *fake) Service(_ context.Context, n string) (device.Service, error) {
	return device.Service{Name: n, Label: "Print Spooler", Found: true, Auto: true, Running: f.running}, nil
}
func (f *fake) StartService(context.Context, string) error {
	f.starts++
	if f.startErr == nil {
		f.running = true
	}
	return f.startErr
}
func (f *fake) RestartService(c context.Context, n string) error { return f.StartService(c, n) }
func (f *fake) PrintService() string                             { return "Spooler" }
func (f *fake) Print(context.Context) (device.PrintState, error) {
	return device.PrintState{ServiceRunning: true, Jobs: f.jobs}, nil
}
func (f *fake) CancelJob(_ context.Context, j device.PrintJob) error {
	f.canceled = append(f.canceled, j.ID)
	f.jobs = f.jobs[1:]
	return nil
}
func (f *fake) Disk() (device.Disk, error)    { return f.disk, nil }
func (f *fake) TempDirs() []string            { return []string{f.temp} }
func (f *fake) Restart(context.Context) error { f.restarts++; return nil }
func (f *fake) Posture(context.Context) []device.Check {
	return []device.Check{{ID: "antivirus", Name: "Antivirus", Level: f.av}}
}
func (f *fake) UpdateAntivirus(context.Context) error { f.av = device.OK; return nil }
func (f *fake) PackageID(string, string) string       { return "" }

func setup(t *testing.T, config string) (*Engine, *fake) {
	t.Helper()
	dir := t.TempDir()
	if config != "" {
		if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(config), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	f := &fake{running: true, disk: device.Disk{Total: 500 << 30, Free: 200 << 30}, temp: filepath.Join(t.TempDir(), "Temp"), av: device.OK}
	if err := os.Mkdir(f.temp, 0o700); err != nil {
		t.Fatal(err)
	}
	e, err := New(f, dir, false, log.New(io.Discard, "", 0))
	if err != nil {
		t.Fatal(err)
	}
	e.cfg.WatchServices = []string{"Spooler"}
	return e, f
}

func run(t *testing.T, e *Engine, id, trigger string) Outcome {
	t.Helper()
	o, err := e.Run(context.Background(), id, trigger)
	if err != nil {
		t.Fatal(err)
	}
	return o
}

func TestServiceIsStartedAndLogged(t *testing.T) {
	e, f := setup(t, "")
	if o := run(t, e, "service", "auto"); o.Result != "healthy" || f.starts != 0 || len(e.st.Activity) != 0 {
		t.Fatalf("a healthy computer must be left alone: %+v", o)
	}
	f.running = false
	o := run(t, e, "service", "auto")
	if o.Result != "fixed" || o.Title != "Print Spooler is running again" || !f.running {
		t.Fatalf("%+v", o)
	}
	if v := e.View(); v.FixedWeek != 1 {
		t.Errorf("fixed this week: %d", v.FixedWeek)
	}
	if _, n, err := VerifyAudit(e.audit.path); err != nil || n != 1 {
		t.Errorf("audit: %d %v", n, err)
	}
}

func TestFailedFixBecomesOneTicketAndResolves(t *testing.T) {
	e, f := setup(t, "")
	f.running, f.startErr = false, device.ErrNeedsAdmin
	o := run(t, e, "service", "auto")
	if o.Result != "needs_admin" || o.Ticket == "" {
		t.Fatalf("%+v", o)
	}
	for i := 0; i < 5; i++ {
		run(t, e, "service", "auto")
	}
	if len(e.st.Tickets) != 1 || f.starts != 1 {
		t.Fatalf("tickets %d, starts %d: a failure must not repeat every few seconds", len(e.st.Tickets), f.starts)
	}
	tk := e.st.Tickets[0]
	if tk.Device["serial"] != "SER1" || len(tk.Attempted) != 1 || tk.Status != "saved" {
		t.Errorf("%+v", tk)
	}
	f.startErr = nil
	if o := run(t, e, "service", "user"); o.Result != "fixed" || e.st.Tickets[0].Status != "resolved" {
		t.Errorf("%+v %s", o, e.st.Tickets[0].Status)
	}
}

func TestAutomaticFixesAreLimited(t *testing.T) {
	e, f := setup(t, "")
	for i := 0; i < 10; i++ {
		f.running = false
		run(t, e, "service", "auto")
	}
	if f.starts != maxAutoRunsPerHour {
		t.Errorf("started %d times in an hour", f.starts)
	}
}

func TestObserveAndDisabled(t *testing.T) {
	e, f := setup(t, `{"observe":true,"disabled_fixes":["printer"]}`)
	f.running = false
	if o := run(t, e, "service", "user"); o.Result != "needs_user" || f.starts != 0 {
		t.Errorf("observe mode changed something: %+v", o)
	}
	if _, err := e.Run(context.Background(), "printer", "user"); !errors.Is(err, ErrOff) {
		t.Errorf("%v", err)
	}
	if _, err := e.Run(context.Background(), "../x", "user"); !errors.Is(err, ErrUnknown) {
		t.Errorf("%v", err)
	}
}

func TestOnlyOwnStuckJobsAreCancelled(t *testing.T) {
	e, f := setup(t, "")
	f.jobs = []device.PrintJob{{ID: "1", Mine: true, Age: time.Hour}, {ID: "2", Mine: false, Age: time.Hour}, {ID: "3", Mine: true, Age: time.Minute}}
	if o := run(t, e, "printer", "user"); o.Result != "fixed" || strings.Join(f.canceled, "") != "1" {
		t.Errorf("%+v cancelled %v", o, f.canceled)
	}
}

func put(t *testing.T, dir, name string, age time.Duration) string {
	t.Helper()
	p := filepath.Join(dir, filepath.FromSlash(name))
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(name), 0o600); err != nil {
		t.Fatal(err)
	}
	when := time.Now().Add(-age)
	if err := os.Chtimes(p, when, when); err != nil {
		t.Fatal(err)
	}
	return p
}

func exists(p string) bool { _, err := os.Lstat(p); return err == nil }

func TestDiskCleanupUndoAndPurge(t *testing.T) {
	e, f := setup(t, "")
	const month = 30 * 24 * time.Hour
	old1, old2 := put(t, f.temp, demoDir+"/a/old.tmp", month), put(t, f.temp, demoDir+"/old2.tmp", month)
	fresh := put(t, f.temp, demoDir+"/fresh.tmp", time.Hour)
	unpacked := put(t, f.temp, "unpacked-today-with-old-date.txt", month) // placed today, so it must stay
	outside := put(t, t.TempDir(), "keep.txt", month)
	link := filepath.Join(f.temp, demoDir, "link")
	linked := os.Symlink(filepath.Dir(outside), link) == nil // Windows may refuse to make links

	o := run(t, e, "disk", "user")
	if o.Result != "fixed" || o.Batch == "" {
		t.Fatalf("%+v", o)
	}
	if exists(old1) || exists(old2) || !exists(fresh) || !exists(unpacked) || !exists(outside) || linked && !exists(link) {
		t.Fatal("the wrong files were moved")
	}
	if n, err := e.Undo(o.ID); err != nil || n != 2 || !exists(old1) || !exists(old2) {
		t.Fatalf("undo: %d %v", n, err)
	}
	if b, _ := os.ReadFile(old1); string(b) != demoDir+"/a/old.tmp" {
		t.Errorf("content changed: %s", b)
	}
	if _, err := e.Undo(o.ID); err == nil {
		t.Error("undo worked twice")
	}

	o = run(t, e, "disk", "user")
	if err := e.Purge(o.ID); err != nil || exists(old1) || exists(filepath.Join(f.temp, quarantineDir, o.Batch)) {
		t.Errorf("purge: %v", err)
	}
	if o := run(t, e, "disk", "user"); o.Result != "healthy" {
		t.Errorf("%+v", o)
	}
}

func TestOnlyTempFoldersAreOpened(t *testing.T) {
	home := filepath.Join(t.TempDir(), "Documents")
	_ = os.Mkdir(home, 0o700)
	if _, _, err := openTemp(home); err == nil {
		t.Error("Documents was accepted as a temp folder")
	}
}

func TestQuarantineExpires(t *testing.T) {
	e, f := setup(t, "")
	put(t, f.temp, demoDir+"/x.tmp", 30*24*time.Hour)
	o := run(t, e, "disk", "user")
	e.purgeExpired(time.Now().Add(71 * time.Hour))
	if e.outcome(o.ID).Purged {
		t.Fatal("purged too early")
	}
	e.purgeExpired(time.Now().Add(73 * time.Hour))
	if !e.outcome(o.ID).Purged {
		t.Fatal("not purged after 72 hours")
	}
}

func TestLowDisk(t *testing.T) {
	const g = 1 << 30
	for _, c := range []struct {
		total, free uint64
		want        bool
	}{{500 * g, 60 * g, false}, {500 * g, 40 * g, true}, {100 * g, 14 * g, true}, {40 * g, 12 * g, false}, {0, 0, false}} {
		if got := low(device.Disk{Total: c.total, Free: c.free}); got != c.want {
			t.Errorf("%d of %d: %v", c.free/g, c.total/g, got)
		}
	}
}

func TestMissedRestartNeverRunsLate(t *testing.T) {
	e, f := setup(t, "")
	at := time.Now().Add(time.Hour)
	if err := e.PlanRestart(&at); err != nil {
		t.Fatal(err)
	}
	e.checkRestart(context.Background(), at.Add(-10*time.Minute))
	e.checkRestart(context.Background(), at.Add(time.Hour))
	if f.restarts != 0 || e.st.RestartAt != nil {
		t.Fatalf("restarts %d, plan %v", f.restarts, e.st.RestartAt)
	}
	_ = e.PlanRestart(&at)
	e.checkRestart(context.Background(), at.Add(-4*time.Minute))
	if len(e.toasts) == 0 || e.toasts[0].Key != "restart-soon" {
		t.Error("no warning before the restart")
	}
	e.checkRestart(context.Background(), at.Add(time.Second))
	e.checkRestart(context.Background(), at.Add(time.Second))
	if f.restarts != 1 {
		t.Errorf("restarted %d times", f.restarts)
	}
	past := time.Now().Add(-time.Minute)
	if e.PlanRestart(&past) == nil {
		t.Error("a time in the past was accepted")
	}
}

func TestAuditDetectsChanges(t *testing.T) {
	e, _ := setup(t, "")
	for _, s := range []string{"one", "two", "three"} {
		e.record("p", s, "low", "user", Done, `C:\Users\alex\file mail a@b.example`)
	}
	b, _ := os.ReadFile(e.audit.path)
	if strings.Contains(string(b), "alex") || strings.Contains(string(b), "a@b") {
		t.Errorf("personal details in the log: %s", b)
	}
	if _, n, err := VerifyAudit(e.audit.path); n != 3 || err != nil {
		t.Fatal(n, err)
	}
	if err := os.WriteFile(e.audit.path, []byte(strings.Replace(string(b), "two", "TWO", 1)), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := VerifyAudit(e.audit.path); err == nil {
		t.Error("an edited log passed")
	}
}

func TestServiceNow(t *testing.T) {
	made, patched, down := 0, "", true
	var key string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if down {
			w.WriteHeader(503)
			return
		}
		if r.Header.Get("Authorization") != "Bearer tok" {
			w.WriteHeader(401)
			return
		}
		b, _ := io.ReadAll(r.Body)
		row := map[string]string{"sys_id": "abc", "number": "INC1", "state": "2"}
		switch r.Method {
		case http.MethodGet:
			if strings.HasSuffix(r.URL.Path, "/abc") {
				_ = json.NewEncoder(w).Encode(map[string]any{"result": row})
				return
			}
			list := []any{}
			if made > 0 && r.URL.Query().Get("correlation_id") == key {
				list = append(list, row)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"result": list})
		case http.MethodPost:
			var in map[string]string
			_ = json.Unmarshal(b, &in)
			key = in["correlation_id"]
			made++
			_ = json.NewEncoder(w).Encode(map[string]any{"result": row})
		case http.MethodPatch:
			patched = string(b)
			_, _ = w.Write([]byte(`{"result":{}}`))
		}
	}))
	defer srv.Close()
	t.Setenv("ZEROWAIT_SERVICENOW_TOKEN", "tok")
	e, f := setup(t, `{"connector":{"type":"servicenow","url":"`+srv.URL+`"}}`)
	ctx := context.Background()
	f.running, f.startErr = false, device.ErrNeedsAdmin
	run(t, e, "service", "auto")
	e.deliver(ctx)
	if tk := e.st.Tickets[0]; tk.Status != "queued" || tk.Tries != 1 || tk.LastErr == "" {
		t.Fatalf("a ticket must wait while the tool is down: %+v", tk)
	}
	down = false
	e.st.Tickets[0].NextTry = time.Time{}
	e.deliver(ctx)
	if tk := e.st.Tickets[0]; tk.Number != "INC1" || tk.Status != "new" || made != 1 {
		t.Fatalf("%+v made %d", tk, made)
	}
	// The agent lost the answer and sends again: ServiceNow must not get a second ticket.
	if _, n, _, err := e.conn.Create(ctx, e.st.Tickets[0]); err != nil || n != "INC1" || made != 1 {
		t.Errorf("%s %v made %d", n, err, made)
	}
	e.syncStatus(ctx)
	if s := e.st.Tickets[0].Status; s != "in_progress" {
		t.Errorf("status %s", s)
	}
	f.startErr = nil
	run(t, e, "service", "user")
	e.deliver(ctx)
	if !strings.Contains(patched, `"state":"6"`) || e.st.Tickets[0].Status != "resolved" {
		t.Errorf("not resolved: %s %s", patched, e.st.Tickets[0].Status)
	}
}

func TestWebhookIsSigned(t *testing.T) {
	var sig, key string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sig, key = r.Header.Get("X-ZeroWait-Signature"), r.Header.Get("X-Idempotency-Key")
		_, _ = w.Write([]byte(`{"id":"77","number":"T-77"}`))
	}))
	defer srv.Close()
	t.Setenv("ZEROWAIT_WEBHOOK_SECRET", "s")
	e, _ := setup(t, `{"connector":{"type":"webhook","url":"`+srv.URL+`"}}`)
	e.Raise(Ticket{Kind: "request", Issue: "x", Title: "t", Summary: "s", Source: "user"}, false)
	e.deliver(context.Background())
	if tk := e.st.Tickets[0]; tk.Number != "T-77" || !strings.HasPrefix(sig, "sha256=") || key != tk.Key {
		t.Errorf("%+v %q %q", tk, sig, key)
	}
}

func TestConnectorNeedsHTTPS(t *testing.T) {
	var c Config
	c.Connector.Type, c.Connector.URL = "webhook", "http://itsm.example"
	if _, err := newConnector(c); err == nil {
		t.Error("plain http was accepted")
	}
}

func TestDamagedStateIsKept(t *testing.T) {
	e, f := setup(t, "")
	_ = os.WriteFile(filepath.Join(e.dir, "state.json"), []byte("{"), 0o600)
	if _, err := New(f, e.dir, false, log.New(io.Discard, "", 0)); err != nil {
		t.Fatal(err)
	}
	if !exists(filepath.Join(e.dir, "state.json.bad")) {
		t.Error("the damaged file was lost")
	}
}

func TestAntivirusAndSoftware(t *testing.T) {
	e, f := setup(t, "")
	f.av = device.Warn
	if o := run(t, e, "antivirus", "auto"); o.Result != "fixed" {
		t.Errorf("%+v", o)
	}
	id, err := e.Install(context.Background(), "visio")
	if err != nil || id == "" {
		t.Errorf("a licensed app must become a request: %q %v", id, err)
	}
	if _, err := e.Install(context.Background(), "malware"); err == nil {
		t.Error("an app outside the catalog was accepted")
	}
}

func TestPasswordPageIsASetting(t *testing.T) {
	e, f := setup(t, `{"password_url":"https://selfservice.example.com/authorization.do"}`)
	if err := e.Open("password"); err != nil || f.opened != "https://selfservice.example.com/authorization.do" {
		t.Errorf("opened %q %v", f.opened, err)
	}
	if v := e.View(); v.Sites["password"] != "selfservice.example.com" || v.Sites["mfa"] != "aka.ms" {
		t.Errorf("%v", v.Sites)
	}
	if err := e.Open("https://evil.example"); err == nil {
		t.Error("an address from the window was opened")
	}
	company, computer := t.TempDir(), t.TempDir()
	_ = os.WriteFile(filepath.Join(company, "config.json"), []byte(`{"password_url":"https://a.example","mfa_url":"https://m.example"}`), 0o600)
	_ = os.WriteFile(filepath.Join(computer, "config.json"), []byte(`{"password_url":"https://b.example"}`), 0o600)
	if c, err := loadConfig("test", company, computer); err != nil || c.PasswordURL != "https://b.example" || c.MFAURL != "https://m.example" {
		t.Errorf("%+v %v", c, err)
	}
	_ = os.WriteFile(filepath.Join(computer, "config.json"), []byte(`{"password_url":"http://b.example"}`), 0o600)
	if _, err := loadConfig("test", company, computer); err == nil {
		t.Error("a page without https was accepted")
	}
}
