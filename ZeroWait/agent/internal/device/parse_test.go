package device

import (
	"fmt"
	"testing"
	"time"
)

func find(t *testing.T, list []Check, id string) Check {
	t.Helper()
	for _, c := range list {
		if c.ID == id {
			return c
		}
	}
	t.Fatalf("no check %q", id)
	return Check{}
}

func TestWindowsPosture(t *testing.T) {
	list, err := parseWinPosture(`{"defender":{"service":true,"rtp":true,"tamper":true,"sigAge":1,"mode":"Normal"},"av":[{"name":"Windows Defender","state":397568}],
	"firewall":[{"name":"Domain","on":true},{"name":"Public","on":false}],"bitlocker":1,"services":{"sense":false,"csfalconservice":true,"zsaservice":false},
	"certs":[{"days":200.5},{"days":19.2}],"updates":{"count":2,"names":["a","b"]},"lastPatchDays":1}`)
	if err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string]string{"antivirus": OK, "firewall": Bad, "encryption": OK, "edr": OK, "web": Bad, "dlp": Unknown, "certs": Warn, "updates": Warn} {
		if c := find(t, list, id); c.Level != want {
			t.Errorf("%s: got %s (%s), want %s", id, c.Level, c.Detail, want)
		}
	}
	if c := find(t, list, "certs"); c.Pill != "19 days" {
		t.Errorf("certificate pill: %q", c.Pill)
	}
}

func TestWindowsPostureWithNothingReadable(t *testing.T) {
	list, err := parseWinPosture(`{"services":{}}`)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range list {
		if c.Level != Unknown {
			t.Errorf("%s must be unknown when Windows says nothing, got %s", c.ID, c.Level)
		}
	}
}

func TestThirdPartyAntivirus(t *testing.T) {
	list, _ := parseWinPosture(`{"defender":{"service":false},"av":[{"name":"Sophos","state":266240}],"services":{}}`)
	if c := find(t, list, "antivirus"); c.Level != OK || c.Detail != "Sophos is on and up to date" {
		t.Errorf("got %+v", c)
	}
	list, _ = parseWinPosture(`{"defender":{"service":false},"services":{}}`)
	if c := find(t, list, "antivirus"); c.Level != Bad {
		t.Errorf("got %+v", c)
	}
}

func TestBattery(t *testing.T) {
	c, ok := parseBatteryReport([]byte(`<?xml version="1.0" encoding="utf-8"?><BatteryReport xmlns="http://schemas.microsoft.com/battery/2012"><Batteries><Battery><Id>X</Id><DesignCapacity>50000</DesignCapacity><FullChargeCapacity>38000</FullChargeCapacity><CycleCount>310</CycleCount></Battery></Batteries></BatteryReport>`))
	if !ok || c.Level != Warn || c.Detail != "Holds 76% of its original charge, 310 charge cycles" {
		t.Errorf("got %v %+v", ok, c)
	}
	if _, ok := parseBatteryReport([]byte(`<BatteryReport><Batteries></Batteries></BatteryReport>`)); ok {
		t.Error("a desktop has no battery")
	}
	c, ok = parseMacBattery(`{"SPPowerDataType":[{"_name":"spbattery_information","sppower_battery_health_info":{"sppower_battery_cycle_count":120,"sppower_battery_health":"Good","sppower_battery_health_maximum_capacity":"92%"}}]}`)
	if !ok || c.Level != OK {
		t.Errorf("got %v %+v", ok, c)
	}
}

func TestTop(t *testing.T) {
	out := `Processes: 400 total
CPU usage: 50.0% user, 50.0% sys, 0.0% idle
PID  %CPU COMMAND
1    99.0 launchd

Processes: 401 total, 3 running
CPU usage: 12.50% user, 7.50% sys, 80.00% idle
PhysMem: 15G used (2G wired), 900M unused.

PID    %CPU  COMMAND
0      30.0  kernel_task
812    160.0 Google Chrome He
99     8.0   WindowServer
`
	cpu, procs, err := parseTop(out, 8)
	if err != nil || cpu != 20 {
		t.Fatalf("cpu %v err %v", cpu, err)
	}
	if len(procs) != 2 || procs[0].PID != 812 || procs[0].Name != "Google Chrome He" || procs[0].CPU != 20 {
		t.Errorf("procs %+v", procs)
	}
}

func TestVMStat(t *testing.T) {
	n, err := parseVMStat("Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:      100.\nPages active:    10.\nPages inactive:  50.\nPages wired down:   5.\nPages occupied by compressor:   1.\n")
	if err != nil || n != 16*16384 {
		t.Errorf("%d %v", n, err)
	}
}

func TestAirport(t *testing.T) {
	on := `{"SPAirPortDataType":[{"spairport_airport_interfaces":[{"_name":"awdl0","spairport_status_information":"spairport_status_inactive"},{"_name":"en0","spairport_status_information":"spairport_status_connected","spairport_current_network_information":{"_name":"%s","spairport_network_channel":"149 (5GHz, 80MHz)","spairport_signal_noise":"-55 dBm / -90 dBm"}}]}]}`
	w := parseAirport(fmt.Sprintf(on, "Office"))
	if w != (Wifi{State: "wifi", SSID: "Office", Signal: 4, Band: "5 GHz"}) {
		t.Errorf("%+v", w)
	}
	if w = parseAirport(fmt.Sprintf(on, "<redacted>")); w.SSID != "" || !w.NameBlocked {
		t.Errorf("%+v", w)
	}
	if w = parseAirport(`{"SPAirPortDataType":[]}`); w.State != "offline" {
		t.Errorf("%+v", w)
	}
}

func TestPrintQueue(t *testing.T) {
	now := time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	jobs := parseLpstat("HP-Floor-3-12   alex   1024   Mon Dec 21 09:31:00 2026\nHP-Floor-3-13   sam   10   Mon Dec 21 09:59:00 2026\n", "alex", now)
	if len(jobs) != 2 || jobs[0].Printer != "HP-Floor-3" || !jobs[0].Mine || jobs[0].Age != 29*time.Minute || jobs[1].Mine {
		t.Errorf("%+v", jobs)
	}
	if p := parsePausedPrinters("printer HP disabled since Mon Dec 21 -\n\treason\nprinter Lab is idle.  enabled since x\n"); len(p) != 1 || p[0] != "HP" {
		t.Errorf("%v", p)
	}
}

func TestSmallParsers(t *testing.T) {
	if n, r := parseSoftwareUpdate("Software Update found the following new or updated software:\n* Label: macOS 26.2\n\tTitle: macOS, Version: 26.2, Size: 1K, Recommended: YES, Action: restart,\n"); n != 1 || !r {
		t.Error(n, r)
	}
	if a := crashedApp("Microsoft Teams-2026-12-21-091403.ips"); a != "Microsoft Teams" {
		t.Error(a)
	}
	if p, pac := parseProxy("<dictionary> {\n  HTTPSEnable : 1\n  HTTPSPort : 8080\n  HTTPSProxy : proxy.corp\n}"); p != "http://proxy.corp:8080" || pac {
		t.Error(p, pac)
	}
	if _, pac := parseProxy("  ProxyAutoConfigEnable : 1\n"); !pac {
		t.Error("proxy script missed")
	}
}
