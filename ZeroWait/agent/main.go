// ZeroWait is the endpoint agent for Windows and macOS.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/vishu27/My_Apps/ZeroWait/agent/internal/agent"
	"github.com/vishu27/My_Apps/ZeroWait/agent/internal/device"
	"github.com/vishu27/My_Apps/ZeroWait/agent/internal/web"
)

var version = "dev"

const usage = `ZeroWait agent %s

  zerowait                 start the agent and open its window
  zerowait --demo          the same, with buttons that create real, harmless faults
  zerowait check           print everything the agent can read, as JSON
  zerowait fix <name>      run one fix now, for example: zerowait fix wifi
  zerowait verify-log      check that nobody has changed the audit log
  zerowait version

Options for the first two:
`

func main() {
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "demo-load":
			agent.BurnCPU()
			return
		case "version":
			fmt.Println(version)
			return
		}
	}
	fl := flag.NewFlagSet("zerowait", flag.ExitOnError)
	demo := fl.Bool("demo", false, "add buttons that create real, harmless faults")
	port := fl.Int("port", 47600, "local port for the window")
	noOpen := fl.Bool("no-open", false, "do not open the window")
	dir := fl.String("state", "", "folder for the log, tickets and settings")
	fl.Usage = func() { fmt.Fprintf(fl.Output(), usage, version); fl.PrintDefaults() }
	_ = fl.Parse(os.Args[1:])

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := start(ctx, fl.Args(), *demo, *port, *noOpen, *dir); err != nil {
		fmt.Fprintln(os.Stderr, "ZeroWait:", err)
		if len(fl.Args()) == 0 {
			time.Sleep(8 * time.Second) // a double-clicked window would close before anyone could read this
		}
		os.Exit(1)
	}
}

func start(ctx context.Context, args []string, demo bool, port int, noOpen bool, dir string) error {
	dev := device.New()
	if dir == "" {
		var err error
		if dir, err = dev.StateDir(); err != nil {
			return err
		}
	}
	cmd := ""
	if len(args) > 0 {
		cmd = args[0]
	}
	out := func(v any) error {
		j := json.NewEncoder(os.Stdout)
		j.SetIndent("", "  ")
		return j.Encode(v)
	}
	switch cmd {
	case "verify-log":
		_, n, err := agent.VerifyAudit(filepath.Join(dir, "audit.jsonl"))
		if err == nil {
			fmt.Printf("The audit log is intact: %d records.\n", n)
		}
		return err
	case "check":
		_, _ = dev.Sample(ctx)
		time.Sleep(time.Second)
		perf, err := dev.Sample(ctx)
		if err != nil {
			return err
		}
		perf.Procs = perf.Procs[:min(len(perf.Procs), 5)]
		disk, err := dev.Disk()
		if err != nil {
			return err
		}
		up, _ := dev.Uptime(ctx)
		return out(map[string]any{"info": dev.Info(ctx), "uptime_hours": int(up.Hours()), "perf": perf, "disk": disk, "wifi": dev.Wifi(ctx),
			"password": dev.Password(ctx), "reboot": dev.Reboot(ctx), "crashes": dev.Crashes(ctx), "protection": dev.Posture(ctx), "health": dev.Health(ctx), "meeting": dev.Meeting(ctx)})
	case "", "fix":
	default:
		return fmt.Errorf("unknown command %q. Try: zerowait --help", cmd)
	}

	if cmd == "fix" {
		if len(args) != 2 {
			return errors.New("say which fix to run, for example: zerowait fix wifi")
		}
		eng, err := agent.New(dev, dir, demo, log.New(io.Discard, "", 0))
		if err != nil {
			return err
		}
		o, err := eng.Run(ctx, args[1], "user")
		if err != nil {
			return err
		}
		return out(o)
	}

	// Taking the port first also makes sure that only one agent runs at a time.
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return fmt.Errorf("port %d is in use. ZeroWait may already be running (%w)", port, err)
	}
	lg := log.New(os.Stdout, "", log.Ltime)
	eng, err := agent.New(dev, dir, demo, lg)
	if err != nil {
		return err
	}
	s := web.New(ctx, eng)
	srv := &http.Server{Handler: s, ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = srv.Serve(ln) }()
	link := fmt.Sprintf("http://%s/?t=%s", ln.Addr(), s.Token)
	info := dev.Info(ctx)
	fmt.Printf("\nZeroWait %s on %s (%s)\n", version, info.Hostname, info.OSName)
	if !info.Elevated {
		fmt.Println("Running with your normal rights. Fixes that need an administrator will become requests for IT.")
	}
	fmt.Printf("Window:  %s\nLog:     %s\nKeep this open. Press Ctrl+C or close it to stop ZeroWait.\n\n", link, filepath.Join(dir, "audit.jsonl"))
	if !noOpen {
		width := 500
		if demo {
			width = 1000 // the demo controls sit beside the app
		}
		if err := dev.OpenApp(link, width); err != nil {
			lg.Printf("could not open the window (%v). Copy the link above into your browser.", err)
		}
	}
	eng.Start(ctx)
	end, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	return srv.Shutdown(end)
}
