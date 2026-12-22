package agent

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"
)

// Ticket is the vendor-neutral ticket from the spec.
type Ticket struct {
	ID          string            `json:"zw_ticket_id"`
	Key         string            `json:"idempotency_key"`
	Kind        string            `json:"kind"` // incident or request
	Issue       string            `json:"catalog_issue"`
	Title       string            `json:"title"`
	Summary     string            `json:"summary"`
	Priority    string            `json:"priority"`
	Requester   string            `json:"requester"`
	Device      map[string]string `json:"device"`
	Attempted   []Step            `json:"attempted_remediations"`
	Diagnostics map[string]string `json:"diagnostics"`
	Source      string            `json:"source"`
	CreatedAt   time.Time         `json:"created_at"`

	Status  string    `json:"status"` // queued, saved, new, in_progress, waiting_user, resolved, closed, cancelled
	Ref     string    `json:"ref"`    // id in the ITSM tool
	Number  string    `json:"number"` // what a person would quote
	Notes   []Note    `json:"notes"`
	Tries   int       `json:"tries"`
	NextTry time.Time `json:"next_try"`
	LastErr string    `json:"last_error"`
}

type Note struct {
	At   time.Time `json:"at"`
	Text string    `json:"text"`
	Sent bool      `json:"sent"`
	Done bool      `json:"done"` // the note also resolves the ticket
}

func (t Ticket) open() bool {
	return t.Status != "resolved" && t.Status != "closed" && t.Status != "cancelled"
}

// Connector is the only thing an ITSM tool has to implement. The agent knows nothing about vendors.
type Connector interface {
	Name() string
	Create(ctx context.Context, t Ticket) (ref, number, status string, err error) // must honour t.Key
	Update(ctx context.Context, ref, note string, resolve bool) error
	Status(ctx context.Context, ref string) (string, error) // "" when the tool cannot say
}

func newConnector(c Config) (Connector, error) {
	typ := c.Connector.Type
	if typ == "" || typ == "local" {
		return localConnector{}, nil
	}
	u, err := url.Parse(c.Connector.URL)
	if err != nil || u.Host == "" {
		return nil, errors.New("config.json: connector.url is missing or wrong")
	}
	if h := u.Hostname(); u.Scheme != "https" && h != "localhost" && h != "127.0.0.1" {
		return nil, errors.New("config.json: connector.url must start with https://")
	}
	base := strings.TrimRight(c.Connector.URL, "/")
	// Secrets come from the environment, never from the config file.
	switch typ {
	case "webhook":
		return webhook{base, os.Getenv("ZEROWAIT_WEBHOOK_SECRET")}, nil
	case "servicenow":
		s := serviceNow{base: base, token: os.Getenv("ZEROWAIT_SERVICENOW_TOKEN"), user: os.Getenv("ZEROWAIT_SERVICENOW_USER"), pass: os.Getenv("ZEROWAIT_SERVICENOW_PASSWORD")}
		if s.token == "" && s.user == "" {
			return nil, errors.New("set ZEROWAIT_SERVICENOW_TOKEN, or ZEROWAIT_SERVICENOW_USER and ZEROWAIT_SERVICENOW_PASSWORD")
		}
		return s, nil
	}
	return nil, fmt.Errorf("config.json: unknown connector type %q", typ)
}

// localConnector keeps tickets on the device. It is the default until an ITSM tool is connected.
type localConnector struct{}

func (localConnector) Name() string { return "local" }
func (localConnector) Create(_ context.Context, t Ticket) (string, string, string, error) {
	return t.ID, t.ID, "saved", nil
}
func (localConnector) Update(context.Context, string, string, bool) error { return nil }
func (localConnector) Status(context.Context, string) (string, error)     { return "", nil }

var client = &http.Client{Timeout: 20 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
	return http.ErrUseLastResponse // never carry credentials to another address
}}

func call(ctx context.Context, method, u string, head http.Header, in, out any) error {
	var body io.Reader
	if in != nil {
		b, ok := in.([]byte)
		if !ok {
			var err error
			if b, err = json.Marshal(in); err != nil {
				return err
			}
		}
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, u, body)
	if err != nil {
		return err
	}
	req.Header = head.Clone()
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return fmt.Errorf("the ticket tool answered %s", res.Status)
	}
	if out != nil && len(bytes.TrimSpace(b)) > 0 {
		return json.Unmarshal(b, out)
	}
	return nil
}

type webhook struct{ url, secret string }

func (webhook) Name() string { return "webhook" }

func (w webhook) send(ctx context.Context, key string, v, out any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	h := http.Header{"X-Idempotency-Key": {key}}
	if w.secret != "" {
		m := hmac.New(sha256.New, []byte(w.secret))
		m.Write(b)
		h.Set("X-ZeroWait-Signature", "sha256="+hex.EncodeToString(m.Sum(nil)))
	}
	return call(ctx, http.MethodPost, w.url, h, b, out)
}

func (w webhook) Create(ctx context.Context, t Ticket) (string, string, string, error) {
	var r struct{ ID, Number string }
	if err := w.send(ctx, t.Key, map[string]any{"event": "ticket.created", "ticket": t}, &r); err != nil {
		return "", "", "", err
	}
	if r.ID == "" {
		r.ID = t.ID
	}
	if r.Number == "" {
		r.Number = r.ID
	}
	return r.ID, r.Number, "new", nil
}

func (w webhook) Update(ctx context.Context, ref, note string, resolve bool) error {
	return w.send(ctx, ref+":"+randomID(), map[string]any{"event": "ticket.updated", "ref": ref, "note": note, "resolve": resolve}, nil)
}

func (webhook) Status(context.Context, string) (string, error) { return "", nil }

// serviceNow uses the Table API on the incident table.
type serviceNow struct{ base, token, user, pass string }

func (serviceNow) Name() string { return "servicenow" }

func (s serviceNow) head() http.Header {
	r := &http.Request{Header: http.Header{}}
	if s.token != "" {
		r.Header.Set("Authorization", "Bearer "+s.token)
	} else {
		r.SetBasicAuth(s.user, s.pass)
	}
	return r.Header
}

type snowRow struct {
	SysID  string `json:"sys_id"`
	Number string `json:"number"`
	State  string `json:"state"`
}

var snowStates = map[string]string{"1": "new", "2": "in_progress", "3": "waiting_user", "6": "resolved", "7": "closed", "8": "cancelled"}

func (s serviceNow) Create(ctx context.Context, t Ticket) (string, string, string, error) {
	fields := "sysparm_fields=sys_id,number,state"
	var found struct{ Result []snowRow }
	if err := call(ctx, http.MethodGet, s.base+"/api/now/table/incident?sysparm_limit=1&"+fields+"&correlation_id="+url.QueryEscape(t.Key), s.head(), nil, &found); err != nil {
		return "", "", "", err
	}
	if len(found.Result) > 0 {
		r := found.Result[0]
		return r.SysID, r.Number, snowStates[r.State], nil
	}
	urgency := map[string]string{"P1": "1", "P2": "1", "P3": "2"}[t.Priority]
	if urgency == "" {
		urgency = "3"
	}
	var made struct{ Result snowRow }
	err := call(ctx, http.MethodPost, s.base+"/api/now/table/incident?"+fields, s.head(), map[string]string{
		"short_description": t.Title, "description": t.Text(), "correlation_id": t.Key, "correlation_display": "ZeroWait",
		"impact": "3", "urgency": urgency, "contact_type": "self-service",
	}, &made)
	if err == nil && made.Result.SysID == "" {
		err = errors.New("ServiceNow did not return a ticket")
	}
	return made.Result.SysID, made.Result.Number, "new", err
}

func (s serviceNow) Update(ctx context.Context, ref, note string, resolve bool) error {
	b := map[string]string{"work_notes": note}
	if resolve {
		b["state"], b["close_code"], b["close_notes"] = "6", "Solved (Permanently)", note
	}
	return call(ctx, http.MethodPatch, s.base+"/api/now/table/incident/"+url.PathEscape(ref), s.head(), b, nil)
}

func (s serviceNow) Status(ctx context.Context, ref string) (string, error) {
	var r struct{ Result snowRow }
	err := call(ctx, http.MethodGet, s.base+"/api/now/table/incident/"+url.PathEscape(ref)+"?sysparm_fields=state", s.head(), nil, &r)
	return snowStates[r.Result.State], err
}

// Text is the ticket as a technician would read it in a plain description field.
func (t Ticket) Text() string {
	var b strings.Builder
	b.WriteString(t.Summary + "\n\nDevice\n")
	for _, k := range []string{"hostname", "os", "model", "serial"} {
		if t.Device[k] != "" {
			fmt.Fprintf(&b, "- %s: %s\n", k, t.Device[k])
		}
	}
	if len(t.Attempted) > 0 {
		b.WriteString("\nWhat ZeroWait already tried\n")
		for _, s := range t.Attempted {
			fmt.Fprintf(&b, "- %s: %s %s\n", s.Title, s.Result, s.Detail)
		}
	}
	if len(t.Diagnostics) > 0 {
		b.WriteString("\nDiagnostics\n")
		for _, k := range sortedKeys(t.Diagnostics) {
			fmt.Fprintf(&b, "- %s: %s\n", k, t.Diagnostics[k])
		}
	}
	return b.String()
}

var (
	emailText = regexp.MustCompile(`[\w.+-]+@[\w-]+\.[\w.-]+`)
	homePath  = regexp.MustCompile(`(?i)([\\/](?:users|home)[\\/])[^\\/\s"']+`)
)

// redact removes personal details from diagnostics before they leave the agent.
func redact(s string) string {
	return emailText.ReplaceAllString(homePath.ReplaceAllString(s, "${1}<user>"), "<email>")
}
