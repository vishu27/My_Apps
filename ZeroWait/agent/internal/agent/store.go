package agent

import (
	"bufio"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"time"
)

// Config is read once. A config.json next to the program holds the company's settings, and one in
// the state folder can change them for this computer. Every field is optional.
type Config struct {
	Connector struct {
		Type string `json:"type"` // local, webhook or servicenow
		URL  string `json:"url"`
	} `json:"connector"`
	PasswordURL   string   `json:"password_url"`
	MFAURL        string   `json:"mfa_url"`
	WatchServices []string `json:"watch_services"`
	CheckSites    []string `json:"check_sites"`
	Observe       bool     `json:"observe"` // look, but never change anything
	Disabled      []string `json:"disabled_fixes"`
}

func loadConfig(goos string, dirs ...string) (Config, error) {
	var c Config
	for _, dir := range dirs {
		p := filepath.Join(dir, "config.json")
		b, err := os.ReadFile(p)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err == nil {
			err = json.Unmarshal(b, &c)
		}
		if err != nil {
			return c, fmt.Errorf("%s: %w", p, err)
		}
	}
	for name, u := range map[string]string{"password_url": c.PasswordURL, "mfa_url": c.MFAURL} {
		if p, err := url.Parse(u); u != "" && (err != nil || p.Scheme != "https" || p.Host == "") {
			return c, fmt.Errorf("config.json: %s must be a full https:// address", name)
		}
	}
	if c.PasswordURL == "" {
		c.PasswordURL = "https://aka.ms/sspr"
	}
	if c.MFAURL == "" {
		c.MFAURL = "https://aka.ms/mfasetup"
	}
	if len(c.CheckSites) == 0 {
		c.CheckSites = []string{"https://www.microsoft.com", "https://login.microsoftonline.com"}
	}
	if c.WatchServices == nil && goos == "windows" {
		c.WatchServices = []string{"Spooler", "Audiosrv", "WSearch", "Dnscache"}
	}
	return c, nil
}

// Settings are the user's choices on the Settings screen.
type Settings struct {
	AutoFix    bool `json:"auto_fix"`
	QuietHours bool `json:"quiet_hours"`
	Weekly     bool `json:"weekly"`
}

type state struct {
	DeviceID   string               `json:"device_id"`
	Settings   Settings             `json:"settings"`
	Activity   []Outcome            `json:"activity"`
	Tickets    []Ticket             `json:"tickets"`
	NextTicket int                  `json:"next_ticket"`
	Batches    map[string]Batch     `json:"batches"`
	RestartAt  *time.Time           `json:"restart_at,omitempty"`
	Dismissed  map[string]time.Time `json:"dismissed"`
}

func loadState(dir string) (state, error) {
	s := state{Settings: Settings{AutoFix: true, QuietHours: true, Weekly: true}, NextTicket: 1}
	b, err := os.ReadFile(filepath.Join(dir, "state.json"))
	if err == nil {
		err = json.Unmarshal(b, &s)
	} else if errors.Is(err, fs.ErrNotExist) {
		err = nil
	}
	if s.DeviceID == "" {
		s.DeviceID = "dev-" + randomID()
	}
	if s.Batches == nil {
		s.Batches = map[string]Batch{}
	}
	if s.Dismissed == nil {
		s.Dismissed = map[string]time.Time{}
	}
	return s, err
}

func (s *state) save(dir string) error {
	b, err := json.MarshalIndent(s, "", " ")
	if err != nil {
		return err
	}
	tmp := filepath.Join(dir, "state.json.tmp")
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, filepath.Join(dir, "state.json"))
}

func randomID() string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// ---------- audit log ----------

// AuditRecord is one line in audit.jsonl. Each line carries the hash of the line before it.
type AuditRecord struct {
	TS       time.Time `json:"ts"`
	EventID  string    `json:"event_id"`
	Pack     string    `json:"pack"`
	Step     string    `json:"step"`
	Risk     string    `json:"risk"`
	Trigger  string    `json:"trigger"`
	Result   string    `json:"result"`
	Detail   string    `json:"detail"`
	PrevHash string    `json:"prev_hash"`
}

type audit struct {
	path string
	prev string
}

func openAudit(dir string) (*audit, error) {
	a := &audit{path: filepath.Join(dir, "audit.jsonl")}
	last, _, err := VerifyAudit(a.path)
	a.prev = last
	return a, err
}

func (a *audit) write(r AuditRecord) error {
	r.TS, r.EventID, r.PrevHash = time.Now().UTC(), randomID(), a.prev
	b, err := json.Marshal(r)
	if err != nil {
		return err
	}
	f, err := os.OpenFile(a.path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := f.Write(append(b, '\n')); err != nil {
		return err
	}
	h := sha256.Sum256(b)
	a.prev = hex.EncodeToString(h[:])
	return nil
}

// VerifyAudit walks the chain and reports the first line that was edited, removed or added by hand.
func VerifyAudit(path string) (lastHash string, lines int, err error) {
	f, err := os.Open(path)
	if errors.Is(err, fs.ErrNotExist) {
		return "", 0, nil
	}
	if err != nil {
		return "", 0, err
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	sc.Buffer(nil, 1<<20)
	for sc.Scan() {
		lines++
		var r AuditRecord
		if e := json.Unmarshal(sc.Bytes(), &r); e != nil && err == nil {
			err = fmt.Errorf("audit log line %d is damaged", lines)
		} else if r.PrevHash != lastHash && err == nil {
			err = fmt.Errorf("audit log was changed before line %d", lines)
		}
		h := sha256.Sum256(sc.Bytes())
		lastHash = hex.EncodeToString(h[:])
	}
	if err == nil {
		err = sc.Err()
	}
	return
}
