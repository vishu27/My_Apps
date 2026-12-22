package device

import (
	"bufio"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"math"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

func daysText(n int) string {
	if n == 1 {
		return "1 day"
	}
	return fmt.Sprintf("%d days", n)
}

func countText(n int, one, many string) string {
	if n == 1 {
		return "1 " + one
	}
	return fmt.Sprintf("%d %s", n, many)
}

func signalBars(pct int) int {
	switch {
	case pct >= 75:
		return 4
	case pct >= 50:
		return 3
	case pct >= 25:
		return 2
	case pct > 0:
		return 1
	}
	return 0
}

// batteryCheck uses the thresholds from the spec: warn below 80%, replace below 60%.
func batteryCheck(pct, cycles int) Check {
	c := Check{ID: "battery", Name: "Battery health", Level: OK, Pill: "Healthy"}
	c.Detail = fmt.Sprintf("Holds %d%% of its original charge", pct)
	if cycles > 0 {
		c.Detail += fmt.Sprintf(", %d charge cycles", cycles)
	}
	if pct < 60 {
		c.Level, c.Pill = Bad, "Replace"
	} else if pct < 80 {
		c.Level, c.Pill = Warn, "Wearing"
	}
	return c
}

// ---------- Windows ----------

type winPosture struct {
	Defender *struct {
		Service bool    `json:"service"`
		RTP     bool    `json:"rtp"`
		Tamper  bool    `json:"tamper"`
		SigAge  float64 `json:"sigAge"`
		Mode    string  `json:"mode"`
	} `json:"defender"`
	AV []struct {
		Name  string `json:"name"`
		State int    `json:"state"`
	} `json:"av"`
	Firewall []struct {
		Name string `json:"name"`
		On   bool   `json:"on"`
	} `json:"firewall"`
	BitLocker *int            `json:"bitlocker"`
	Services  map[string]bool `json:"services"` // lower-case name to running
	Certs     []struct {
		Days float64 `json:"days"`
	} `json:"certs"`
	Updates *struct {
		Count int      `json:"count"`
		Names []string `json:"names"`
	} `json:"updates"`
	LastPatchDays *float64 `json:"lastPatchDays"`
}

type product struct{ service, name string }

// Security products recognised by their service name (Windows) or process name (macOS).
var (
	winEDR = []product{{"sense", "Microsoft Defender for Endpoint"}, {"csfalconservice", "CrowdStrike Falcon"}, {"sentinelagent", "SentinelOne"}, {"cbdefense", "Carbon Black"}, {"cyserver", "Cortex XDR"}}
	winWeb = []product{{"zsaservice", "Zscaler"}, {"stagentsvc", "Netskope"}, {"csc_umbrellaagent", "Cisco Umbrella"}, {"umbrella_rc", "Cisco Umbrella"}}
	winDLP = []product{{"edpa", "Symantec DLP"}, {"fppsvc", "Forcepoint DLP"}, {"dgagent", "Digital Guardian"}}
	macEDR = []product{{"wdavdaemon", "Microsoft Defender"}, {"com.crowdstrike.falcon.agent", "CrowdStrike Falcon"}, {"sentineld", "SentinelOne"}}
	macWeb = []product{{"zscalertunnel", "Zscaler"}, {"netskope client", "Netskope"}}
	macDLP = []product{{"edpa", "Symantec DLP"}}
)

func allWinProducts() []string {
	var out []string
	for _, l := range [][]product{winEDR, winWeb, winDLP} {
		for _, p := range l {
			out = append(out, p.service)
		}
	}
	return out
}

func productCheck(id, name string, list []product, found map[string]bool) Check {
	stopped := ""
	for _, p := range list {
		running, ok := found[p.service]
		if !ok {
			continue
		}
		if running {
			return Check{id, name, p.name + " is running", OK, "On"}
		}
		stopped = p.name
	}
	if stopped != "" {
		// Defender for Endpoint's service exists on every Windows PC and stays stopped until IT onboards it.
		if stopped == "Microsoft Defender for Endpoint" {
			return Check{id, name, "No product is set up on this device", Unknown, "Not found"}
		}
		return Check{id, name, stopped + " is installed but not running", Bad, "Stopped"}
	}
	return Check{id, name, "No product we recognise is installed", Unknown, "Not found"}
}

func parseWinPosture(raw string) ([]Check, error) {
	var p winPosture
	if err := json.Unmarshal([]byte(strings.TrimSpace(raw)), &p); err != nil {
		return nil, fmt.Errorf("reading security state: %w", err)
	}
	var out []Check
	out = append(out, winAntivirus(p))
	out = append(out,
		productCheck("web", "Web protection", winWeb, p.Services),
		productCheck("dlp", "Data protection", winDLP, p.Services),
		productCheck("edr", "Threat detection", winEDR, p.Services))

	fw := Check{ID: "firewall", Name: "Firewall", Detail: "Windows did not report it", Level: Unknown, Pill: "Unknown"}
	if len(p.Firewall) > 0 {
		var off []string
		for _, f := range p.Firewall {
			if !f.On {
				off = append(off, strings.ToLower(f.Name))
			}
		}
		fw.Detail, fw.Level, fw.Pill = "On for all networks", OK, "On"
		if len(off) > 0 {
			fw.Detail, fw.Level, fw.Pill = "Off for "+strings.Join(off, " and ")+" networks", Bad, "Off"
		}
	}
	out = append(out, fw)

	enc := Check{ID: "encryption", Name: "Disk encryption", Detail: "Windows did not report it", Level: Unknown, Pill: "Unknown"}
	if p.BitLocker != nil {
		switch *p.BitLocker {
		case 1:
			enc.Detail, enc.Level, enc.Pill = "BitLocker is on", OK, "On"
		case 3:
			enc.Detail, enc.Level, enc.Pill = "BitLocker is encrypting the drive now", Warn, "In progress"
		case 5:
			enc.Detail, enc.Level, enc.Pill = "BitLocker is paused", Warn, "Paused"
		case 2, 4:
			enc.Detail, enc.Level, enc.Pill = "BitLocker is off", Bad, "Off"
		}
	}
	out = append(out, enc)

	up := Check{ID: "updates", Name: "Windows updates", Detail: "Windows did not report it", Level: Unknown, Pill: "Unknown"}
	last := ""
	if p.LastPatchDays != nil {
		last = fmt.Sprintf(" Last update installed %s ago.", daysText(int(*p.LastPatchDays)))
	}
	if p.Updates != nil {
		if p.Updates.Count == 0 {
			up.Detail, up.Level, up.Pill = "Nothing waiting."+last, OK, "Current"
		} else {
			up.Detail, up.Level, up.Pill = countText(p.Updates.Count, "update", "updates")+" waiting to install."+last, Warn, countText(p.Updates.Count, "update", "updates")
		}
	}
	return append(out, up, certCheck(p)), nil
}

func winAntivirus(p winPosture) Check {
	c := Check{ID: "antivirus", Name: "Antivirus and anti-malware"}
	// Another vendor's product, registered with Windows Security Center, takes priority.
	for _, a := range p.AV {
		if strings.Contains(strings.ToLower(a.Name), "defender") {
			continue
		}
		on, current := a.State&0xF000 == 0x1000, a.State&0xF0 == 0
		switch {
		case on && current:
			c.Detail, c.Level, c.Pill = a.Name+" is on and up to date", OK, "On"
			return c
		case on:
			c.Detail, c.Level, c.Pill = a.Name+" is on, but its virus list is old", Warn, "Out of date"
			return c
		}
	}
	d := p.Defender
	switch {
	case d == nil:
		c.Detail, c.Level, c.Pill = "Windows did not report it", Unknown, "Unknown"
	case !d.Service:
		c.Detail, c.Level, c.Pill = "Microsoft Defender is not running", Bad, "Off"
	case !d.RTP:
		c.Detail, c.Level, c.Pill = "Microsoft Defender real-time protection is off", Bad, "Off"
	case d.SigAge > 3:
		c.Detail, c.Level, c.Pill = "Microsoft Defender's virus list is more than 3 days old", Warn, "Out of date"
	default:
		age := "updated today"
		if d.SigAge >= 1 {
			age = "updated " + daysText(int(d.SigAge)) + " ago"
		}
		c.Detail, c.Level, c.Pill = "Microsoft Defender is on, virus list "+age, OK, "On"
	}
	return c
}

func certCheck(p winPosture) Check {
	c := Check{ID: "certs", Name: "Wi-Fi and VPN certificates", Detail: "No sign-in certificates on this device", Level: Unknown, Pill: "None"}
	if len(p.Certs) == 0 {
		return c
	}
	min := math.Inf(1)
	for _, x := range p.Certs {
		min = math.Min(min, x.Days)
	}
	n := int(math.Floor(min))
	c.Detail, c.Level, c.Pill = "First one expires in "+daysText(n), OK, daysText(n)
	if n < 0 {
		c.Detail, c.Level, c.Pill = "A sign-in certificate has expired", Bad, "Expired"
	} else if n <= 30 {
		c.Level = Warn
	}
	return c
}

type batteryReport struct {
	Batteries []struct {
		Design int `xml:"DesignCapacity"`
		Full   int `xml:"FullChargeCapacity"`
		Cycles int `xml:"CycleCount"`
	} `xml:"Batteries>Battery"`
}

func parseBatteryReport(b []byte) (Check, bool) {
	var r batteryReport
	if xml.Unmarshal(b, &r) != nil {
		return Check{}, false
	}
	for _, x := range r.Batteries {
		if x.Design > 0 && x.Full > 0 {
			pct := int(math.Round(float64(x.Full) / float64(x.Design) * 100))
			return batteryCheck(min(pct, 100), x.Cycles), true
		}
	}
	return Check{}, false
}

type winHealth struct {
	Disks []struct {
		Name   string `json:"name"`
		Health string `json:"health"`
	} `json:"disks"`
	License *int `json:"license"`
}

func parseWinHealth(raw string) []Check {
	var h winHealth
	_ = json.Unmarshal([]byte(strings.TrimSpace(raw)), &h)
	disk := Check{"disk-health", "Disk health", "Windows did not report it", Unknown, "Unknown"}
	for _, d := range h.Disks {
		switch d.Health {
		case "Healthy":
			if disk.Level == Unknown {
				disk = Check{"disk-health", "Disk health", "No warning signs from the drive", OK, "Healthy"}
			}
		case "Warning", "Unhealthy":
			disk = Check{"disk-health", "Disk health", d.Name + " reports a problem. Back up your files.", Bad, "Failing"}
		}
	}
	lic := Check{"activation", "Windows activation", "Windows did not report it", Unknown, "Unknown"}
	if h.License != nil {
		lic.Detail, lic.Level, lic.Pill = "Activated", OK, "Active"
		if *h.License != 1 {
			lic.Detail, lic.Level, lic.Pill = "Windows is not activated", Warn, "Not active"
		}
	}
	return []Check{disk, lic}
}

// ---------- macOS ----------

var topCPU = regexp.MustCompile(`CPU usage:.*?([\d.]+)% idle`)

// parseTop reads the last sample of "top -l 2". The first sample covers the time since boot.
func parseTop(out string, cores int) (float64, []Proc, error) {
	i := strings.LastIndex(out, "CPU usage:")
	if i < 0 {
		return 0, nil, fmt.Errorf("top gave no CPU line")
	}
	out = out[i:]
	m := topCPU.FindStringSubmatch(out)
	if m == nil {
		return 0, nil, fmt.Errorf("top gave no idle value")
	}
	idle, _ := strconv.ParseFloat(m[1], 64)
	var procs []Proc
	_, body, _ := strings.Cut(out, "PID")
	for _, line := range strings.Split(body, "\n") {
		f := strings.Fields(line)
		if len(f) < 3 {
			continue
		}
		pid, err1 := strconv.Atoi(strings.TrimRight(f[0], "*+-"))
		cpu, err2 := strconv.ParseFloat(f[1], 64)
		if err1 != nil || err2 != nil || pid == 0 {
			continue
		}
		procs = append(procs, Proc{PID: pid, CPU: cpu / float64(max(cores, 1)), Name: strings.Join(f[2:], " ")})
	}
	sort.SliceStable(procs, func(a, b int) bool { return procs[a].CPU > procs[b].CPU })
	return 100 - idle, procs, nil
}

var (
	vmPage = regexp.MustCompile(`page size of (\d+) bytes`)
	vmLine = regexp.MustCompile(`(?m)^(Pages active|Pages wired down|Pages occupied by compressor):\s+(\d+)\.`)
)

func parseVMStat(out string) (uint64, error) {
	m := vmPage.FindStringSubmatch(out)
	if m == nil {
		return 0, fmt.Errorf("vm_stat gave no page size")
	}
	size, _ := strconv.ParseUint(m[1], 10, 64)
	var pages uint64
	for _, l := range vmLine.FindAllStringSubmatch(out, -1) {
		n, _ := strconv.ParseUint(l[2], 10, 64)
		pages += n
	}
	return pages * size, nil
}

var (
	bootSec  = regexp.MustCompile(`sec = (\d+)`)
	dbmValue = regexp.MustCompile(`(-?\d+) dBm`)
	bandText = regexp.MustCompile(`\((\d+(?:\.\d+)?)\s?GHz`)
)

func parseAirport(raw string) Wifi {
	var d struct {
		Items []struct {
			Interfaces []struct {
				Status  string `json:"spairport_status_information"`
				Current *struct {
					Name    string `json:"_name"`
					Signal  string `json:"spairport_signal_noise"`
					Channel any    `json:"spairport_network_channel"`
				} `json:"spairport_current_network_information"`
			} `json:"spairport_airport_interfaces"`
		} `json:"SPAirPortDataType"`
	}
	if json.Unmarshal([]byte(raw), &d) != nil {
		return Wifi{State: "unknown"}
	}
	for _, it := range d.Items {
		for _, i := range it.Interfaces {
			if i.Current == nil || (i.Status != "" && !strings.HasSuffix(i.Status, "_connected")) {
				continue
			}
			w := Wifi{State: "wifi", SSID: i.Current.Name}
			if w.SSID == "" || strings.Contains(w.SSID, "redacted") {
				w.SSID, w.NameBlocked = "", true
			}
			if m := dbmValue.FindStringSubmatch(i.Current.Signal); m != nil {
				dbm, _ := strconv.Atoi(m[1])
				w.Signal = signalBars(max(1, min(100, 2*(dbm+100))))
			}
			if m := bandText.FindStringSubmatch(fmt.Sprint(i.Current.Channel)); m != nil {
				w.Band = m[1] + " GHz"
			}
			return w
		}
	}
	return Wifi{State: "offline"}
}

func parseMacBattery(raw string) (Check, bool) {
	var d struct {
		Items []struct {
			Health *struct {
				Cycles int    `json:"sppower_battery_cycle_count"`
				Max    string `json:"sppower_battery_health_maximum_capacity"`
			} `json:"sppower_battery_health_info"`
		} `json:"SPPowerDataType"`
	}
	if json.Unmarshal([]byte(raw), &d) != nil {
		return Check{}, false
	}
	for _, i := range d.Items {
		if i.Health == nil {
			continue
		}
		if pct, err := strconv.Atoi(strings.TrimSuffix(i.Health.Max, "%")); err == nil {
			return batteryCheck(pct, i.Health.Cycles), true
		}
	}
	return Check{}, false
}

func parseSoftwareUpdate(out string) (count int, restart bool) {
	for _, l := range strings.Split(out, "\n") {
		if strings.HasPrefix(strings.TrimSpace(l), "* ") {
			count++
		}
		if strings.Contains(l, "Action: restart") || strings.Contains(l, "[restart]") {
			restart = true
		}
	}
	return
}

// parseLpstat reads "lpstat -o" in the C locale:
// HP_LaserJet-12  alex  1024  Mon Dec 21 09:31:00 2026
func parseLpstat(out, user string, now time.Time) []PrintJob {
	var jobs []PrintJob
	sc := bufio.NewScanner(strings.NewReader(out))
	for sc.Scan() {
		f := strings.Fields(sc.Text())
		if len(f) < 8 {
			continue
		}
		i := strings.LastIndex(f[0], "-")
		if i < 1 {
			continue
		}
		j := PrintJob{ID: f[0], Printer: f[0][:i], Mine: f[1] == user}
		stamp := strings.Join(f[len(f)-5:], " ")
		for _, layout := range []string{"Mon Jan 2 15:04:05 2006", "Mon 2 Jan 15:04:05 2006"} {
			if t, err := time.ParseInLocation(layout, stamp, now.Location()); err == nil {
				j.Age = now.Sub(t)
				break
			}
		}
		jobs = append(jobs, j)
	}
	return jobs
}

func parsePausedPrinters(out string) []string {
	var p []string
	for _, l := range strings.Split(out, "\n") {
		f := strings.Fields(l)
		if len(f) > 3 && f[0] == "printer" && f[2] == "disabled" {
			p = append(p, f[1])
		}
	}
	return p
}

var ipsName = regexp.MustCompile(`^(.+?)[-_]\d{4}-\d{2}-\d{2}-\d{6}`)

func crashedApp(file string) string {
	if m := ipsName.FindStringSubmatch(filepath.Base(file)); m != nil {
		return m[1]
	}
	return ""
}

func parseProxy(out string) (string, bool) {
	v := map[string]string{}
	for _, l := range strings.Split(out, "\n") {
		if k, x, ok := strings.Cut(l, " : "); ok {
			v[strings.TrimSpace(k)] = strings.TrimSpace(x)
		}
	}
	if v["HTTPSEnable"] == "1" && v["HTTPSProxy"] != "" {
		port := v["HTTPSPort"]
		if port == "" {
			port = "80"
		}
		return "http://" + v["HTTPSProxy"] + ":" + port, false
	}
	return "", v["ProxyAutoConfigEnable"] == "1" || v["ProxyAutoDiscoveryEnable"] == "1"
}
