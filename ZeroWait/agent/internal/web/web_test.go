package web

import (
	"context"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/vishu27/My_Apps/ZeroWait/agent/internal/agent"
	"github.com/vishu27/My_Apps/ZeroWait/agent/internal/device"
)

func TestGuards(t *testing.T) {
	eng, err := agent.New(device.New(), t.TempDir(), false, log.New(io.Discard, "", 0))
	if err != nil {
		t.Fatal(err)
	}
	s := New(context.Background(), eng)
	try := func(method, target, host, token string, header bool) int {
		r := httptest.NewRequest(method, target, strings.NewReader(`{"summary":"hello there"}`))
		r.Host = host
		if token != "" {
			r.AddCookie(&http.Cookie{Name: cookie, Value: token})
		}
		if header {
			r.Header.Set("X-ZeroWait", "1")
		}
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		return w.Code
	}
	const here = "127.0.0.1:47600"
	for _, c := range []struct {
		name, method, target, host, token string
		header                            bool
		want                              int
	}{
		{"window", "GET", "/", here, s.Token, false, 200},
		{"state", "GET", "/api/state", here, s.Token, false, 200},
		{"no cookie", "GET", "/api/state", here, "", false, 401},
		{"wrong cookie", "GET", "/api/state", here, "nope", false, 401},
		{"wrong link", "GET", "/?t=nope", here, "", false, 401},
		{"right link", "GET", "/?t=" + s.Token, here, "", false, 200},
		{"another site's name", "GET", "/api/state", "evil.example:47600", s.Token, false, 403},
		{"form from another site", "POST", "/api/ticket", here, s.Token, false, 403},
		{"ticket", "POST", "/api/ticket", here, s.Token, true, 200},
		{"unknown fix", "POST", "/api/fix", here, s.Token, true, 400},
		{"demo without --demo", "POST", "/api/demo", here, s.Token, true, 400},
	} {
		if got := try(c.method, c.target, c.host, c.token, c.header); got != c.want {
			t.Errorf("%s: got %d, want %d", c.name, got, c.want)
		}
	}
}
