// Package web serves the ZeroWait window to the person at this computer, and to nobody else.
package web

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"strings"
	"time"

	"github.com/vishu27/My_Apps/ZeroWait/agent/internal/agent"
)

//go:embed ui/index.html ui/app.js ui/style.css ui/font.woff2 ui/font-LICENSE.txt
var files embed.FS

// Server guards the local API. A request must come to a loopback name, carry the session
// cookie, and, when it changes something, carry a header that another website cannot add.
type Server struct {
	Token string
	eng   *agent.Engine
	ctx   context.Context
	mux   *http.ServeMux
}

func New(ctx context.Context, eng *agent.Engine) *Server {
	b := make([]byte, 24)
	_, _ = rand.Read(b)
	s := &Server{Token: hex.EncodeToString(b), eng: eng, ctx: ctx, mux: http.NewServeMux()}
	ui, _ := fs.Sub(files, "ui")
	s.mux.Handle("GET /", http.FileServerFS(ui))
	s.mux.HandleFunc("GET /api/state", func(w http.ResponseWriter, r *http.Request) { reply(w, eng.View(), nil) })
	post(s, "fix", func(in struct{ ID string }) (any, error) { return eng.Run(ctx, in.ID, "user") })
	post(s, "undo", func(in struct{ ID string }) (any, error) {
		n, err := eng.Undo(in.ID)
		return map[string]int{"restored": n}, err
	})
	post(s, "purge", func(in struct{ ID string }) (any, error) { return nil, eng.Purge(in.ID) })
	post(s, "dismiss", func(in struct{ Key string }) (any, error) { eng.Dismiss(in.Key); return nil, nil })
	post(s, "restart", func(in struct{ At *time.Time }) (any, error) { return nil, eng.PlanRestart(in.At) })
	post(s, "install", func(in struct{ ID string }) (any, error) {
		t, err := eng.Install(ctx, in.ID)
		return map[string]string{"ticket": t}, err
	})
	post(s, "open", func(in struct{ What string }) (any, error) { return nil, eng.Open(in.What) })
	post(s, "settings", func(in agent.Settings) (any, error) { eng.SetSettings(in); return nil, nil })
	post(s, "recheck", func(struct{}) (any, error) { go eng.Recheck(ctx); return nil, nil })
	post(s, "demo", func(in struct{ Kind string }) (any, error) {
		m, err := eng.DemoFault(ctx, in.Kind)
		return map[string]string{"message": m}, err
	})
	post(s, "outage-join", func(struct{}) (any, error) { eng.JoinOutage(); return nil, nil })
	post(s, "ticket", func(in struct{ Kind, Issue, Title, Summary string }) (any, error) {
		in.Summary = strings.TrimSpace(in.Summary)
		if len(in.Summary) < 5 || len(in.Summary) > 2000 || len(in.Title) > 200 || len(in.Issue) > 60 {
			return nil, errors.New("please describe the problem in a few words")
		}
		if in.Kind != "request" {
			in.Kind = "incident"
		}
		if in.Title == "" {
			in.Title = in.Summary
			if r := []rune(in.Title); len(r) > 70 {
				in.Title = string(r[:67]) + "…"
			}
		}
		t := eng.Raise(agent.Ticket{Kind: in.Kind, Issue: in.Issue, Priority: "P4", Title: in.Title, Summary: in.Summary, Source: "user"}, false)
		return map[string]string{"id": t.ID}, nil
	})
	return s
}

func reply(w http.ResponseWriter, v any, err error) {
	w.Header().Set("Content-Type", "application/json")
	if err != nil {
		w.WriteHeader(http.StatusBadRequest)
		v = map[string]string{"error": err.Error()}
	} else if v == nil {
		v = struct{}{}
	}
	_ = json.NewEncoder(w).Encode(v)
}

func post[T any](s *Server, name string, f func(T) (any, error)) {
	s.mux.HandleFunc("POST /api/"+name, func(w http.ResponseWriter, r *http.Request) {
		var in T
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&in); err != nil {
			reply(w, nil, errors.New("bad request"))
			return
		}
		v, err := f(in)
		reply(w, v, err)
	})
}

const cookie = "zerowait"

func same(a, b string) bool { return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1 }

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Cache-Control", "no-store")

	// A website that points its own name at 127.0.0.1 arrives here with the wrong Host.
	host, _, _ := strings.Cut(r.Host, ":")
	if host != "127.0.0.1" && host != "localhost" {
		http.Error(w, "wrong address", http.StatusForbidden)
		return
	}
	// The one-time link from the agent swaps its token for a cookie and leaves the address bar clean.
	if t := r.URL.Query().Get("t"); t != "" && r.URL.Path == "/" && same(t, s.Token) {
		http.SetCookie(w, &http.Cookie{Name: cookie, Value: s.Token, Path: "/", HttpOnly: true, SameSite: http.SameSiteStrictMode})
		// The link is opened by the agent and not by a page on this site, so the strict cookie
		// would be missing after a plain redirect. A small page moves on from this address instead.
		h.Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(`<!doctype html><title>ZeroWait</title><meta http-equiv="refresh" content="0;url=/"><a href="/">Open ZeroWait</a>`))
		return
	}
	c, err := r.Cookie(cookie)
	if err != nil || !same(c.Value, s.Token) {
		http.Error(w, "Open ZeroWait from its own window.", http.StatusUnauthorized)
		return
	}
	if r.Method != http.MethodGet && r.Header.Get("X-ZeroWait") != "1" {
		http.Error(w, "missing header", http.StatusForbidden)
		return
	}
	s.mux.ServeHTTP(w, r)
}
