package agent

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/vishu27/My_Apps/ZeroWait/agent/internal/device"
)

func gb(n uint64) string {
	if n < 1<<30 {
		return fmt.Sprintf("%.0f MB", float64(n)/(1<<20))
	}
	return fmt.Sprintf("%.1f GB", float64(n)/(1<<30))
}

// low is the disk rule from the spec: below 10% or 15 GB free, whichever is larger.
// On a very small disk 15 GB would always be true, so the limit there is a quarter of the disk.
func low(d device.Disk) bool {
	return d.Total > 0 && d.Free < min(max(d.Total/10, 15<<30), d.Total/4)
}

func staleJobs(st device.PrintState) (list []device.PrintJob) {
	for _, j := range st.Jobs {
		if j.Mine && j.Age > 15*time.Minute {
			list = append(list, j)
		}
	}
	return
}

func check(ok bool, id, name, good, bad string) device.Check {
	if ok {
		return device.Check{ID: id, Name: name, Detail: good, Level: device.OK, Pill: "OK"}
	}
	return device.Check{ID: id, Name: name, Detail: bad, Level: device.Bad, Pill: "Problem"}
}

// packs is the list of fixes. A new fix is a new entry here; the engine does not change.
func (e *Engine) packs() map[string]pack {
	list := []pack{
		e.servicePack(), e.runawayPack(), e.printerPack(), e.diskPack("disk"), e.diskPack("demo-disk"),
		e.wifiPack(), e.antivirusPack(), e.oneDrivePack(), e.meetingPack(), e.browserPack(), e.slowPack(),
	}
	m := make(map[string]pack, len(list))
	for _, p := range list {
		m[p.id] = p
	}
	return m
}

func (e *Engine) servicePack() pack {
	var stopped []device.Service
	return pack{
		id: "service", name: "Service stopped", priority: "P3",
		good:   [2]string{"All services are running", "Nothing needed fixing."},
		fixed:  [2]string{"A stopped service is running again", "We noticed that it had stopped and started it."},
		failed: [2]string{"A background service has stopped", "We could not start it again."},
		detect: func(ctx context.Context, _ string) finding {
			f := finding{facts: map[string]string{}}
			before := stopped
			stopped = nil
			for _, name := range e.cfg.WatchServices {
				s, err := e.dev.Service(ctx, name)
				if err != nil || !s.Found || !s.Auto {
					continue
				}
				f.checks = append(f.checks, check(s.Running, s.Name, s.Label, "Running", "Stopped"))
				if !s.Running {
					stopped = append(stopped, s)
				}
			}
			f.bad = len(stopped) > 0
			if !f.bad && len(before) == 1 {
				f.facts["fixed_title"] = before[0].Label + " is running again"
			}
			return f
		},
		steps: []packStep{{"Start the service", "low", func(ctx context.Context, _ *finding) (string, bool, error) {
			var names []string
			var errs []error
			for _, s := range stopped {
				if err := e.dev.StartService(ctx, s.Name); err != nil {
					errs = append(errs, fmt.Errorf("%s: %w", s.Label, err))
				} else {
					names = append(names, s.Label)
				}
			}
			if len(errs) == 0 {
				// Give a service that fails straight away the time to do so.
				time.Sleep(time.Second)
			}
			return strings.Join(names, ", "), false, errors.Join(errs...)
		}}},
	}
}

// runawayPack ends a process only when the agent started it itself for a demo.
// Every other busy app is shown to the user, who decides.
func (e *Engine) runawayPack() pack {
	return pack{
		id: "runaway", name: "Laptop slow", priority: "P3", noTicket: true,
		good:   [2]string{"Nothing is slowing you down", ""},
		fixed:  [2]string{"Your computer is fast again", "A background task was stuck and used most of the processor. We stopped it."},
		failed: [2]string{"A background task is stuck", "We could not stop it."},
		detect: func(context.Context, string) finding { return finding{bad: e.loadStuck()} },
		steps: []packStep{{"Stop the stuck background task", "low", func(context.Context, *finding) (string, bool, error) {
			return "ZeroWait demo load", false, e.stopLoad()
		}}},
	}
}

func (e *Engine) printerPack() pack {
	return pack{
		id: "printer", name: "Printer stuck", priority: "P3",
		good:   [2]string{"Printing looks fine", "The print service is running and none of your jobs are stuck."},
		fixed:  [2]string{"Your printer is ready again", "Please send the document again if it was cancelled."},
		failed: [2]string{"Printing is still stuck", "The printer itself may need attention: check its power, paper and network."},
		detect: func(ctx context.Context, _ string) finding {
			st, err := e.dev.Print(ctx)
			if err != nil {
				return finding{checks: []device.Check{{ID: "print", Name: "Print service", Detail: err.Error(), Level: device.Unknown, Pill: "Unknown"}}}
			}
			n := len(staleJobs(st))
			f := finding{bad: !st.ServiceRunning || n > 0 || len(st.Paused) > 0}
			f.checks = []device.Check{
				check(st.ServiceRunning, "print", "Print service", "Running", "Stopped"),
				check(n == 0, "jobs", "Your print jobs", "None are stuck", fmt.Sprintf("%d waiting for more than 15 minutes", n)),
				check(len(st.Paused) == 0, "queue", "Printers", "None are paused", strings.Join(st.Paused, ", ")+" is paused"),
			}
			return f
		},
		steps: []packStep{
			{"Start printing again", "low", func(ctx context.Context, _ *finding) (string, bool, error) {
				st, err := e.dev.Print(ctx)
				if err != nil {
					return "", false, err
				}
				for _, p := range st.Paused {
					if err := e.dev.ResumePrinter(ctx, p); err != nil {
						return "", false, err
					}
				}
				if !st.ServiceRunning {
					return "Started the print service", false, e.dev.StartService(ctx, e.dev.PrintService())
				}
				return "Print service was already running", len(st.Paused) == 0, nil
			}},
			{"Cancel your stuck jobs", "medium", func(ctx context.Context, _ *finding) (string, bool, error) {
				st, err := e.dev.Print(ctx)
				if err != nil {
					return "", false, err
				}
				jobs := staleJobs(st)
				for _, j := range jobs {
					if err := e.dev.CancelJob(ctx, j); err != nil {
						return "", false, err
					}
				}
				return fmt.Sprintf("%d cancelled. Other people's jobs were not touched.", len(jobs)), len(jobs) == 0, nil
			}},
			{"Restart the print service", "low", func(ctx context.Context, _ *finding) (string, bool, error) {
				return "", false, e.dev.RestartService(ctx, e.dev.PrintService())
			}},
		},
	}
}

func (e *Engine) diskPack(id string) pack {
	demoOnly := id == "demo-disk"
	scan := func() (n int, size int64) {
		for _, d := range e.dev.TempDirs() {
			r, _, err := openTemp(d)
			if err != nil {
				continue
			}
			l, b := oldTemp(r, demoOnly, time.Now())
			r.Close()
			n, size = n+len(l), size+b
		}
		return
	}
	var moved int64
	return pack{
		id: id, name: "Disk full", priority: "P3",
		good:   [2]string{"Nothing to clean up", "There are no temporary files older than 7 days."},
		fixed:  [2]string{"Old temporary files cleared", "Only temporary files older than 7 days. They stay in quarantine for 3 days in case you need them."},
		failed: [2]string{"Your disk is nearly full", "Clearing temporary files is not enough. Large files need to be moved or deleted."},
		detect: func(_ context.Context, trigger string) finding {
			d, _ := e.dev.Disk()
			n, size := scan()
			full := low(d)
			f := finding{facts: map[string]string{}, checks: []device.Check{
				check(!full, "free", "Free space", gb(d.Free)+" of "+gb(d.Total)+" free", "Only "+gb(d.Free)+" of "+gb(d.Total)+" free"),
				{ID: "temp", Name: "Old temporary files", Detail: fmt.Sprintf("%d files, %s", n, gb(uint64(size))), Level: device.OK, Pill: gb(uint64(size))},
			}}
			// Space only comes back when quarantine is emptied, so what is already set aside counts.
			e.mu.Lock()
			waiting := len(e.st.Batches) > 0
			e.mu.Unlock()
			f.bad = n > 0 && (trigger == "user" || demoOnly || full) || full && n == 0 && !waiting && !demoOnly
			if moved > 0 {
				f.facts["fixed_title"] = "Set aside " + gb(uint64(moved)) + " of old temporary files"
			}
			return f
		},
		steps: []packStep{{"Move old temporary files to quarantine", "medium", func(_ context.Context, f *finding) (string, bool, error) {
			var files int
			for _, dir := range e.dev.TempDirs() {
				b, err := quarantine(dir, randomID(), demoOnly, time.Now())
				if err != nil {
					return "", false, err
				}
				if len(b.Files) == 0 {
					continue
				}
				files, moved = files+len(b.Files), moved+b.Bytes
				f.batch = b.ID
				e.mu.Lock()
				e.st.Batches[b.ID] = b
				e.save()
				e.mu.Unlock()
			}
			return fmt.Sprintf("%d files, %s. Files in use were left alone.", files, gb(uint64(moved))), files == 0, nil
		}}},
	}
}

// reach asks a site for any answer at all, and asks once more before it reports a problem.
func (e *Engine) reach(ctx context.Context, site string) (*http.Response, error) {
	res, err := e.reachOnce(ctx, site)
	var cert *tls.CertificateVerificationError
	if err != nil && !errors.As(err, &cert) && ctx.Err() == nil {
		res, err = e.reachOnce(ctx, site)
	}
	return res, err
}

// reachOnce uses the computer's own proxy when there is one.
func (e *Engine) reachOnce(ctx context.Context, site string) (*http.Response, error) {
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	tr := &http.Transport{Proxy: http.ProxyFromEnvironment, TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12}, DisableKeepAlives: true}
	if p, _ := e.dev.SystemProxy(ctx); p != "" {
		if u, err := url.Parse(p); err == nil {
			tr.Proxy = http.ProxyURL(u)
		}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodHead, site, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "ZeroWait")
	res, err := tr.RoundTrip(req)
	if err != nil {
		return nil, err
	}
	res.Body.Close()
	return res, nil
}

func (e *Engine) siteChecks(ctx context.Context) (list []device.Check, bad bool, date string) {
	_, pac := e.dev.SystemProxy(ctx)
	for _, s := range e.cfg.CheckSites {
		host := s
		if u, err := url.Parse(s); err == nil {
			host = u.Host
		}
		res, err := e.reach(ctx, s)
		if err == nil && date == "" {
			date = res.Header.Get("Date")
		}
		c := device.Check{ID: host, Name: host, Detail: "Opens normally", Level: device.OK, Pill: "OK"}
		var cert *tls.CertificateVerificationError
		switch {
		case errors.As(err, &cert):
			c.Detail, c.Level, c.Pill, bad = "Its security certificate is not trusted on this computer", device.Bad, "Problem", true
		case err != nil && pac:
			// The agent cannot run proxy scripts, so it must not report a failure it cannot be sure about.
			c.Detail, c.Level, c.Pill = "Your network uses a proxy script, so we could not test this", device.Unknown, "Unknown"
		case err != nil:
			c.Detail, c.Level, c.Pill, bad = "No answer", device.Bad, "Problem", true
		}
		list = append(list, c)
	}
	return
}

func (e *Engine) wifiPack() pack {
	return pack{
		id: "wifi", name: "Wi-Fi and VPN", priority: "P3",
		good:   [2]string{"Your connection works", "The network, name lookup and secure sites all answer."},
		fixed:  [2]string{"You are back online", "The network, name lookup and secure sites all answer again."},
		failed: [2]string{"Your connection still has a problem", "This may be a wider network problem and not your computer."},
		detect: func(ctx context.Context, _ string) finding {
			w := e.dev.Wifi(ctx)
			e.mu.Lock()
			e.wifi = w
			e.mu.Unlock()
			name := map[string]string{"wifi": "Connected to Wi-Fi", "wired": "Connected by cable", "unknown": "Could not tell"}[w.State]
			if w.SSID != "" {
				name += " " + w.SSID
			}
			sites, bad, _ := e.siteChecks(ctx)
			vpn := device.Check{ID: "vpn", Name: "VPN", Detail: "Not connected", Level: device.Unknown, Pill: "Off"}
			if w.VPN {
				vpn = device.Check{ID: "vpn", Name: "VPN", Detail: "Connected", Level: device.OK, Pill: "On"}
			}
			return finding{bad: bad || w.State == "offline", checks: append([]device.Check{check(w.State != "offline", "net", "Network", name, "Not connected"), vpn}, sites...)}
		},
		steps: []packStep{
			{"Clear the name lookup cache", "low", func(ctx context.Context, _ *finding) (string, bool, error) { return "", false, e.dev.FlushDNS(ctx) }},
			{"Get a new network address", "low", func(ctx context.Context, _ *finding) (string, bool, error) {
				return "", false, e.dev.RenewNetwork(ctx)
			}},
		},
	}
}

func (e *Engine) antivirusPack() pack {
	return pack{
		id: "antivirus", name: "Antivirus not running", priority: "P2",
		good:   [2]string{"Your antivirus is on", "It is running and up to date."},
		fixed:  [2]string{"Your antivirus is up to date again", "We asked it to download the newest virus list."},
		failed: [2]string{"Antivirus needs attention", "ZeroWait may start and update your antivirus, but never changes its settings. The security team needs to look."},
		detect: func(ctx context.Context, _ string) finding {
			for _, c := range e.dev.Posture(ctx) {
				if c.ID == "antivirus" {
					return finding{bad: c.Level == device.Bad || c.Level == device.Warn, checks: []device.Check{c}}
				}
			}
			return finding{}
		},
		steps: []packStep{{"Download the newest virus list", "low", func(ctx context.Context, _ *finding) (string, bool, error) {
			return "", false, e.dev.UpdateAntivirus(ctx)
		}}},
	}
}

func (e *Engine) oneDrivePack() pack {
	return pack{
		id: "onedrive", name: "OneDrive", priority: "P3", noTicket: true,
		good:   [2]string{"OneDrive looks fine", "See below for what we checked."},
		fixed:  [2]string{"OneDrive is running again", "It will catch up with your files in the background."},
		failed: [2]string{"OneDrive did not start", "Try opening it yourself, or ask IT for help."},
		detect: func(ctx context.Context, _ string) finding {
			installed, running := e.dev.OneDrive(ctx)
			if !installed {
				return finding{facts: map[string]string{"title": "OneDrive is not on this computer"}, checks: []device.Check{{ID: "onedrive", Name: "OneDrive", Detail: "Not installed on this computer", Level: device.Unknown, Pill: "None"}}}
			}
			return finding{bad: !running, checks: []device.Check{check(running, "onedrive", "OneDrive", "Running", "Not running")}}
		},
		steps: []packStep{{"Start OneDrive", "low", func(ctx context.Context, _ *finding) (string, bool, error) {
			if err := e.dev.StartOneDrive(ctx); err != nil {
				return "", false, err
			}
			for i := 0; i < 10; i++ {
				if _, on := e.dev.OneDrive(ctx); on {
					break
				}
				time.Sleep(time.Second)
			}
			return "", false, nil
		}}},
	}
}

func anyBad(list []device.Check) bool {
	for _, c := range list {
		if c.Level == device.Bad || c.Level == device.Warn {
			return true
		}
	}
	return false
}

func (e *Engine) meetingPack() pack {
	return pack{
		id: "av", name: "Meeting setup", priority: "P3", noTicket: true,
		good:   [2]string{"You are ready for your meeting", "Your microphone, speakers and camera are connected."},
		fixed:  [2]string{"Your meeting setup works again", "We restarted the sound service."},
		failed: [2]string{"Something is missing", "Check that it is plugged in and switched on, then test again."},
		detect: func(ctx context.Context, _ string) finding {
			c := e.dev.Meeting(ctx)
			return finding{bad: anyBad(c), checks: c}
		},
		steps: []packStep{{"Start the sound service", "low", func(ctx context.Context, _ *finding) (string, bool, error) {
			s, err := e.dev.Service(ctx, "Audiosrv")
			if err != nil || !s.Found || s.Running {
				return "It was not the cause", true, nil
			}
			return "", false, e.dev.StartService(ctx, "Audiosrv")
		}}},
	}
}

func (e *Engine) browserPack() pack {
	return pack{
		id: "browser", name: "Browser problems", priority: "P3", noTicket: true,
		good:   [2]string{"Secure sites open normally", "Certificates, clock and connection are fine. If one page still fails, try it in a private window."},
		fixed:  [2]string{"Secure sites open again", ""},
		failed: [2]string{"Secure sites have a problem", "See below for what we found."},
		detect: func(ctx context.Context, _ string) finding {
			sites, bad, date := e.siteChecks(ctx)
			clock := device.Check{ID: "clock", Name: "Clock", Detail: "Could not compare it", Level: device.Unknown, Pill: "Unknown"}
			if t, err := http.ParseTime(date); err == nil {
				off := time.Since(t).Abs()
				clock = check(off < 5*time.Minute, "clock", "Clock", "Correct", "Wrong by "+off.Round(time.Minute).String()+", which breaks secure sites")
			}
			return finding{bad: bad || clock.Level == device.Bad, checks: append(sites, clock)}
		},
		steps: []packStep{{"Clear the name lookup cache", "low", func(ctx context.Context, _ *finding) (string, bool, error) { return "", false, e.dev.FlushDNS(ctx) }}},
	}
}

func (e *Engine) slowPack() pack {
	return pack{
		id: "slow", name: "Laptop slow", priority: "P3", noTicket: true,
		good:   [2]string{"Your computer is running well", "Nothing is using too much right now."},
		failed: [2]string{"Here is what is slowing you down", "Closing or restarting the busiest app usually helps. We never close your apps for you."},
		detect: func(ctx context.Context, _ string) finding {
			// Two readings, because CPU use is a difference over time.
			_, _ = e.dev.Sample(ctx)
			time.Sleep(1200 * time.Millisecond)
			p, err := e.dev.Sample(ctx)
			if err != nil {
				return finding{checks: []device.Check{{ID: "cpu", Name: "Processor", Detail: err.Error(), Level: device.Unknown, Pill: "Unknown"}}}
			}
			var ram float64
			if p.RAMTotal > 0 {
				ram = 100 * float64(p.RAMUsed) / float64(p.RAMTotal)
			}
			top := ""
			if len(p.Procs) > 0 {
				top = ". Busiest: " + p.Procs[0].Name
			}
			cpu := check(p.CPU < 85, "cpu", "Processor", fmt.Sprintf("%.0f%% in use%s", p.CPU, top), fmt.Sprintf("%.0f%% in use%s", p.CPU, top))
			mem := check(ram < 90, "ram", "Memory", gb(p.RAMUsed)+" of "+gb(p.RAMTotal)+" in use", gb(p.RAMUsed)+" of "+gb(p.RAMTotal)+" in use")
			list := []device.Check{cpu, mem}
			if up, err := e.dev.Uptime(ctx); err == nil {
				days := int(up.Hours() / 24)
				list = append(list, check(days < 7, "uptime", "Last restart", fmt.Sprintf("%d day(s) ago", days), fmt.Sprintf("%d days ago. A restart is a good idea.", days)))
			}
			d, _ := e.dev.Disk()
			list = append(list, check(!low(d), "free", "Free space", gb(d.Free)+" free", "Only "+gb(d.Free)+" free"))
			return finding{bad: anyBad(list), checks: list}
		},
	}
}

// sustained returns the samples when the processor was above 85% for the whole period.
func (e *Engine) sustained(d time.Duration) []sample {
	e.mu.Lock()
	defer e.mu.Unlock()
	from := time.Now().Add(-d)
	var in []sample
	covered := false
	for _, s := range e.perf {
		if s.at.Before(from) {
			covered = true
			continue
		}
		if s.CPU < 85 {
			return nil
		}
		in = append(in, s)
	}
	if !covered || len(in) < 5 {
		return nil
	}
	return in
}
