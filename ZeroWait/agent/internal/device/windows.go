//go:build windows

package device

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

type win struct {
	mu       sync.Mutex
	prevIdle uint64
	prevAll  uint64
	prevProc map[uint32]uint64
	info     *Info
}

func New() Platform { return &win{prevProc: map[uint32]uint64{}} }

func prepare(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW}
}

func system32(exe string) string {
	dir, err := windows.GetSystemDirectory()
	if err != nil {
		dir = `C:\Windows\System32`
	}
	return filepath.Join(dir, exe)
}

// ps runs one of the fixed scripts in this file. No user input is ever placed in a script.
func ps(ctx context.Context, timeout time.Duration, script string) (string, error) {
	head := "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=New-Object Text.UTF8Encoding $false\n"
	return run(ctx, timeout, system32(`WindowsPowerShell\v1.0\powershell.exe`), "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", head+script)
}

var (
	kernel32         = windows.NewLazySystemDLL("kernel32.dll")
	getSystemTimes   = kernel32.NewProc("GetSystemTimes")
	globalMemory     = kernel32.NewProc("GlobalMemoryStatusEx")
	getTickCount64   = kernel32.NewProc("GetTickCount64")
	wlanapi          = windows.NewLazySystemDLL("wlanapi.dll")
	wlanOpenHandle   = wlanapi.NewProc("WlanOpenHandle")
	wlanCloseHandle  = wlanapi.NewProc("WlanCloseHandle")
	wlanEnum         = wlanapi.NewProc("WlanEnumInterfaces")
	wlanQuery        = wlanapi.NewProc("WlanQueryInterface")
	wlanFree         = wlanapi.NewProc("WlanFreeMemory")
	dnsapi           = windows.NewLazySystemDLL("dnsapi.dll")
	dnsFlushResolver = dnsapi.NewProc("DnsFlushResolverCache")
)

func (w *win) Info(ctx context.Context) Info {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.info != nil {
		return *w.info
	}
	i := Info{OS: "windows", OSName: "Windows", Elevated: windows.GetCurrentProcessToken().IsElevated()}
	i.Hostname, _ = os.Hostname()
	if u, err := user.Current(); err == nil {
		// Without a full name, Windows gives "PC\user" here.
		i.User, i.FullName = u.Username[strings.LastIndex(u.Username, `\`)+1:], u.Name[strings.LastIndex(u.Name, `\`)+1:]
	}
	if k, err := registry.OpenKey(registry.LOCAL_MACHINE, `SOFTWARE\Microsoft\Windows NT\CurrentVersion`, registry.QUERY_VALUE); err == nil {
		name, _, _ := k.GetStringValue("ProductName")
		ver, _, _ := k.GetStringValue("DisplayVersion")
		if windows.RtlGetVersion().BuildNumber >= 22000 {
			name = strings.Replace(name, "Windows 10", "Windows 11", 1) // the registry still says 10 on Windows 11
		}
		i.OSName = strings.TrimSpace(name + " " + ver)
		k.Close()
	}
	if k, err := registry.OpenKey(registry.LOCAL_MACHINE, `HARDWARE\DESCRIPTION\System\BIOS`, registry.QUERY_VALUE); err == nil {
		i.Model, _, _ = k.GetStringValue("SystemProductName")
		k.Close()
	}
	if s, err := ps(ctx, 20*time.Second, "(Get-CimInstance Win32_BIOS).SerialNumber"); err == nil {
		i.Serial = strings.TrimSpace(s)
	}
	w.info = &i
	return i
}

func (w *win) Uptime(context.Context) (time.Duration, error) {
	r, _, _ := getTickCount64.Call()
	return time.Duration(r) * time.Millisecond, nil
}

func ft(f windows.Filetime) uint64 { return uint64(f.HighDateTime)<<32 | uint64(f.LowDateTime) }

func (w *win) Sample(context.Context) (Perf, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	var idle, kernel, usr windows.Filetime
	if r, _, err := getSystemTimes.Call(uintptr(unsafe.Pointer(&idle)), uintptr(unsafe.Pointer(&kernel)), uintptr(unsafe.Pointer(&usr))); r == 0 {
		return Perf{}, err
	}
	var p Perf
	all := ft(kernel) + ft(usr) // kernel time includes idle time
	dAll, dIdle := all-w.prevAll, ft(idle)-w.prevIdle
	first := w.prevAll == 0
	w.prevAll, w.prevIdle = all, ft(idle)
	if !first && dAll > 0 {
		p.CPU = 100 * (1 - float64(dIdle)/float64(dAll))
	}

	mem := struct {
		Length, Load                                                          uint32
		TotalPhys, AvailPhys, TotalPage, AvailPage, TotalVirt, AvailVirt, Ext uint64
	}{}
	mem.Length = uint32(unsafe.Sizeof(mem))
	if r, _, err := globalMemory.Call(uintptr(unsafe.Pointer(&mem))); r == 0 {
		return p, err
	}
	p.RAMTotal, p.RAMUsed = mem.TotalPhys, mem.TotalPhys-mem.AvailPhys

	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return p, nil
	}
	defer windows.CloseHandle(snap)
	var e windows.ProcessEntry32
	e.Size = uint32(unsafe.Sizeof(e))
	next := map[uint32]uint64{}
	for err = windows.Process32First(snap, &e); err == nil; err = windows.Process32Next(snap, &e) {
		if e.ProcessID == 0 {
			continue
		}
		h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, e.ProcessID)
		if err != nil {
			continue
		}
		var c, x, k, u windows.Filetime
		err = windows.GetProcessTimes(h, &c, &x, &k, &u)
		windows.CloseHandle(h)
		if err != nil {
			continue
		}
		t := ft(k) + ft(u)
		next[e.ProcessID] = t
		if prev, ok := w.prevProc[e.ProcessID]; ok && t >= prev && dAll > 0 && !first {
			p.Procs = append(p.Procs, Proc{int(e.ProcessID), friendlyExe(windows.UTF16ToString(e.ExeFile[:])), 100 * float64(t-prev) / float64(dAll)})
		}
	}
	w.prevProc = next
	sort.SliceStable(p.Procs, func(a, b int) bool { return p.Procs[a].CPU > p.Procs[b].CPU })
	return p, nil
}

var exeNames = map[string]string{"msedge": "Microsoft Edge", "chrome": "Google Chrome", "ms-teams": "Microsoft Teams", "teams": "Microsoft Teams", "outlook": "Outlook", "olk": "Outlook", "excel": "Excel", "winword": "Word", "powerpnt": "PowerPoint", "explorer": "File Explorer", "msmpeng": "Microsoft Defender", "searchindexer": "Windows Search", "code": "VS Code"}

func friendlyExe(exe string) string {
	n := strings.TrimSuffix(strings.ToLower(exe), ".exe")
	if v, ok := exeNames[n]; ok {
		return v
	}
	return strings.TrimSuffix(strings.TrimSuffix(exe, ".exe"), ".EXE")
}

func (w *win) Disk() (Disk, error) {
	drive := os.Getenv("SystemDrive")
	if drive == "" {
		drive = "C:"
	}
	p, err := windows.UTF16PtrFromString(drive + `\`)
	if err != nil {
		return Disk{}, err
	}
	var avail, total, free uint64
	err = windows.GetDiskFreeSpaceEx(p, &avail, &total, &free)
	return Disk{Total: total, Free: avail}, err
}

// ---------- network ----------

func (w *win) Wifi(ctx context.Context) Wifi {
	out := wlanState()
	s, err := ps(ctx, 20*time.Second, `@(Get-NetAdapter | Where-Object {$_.Status -eq 'Up'} | ForEach-Object {"$($_.PhysicalMediaType)|$($_.InterfaceDescription)"}) -join [char]10`)
	if err != nil {
		if out.State == "" {
			out.State = "unknown"
		}
		return out
	}
	up := false
	for _, l := range strings.Split(s, "\n") {
		if strings.TrimSpace(l) == "" {
			continue
		}
		if vpnAdapter.MatchString(l) {
			out.VPN = true
		} else {
			up = true
		}
	}
	if out.State == "" {
		out.State = "offline"
		if up {
			out.State = "wired"
		}
	}
	return out
}

var vpnAdapter = regexp.MustCompile(`(?i)vpn|wireguard|wintun|tap-windows|anyconnect|cisco secure client|globalprotect|pangp|fortinet|zscaler|juniper|pulse secure`)

// wlanState asks the Native Wifi API. It returns an empty State when there is no Wi-Fi connection.
func wlanState() Wifi {
	if wlanOpenHandle.Find() != nil {
		return Wifi{}
	}
	var ver uint32
	var h windows.Handle
	if r, _, _ := wlanOpenHandle.Call(2, 0, uintptr(unsafe.Pointer(&ver)), uintptr(unsafe.Pointer(&h))); r != 0 {
		return Wifi{}
	}
	defer wlanCloseHandle.Call(uintptr(h), 0)
	type iface struct {
		GUID  windows.GUID
		Desc  [256]uint16
		State uint32
	}
	type ifaceList struct {
		N, Index uint32
		Items    [64]iface
	}
	var list *ifaceList
	if r, _, _ := wlanEnum.Call(uintptr(h), 0, uintptr(unsafe.Pointer(&list))); r != 0 || list == nil {
		return Wifi{}
	}
	defer wlanFree.Call(uintptr(unsafe.Pointer(list)))
	type attrs struct {
		State, Mode uint32
		Profile     [256]uint16
		SSIDLen     uint32
		SSID        [32]byte
		BSSType     uint32
		BSSID       [6]byte
		_           [2]byte
		Phy, PhyIdx uint32
		Quality     uint32
	}
	for n := uint32(0); n < list.N && n < 64; n++ {
		it := (*iface)(unsafe.Add(unsafe.Pointer(&list.Items), uintptr(n)*unsafe.Sizeof(iface{})))
		if it.State != 1 { // wlan_interface_state_connected
			continue
		}
		var size uint32
		var a *attrs
		r, _, _ := wlanQuery.Call(uintptr(h), uintptr(unsafe.Pointer(&it.GUID)), 7, 0, uintptr(unsafe.Pointer(&size)), uintptr(unsafe.Pointer(&a)), 0)
		if r != 0 || a == nil {
			return Wifi{State: "wifi", NameBlocked: windows.Errno(r) == windows.ERROR_ACCESS_DENIED}
		}
		out := Wifi{State: "wifi", SSID: string(a.SSID[:min(a.SSIDLen, 32)]), Signal: signalBars(int(a.Quality))}
		wlanFree.Call(uintptr(unsafe.Pointer(a)))
		return out
	}
	return Wifi{}
}

func (w *win) SystemProxy(context.Context) (string, bool) {
	k, err := registry.OpenKey(registry.CURRENT_USER, `Software\Microsoft\Windows\CurrentVersion\Internet Settings`, registry.QUERY_VALUE)
	if err != nil {
		return "", false
	}
	defer k.Close()
	if on, _, _ := k.GetIntegerValue("ProxyEnable"); on == 1 {
		s, _, _ := k.GetStringValue("ProxyServer")
		for _, part := range strings.Split(s, ";") {
			if v, ok := strings.CutPrefix(part, "https="); ok {
				return "http://" + v, false
			}
		}
		if s != "" && !strings.Contains(s, "=") {
			return "http://" + strings.TrimPrefix(s, "http://"), false
		}
	}
	pac, _, _ := k.GetStringValue("AutoConfigURL")
	return "", pac != ""
}

func (w *win) FlushDNS(context.Context) error {
	if r, _, _ := dnsFlushResolver.Call(); r == 0 {
		return errors.New("Windows refused to clear the name lookup cache")
	}
	return nil
}

func (w *win) RenewNetwork(ctx context.Context) error {
	if !windows.GetCurrentProcessToken().IsElevated() {
		return ErrNeedsAdmin
	}
	_, err := run(ctx, 45*time.Second, system32("ipconfig.exe"), "/renew")
	return err
}

// ---------- services ----------

func openService(name string, access uint32) (windows.Handle, func(), error) {
	m, err := windows.OpenSCManager(nil, nil, windows.SC_MANAGER_CONNECT)
	if err != nil {
		return 0, nil, err
	}
	p, err := windows.UTF16PtrFromString(name)
	if err != nil {
		windows.CloseServiceHandle(m)
		return 0, nil, err
	}
	s, err := windows.OpenService(m, p, access)
	if err != nil {
		windows.CloseServiceHandle(m)
		if errors.Is(err, windows.ERROR_ACCESS_DENIED) {
			err = ErrNeedsAdmin
		}
		return 0, nil, err
	}
	return s, func() { windows.CloseServiceHandle(s); windows.CloseServiceHandle(m) }, nil
}

func (w *win) Service(_ context.Context, name string) (Service, error) {
	out := Service{Name: name, Label: name}
	h, done, err := openService(name, windows.SERVICE_QUERY_STATUS|windows.SERVICE_QUERY_CONFIG)
	if errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
		return out, nil
	}
	if err != nil {
		return out, err
	}
	defer done()
	var st windows.SERVICE_STATUS
	if err := windows.QueryServiceStatus(h, &st); err != nil {
		return out, err
	}
	out.Found, out.Running = true, st.CurrentState == windows.SERVICE_RUNNING || st.CurrentState == windows.SERVICE_START_PENDING
	var need uint32
	_ = windows.QueryServiceConfig(h, nil, 0, &need)
	if need > 0 {
		buf := make([]byte, need)
		cfg := (*windows.QUERY_SERVICE_CONFIG)(unsafe.Pointer(&buf[0]))
		if windows.QueryServiceConfig(h, cfg, need, &need) == nil {
			out.Auto = cfg.StartType == windows.SERVICE_AUTO_START
			out.Label = windows.UTF16PtrToString(cfg.DisplayName)
		}
	}
	return out, nil
}

func waitService(ctx context.Context, h windows.Handle, want uint32) error {
	for i := 0; i < 60; i++ {
		var st windows.SERVICE_STATUS
		if err := windows.QueryServiceStatus(h, &st); err != nil {
			return err
		}
		if st.CurrentState == want {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(250 * time.Millisecond):
		}
	}
	return errors.New("the service did not respond within 15 seconds")
}

func (w *win) StartService(ctx context.Context, name string) error {
	h, done, err := openService(name, windows.SERVICE_QUERY_STATUS|windows.SERVICE_START)
	if err != nil {
		return err
	}
	defer done()
	if err := windows.StartService(h, 0, nil); err != nil && !errors.Is(err, windows.ERROR_SERVICE_ALREADY_RUNNING) {
		return err
	}
	return waitService(ctx, h, windows.SERVICE_RUNNING)
}

func stopService(ctx context.Context, name string) error {
	h, done, err := openService(name, windows.SERVICE_QUERY_STATUS|windows.SERVICE_STOP)
	if err != nil {
		return err
	}
	defer done()
	var st windows.SERVICE_STATUS
	if err := windows.ControlService(h, windows.SERVICE_CONTROL_STOP, &st); err != nil && !errors.Is(err, windows.ERROR_SERVICE_NOT_ACTIVE) {
		return err
	}
	return waitService(ctx, h, windows.SERVICE_STOPPED)
}

func (w *win) RestartService(ctx context.Context, name string) error {
	if err := stopService(ctx, name); err != nil {
		return err
	}
	return w.StartService(ctx, name)
}

func (w *win) PrintService() string { return "Spooler" }

func (w *win) Print(ctx context.Context) (PrintState, error) {
	var st PrintState
	s, err := w.Service(ctx, "Spooler")
	if err != nil {
		return st, err
	}
	st.ServiceRunning = s.Running || !s.Found
	if !s.Running {
		return st, nil
	}
	raw, err := ps(ctx, 25*time.Second, `ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_PrintJob | ForEach-Object {@{id="$($_.JobId)";printer=($_.Name -replace ',\s*\d+$','');owner="$($_.Owner)";age=[double]((Get-Date)-$_.TimeSubmitted).TotalSeconds}})`)
	if err != nil {
		return st, err
	}
	var jobs []struct {
		ID, Printer, Owner string
		Age                float64
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(raw)), &jobs); err != nil {
		return st, err
	}
	me := w.Info(ctx).User
	for _, j := range jobs {
		st.Jobs = append(st.Jobs, PrintJob{ID: j.ID, Printer: j.Printer, Mine: strings.EqualFold(j.Owner, me), Age: time.Duration(j.Age * float64(time.Second))})
	}
	return st, nil
}

var digits = regexp.MustCompile(`^\d+$`)

func (w *win) CancelJob(ctx context.Context, j PrintJob) error {
	if !digits.MatchString(j.ID) || !j.Mine {
		return errors.New("only your own print jobs can be cancelled")
	}
	// The printer name travels in an environment variable, never inside the script.
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, system32(`WindowsPowerShell\v1.0\powershell.exe`), "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; Remove-PrintJob -PrinterName $env:ZW_PRINTER -ID ([int]$env:ZW_JOB)")
	prepare(cmd)
	cmd.Env = append(os.Environ(), "ZW_PRINTER="+j.Printer, "ZW_JOB="+j.ID)
	return cmd.Run()
}

func (w *win) ResumePrinter(context.Context, string) error { return ErrUnsupported }

// ---------- security and health ----------

func (w *win) Posture(ctx context.Context) []Check {
	names := "'" + strings.Join(allWinProducts(), "','") + "'"
	raw, err := ps(ctx, 100*time.Second, `$r=@{}
try{$m=Get-MpComputerStatus;$r.defender=@{service=[bool]$m.AMServiceEnabled;rtp=[bool]$m.RealTimeProtectionEnabled;tamper=[bool]$m.IsTamperProtected;sigAge=[double]$m.AntivirusSignatureAge;mode="$($m.AMRunningMode)"}}catch{}
try{$r.av=@(Get-CimInstance -Namespace root/SecurityCenter2 -ClassName AntiVirusProduct|ForEach-Object{@{name="$($_.displayName)";state=[int]$_.productState}})}catch{}
try{$r.firewall=@(Get-NetFirewallProfile|ForEach-Object{@{name="$($_.Name)";on=("$($_.Enabled)" -eq 'True')}})}catch{}
try{$b=(New-Object -ComObject Shell.Application).NameSpace($env:SystemDrive).Self.ExtendedProperty('System.Volume.BitLockerProtection');if($null -ne $b){$r.bitlocker=[int]$b}}catch{}
$r.services=@{}
foreach($n in @(`+names+`)){$s=Get-Service -Name $n -ErrorAction SilentlyContinue;if($s){$r.services[$n]=("$($s.Status)" -eq 'Running')}}
try{$r.certs=@(Get-ChildItem Cert:\CurrentUser\My,Cert:\LocalMachine\My -ErrorAction SilentlyContinue|Where-Object{$_.EnhancedKeyUsageList.ObjectId -contains '1.3.6.1.5.5.7.3.2' -and $_.Subject -ne $_.Issuer}|ForEach-Object{@{days=[double]($_.NotAfter-(Get-Date)).TotalDays}})}catch{}
try{$q=(New-Object -ComObject Microsoft.Update.Session).CreateUpdateSearcher();$q.Online=$false;$x=$q.Search("IsInstalled=0 and IsHidden=0 and Type='Software'").Updates;$r.updates=@{count=[int]$x.Count;names=@($x|ForEach-Object{"$($_.Title)"})}}catch{}
try{$h=Get-HotFix|Where-Object{$_.InstalledOn}|Sort-Object InstalledOn|Select-Object -Last 1;if($h){$r.lastPatchDays=[double][math]::Floor(((Get-Date)-$h.InstalledOn).TotalDays)}}catch{}
ConvertTo-Json -Depth 5 -Compress -InputObject $r`)
	if err == nil {
		var checks []Check
		if checks, err = parseWinPosture(raw); err == nil {
			return append(checks, secureBoot())
		}
	}
	return []Check{{"security", "Security checks", "Windows did not answer: " + err.Error(), Unknown, "Unknown"}, secureBoot()}
}

func secureBoot() Check {
	c := Check{"platform", "Secure Boot", "Windows did not report it", Unknown, "Unknown"}
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Control\SecureBoot\State`, registry.QUERY_VALUE)
	if err != nil {
		return c
	}
	defer k.Close()
	if v, _, err := k.GetIntegerValue("UEFISecureBootEnabled"); err == nil {
		if v == 1 {
			return Check{"platform", "Secure Boot", "Only trusted software starts this PC", OK, "On"}
		}
		return Check{"platform", "Secure Boot", "Secure Boot is off", Warn, "Off"}
	}
	return c
}

func (w *win) Health(ctx context.Context) []Check {
	raw, _ := ps(ctx, 60*time.Second, `$r=@{}
try{$r.disks=@(Get-PhysicalDisk|ForEach-Object{@{name="$($_.FriendlyName)";health="$($_.HealthStatus)"}})}catch{}
try{$l=Get-CimInstance SoftwareLicensingProduct -Filter "ApplicationID='55c92734-d682-4d71-983e-d6ec3f16059f' AND PartialProductKey IS NOT NULL"|Select-Object -First 1;if($l){$r.license=[int]$l.LicenseStatus}}catch{}
ConvertTo-Json -Depth 4 -Compress -InputObject $r`)
	checks := parseWinHealth(raw)
	bat := Check{"battery", "Battery health", "This device has no battery", Unknown, "None"}
	if dir, err := os.MkdirTemp("", "zerowait-battery-"); err == nil {
		f := filepath.Join(dir, "battery.xml")
		if _, err := run(ctx, 20*time.Second, system32("powercfg.exe"), "/batteryreport", "/xml", "/output", f); err == nil {
			if b, err := os.ReadFile(f); err == nil {
				if c, ok := parseBatteryReport(b); ok {
					bat = c
				}
			}
		}
		os.RemoveAll(dir)
	}
	return append([]Check{checks[0], bat}, checks[1:]...)
}

func (w *win) Meeting(ctx context.Context) []Check {
	raw, err := ps(ctx, 25*time.Second, `$r=@{audio=@();camera=@()}
$r.audio=@(Get-PnpDevice -PresentOnly -Class AudioEndpoint -ErrorAction SilentlyContinue|ForEach-Object{@{name="$($_.FriendlyName)";ok=("$($_.Status)" -eq 'OK');mic=("$($_.InstanceId)" -like '*{0.0.1.*')}})
$r.camera=@(Get-PnpDevice -PresentOnly -Class Camera,Image -ErrorAction SilentlyContinue|ForEach-Object{@{name="$($_.FriendlyName)";ok=("$($_.Status)" -eq 'OK')}})
ConvertTo-Json -Depth 4 -Compress -InputObject $r`)
	type dev struct {
		Name    string
		OK, Mic bool
	}
	var d struct{ Audio, Camera []dev }
	if err != nil || json.Unmarshal([]byte(strings.TrimSpace(raw)), &d) != nil {
		return []Check{{"av", "Sound and camera", "Windows did not report them", Unknown, "Unknown"}}
	}
	var mics, speakers []dev
	for _, a := range d.Audio {
		if a.Mic {
			mics = append(mics, a)
		} else {
			speakers = append(speakers, a)
		}
	}
	one := func(id, name string, list []dev) Check {
		for _, x := range list {
			if x.OK {
				return Check{id, name, x.Name, OK, "Ready"}
			}
		}
		if len(list) > 0 {
			return Check{id, name, list[0].Name + " reports a problem", Bad, "Problem"}
		}
		return Check{id, name, "None connected", Warn, "Not found"}
	}
	return []Check{one("mic", "Microphone", mics), one("speaker", "Speakers", speakers), one("camera", "Camera", d.Camera)}
}

func (w *win) Crashes(ctx context.Context) Crashes {
	raw, err := ps(ctx, 40*time.Second, `$r=@{system=0;note='';apps=@{};bad=$false}
function Get-Log($f){try{@(Get-WinEvent -FilterHashtable $f)}catch{if($_.FullyQualifiedErrorId -notlike 'NoMatchingEventsFound*'){$r.bad=$true};@()}}
$s=@(Get-Log @{LogName='System';ProviderName='Microsoft-Windows-WER-SystemErrorReporting';Id=1001;StartTime=(Get-Date).AddDays(-7)})
$r.system=$s.Count;if($s.Count){$r.note="$($s[0].Properties[0].Value)"}
foreach($e in (Get-Log @{LogName='Application';ProviderName='Application Error';Id=1000;StartTime=(Get-Date).AddDays(-1)})){$n="$($e.Properties[0].Value)";if($n){$r.apps[$n]=1+[int]$r.apps[$n]}}
ConvertTo-Json -Depth 4 -Compress -InputObject $r`)
	var d struct {
		System int
		Note   string
		Apps   map[string]int
		Bad    bool
	}
	if err != nil || json.Unmarshal([]byte(strings.TrimSpace(raw)), &d) != nil {
		return Crashes{Unreadable: true}
	}
	return Crashes{System: d.System, SystemNote: d.Note, Apps: d.Apps, Unreadable: d.Bad}
}

func (w *win) Reboot(context.Context) Reboot {
	for _, p := range []struct{ key, why string }{
		{`SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired`, "Windows Update"},
		{`SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending`, "a Windows component"},
	} {
		if k, err := registry.OpenKey(registry.LOCAL_MACHINE, p.key, registry.QUERY_VALUE); err == nil {
			k.Close()
			return Reboot{true, p.why}
		}
	}
	return Reboot{}
}

func (w *win) Password(ctx context.Context) Password {
	raw, err := ps(ctx, 30*time.Second, `$r=@{known=$false;never=$false;expires='';source=''}
try{
 if((Get-CimInstance Win32_ComputerSystem).PartOfDomain -and $env:USERDNSDOMAIN){
  $s=[adsisearcher]"(&(objectClass=user)(sAMAccountName=$env:USERNAME))";[void]$s.PropertiesToLoad.Add('msds-userpasswordexpirytimecomputed')
  $v=[int64]$s.FindOne().Properties['msds-userpasswordexpirytimecomputed'][0];$r.known=$true;$r.source='Active Directory'
  if($v -le 0 -or $v -eq [int64]::MaxValue){$r.never=$true}else{$r.expires=[DateTime]::FromFileTimeUtc($v).ToString('o')}
 }else{
  $u=Get-LocalUser -Name $env:USERNAME;$r.known=$true;$r.source='this PC'
  if($u.PasswordExpires){$r.expires=$u.PasswordExpires.ToUniversalTime().ToString('o')}else{$r.never=$true}
 }}catch{}
ConvertTo-Json -Compress -InputObject $r`)
	var d struct {
		Known, Never    bool
		Expires, Source string
	}
	if err != nil || json.Unmarshal([]byte(strings.TrimSpace(raw)), &d) != nil {
		return Password{}
	}
	p := Password{Known: d.Known, Never: d.Never, Source: d.Source}
	if d.Expires != "" {
		if p.Expires, err = time.Parse(time.RFC3339Nano, d.Expires); err != nil {
			return Password{}
		}
	}
	return p
}

func (w *win) UpdateAntivirus(ctx context.Context) error {
	exe := filepath.Join(os.Getenv("ProgramFiles"), "Windows Defender", "MpCmdRun.exe")
	if _, err := os.Stat(exe); err != nil {
		return ErrUnsupported
	}
	_, err := run(ctx, 4*time.Minute, exe, "-SignatureUpdate")
	return err
}

// ---------- apps ----------

func oneDriveExe() string {
	for _, base := range []string{filepath.Join(os.Getenv("LOCALAPPDATA"), "Microsoft"), os.Getenv("ProgramFiles")} {
		p := filepath.Join(base, map[bool]string{true: "OneDrive", false: "Microsoft OneDrive"}[strings.HasSuffix(base, "Microsoft")], "OneDrive.exe")
		if _, err := os.Stat(p); err == nil {
			return p
		}
	}
	return ""
}

func (w *win) OneDrive(ctx context.Context) (bool, bool) {
	if oneDriveExe() == "" {
		return false, false
	}
	out, err := run(ctx, 15*time.Second, system32("tasklist.exe"), "/FI", "IMAGENAME eq OneDrive.exe", "/NH", "/FO", "CSV")
	return true, err == nil && strings.Contains(strings.ToLower(out), "onedrive.exe")
}

func (w *win) StartOneDrive(context.Context) error {
	if windows.GetCurrentProcessToken().IsElevated() {
		// OneDrive refuses to run as administrator. Explorer starts it with the user's normal rights.
		return exec.Command(filepath.Join(os.Getenv("SystemRoot"), "explorer.exe"), oneDriveExe()).Start()
	}
	return exec.Command(oneDriveExe(), "/background").Start()
}

func (w *win) TempDirs() []string { return []string{os.TempDir()} }

func (w *win) StateDir() (string, error) {
	d, err := os.UserCacheDir() // %LOCALAPPDATA%
	return filepath.Join(d, "ZeroWait"), err
}

// Restart asks apps to close and does not force them, so unsaved work can still stop it.
func (w *win) Restart(ctx context.Context) error {
	_, err := run(ctx, 20*time.Second, system32("shutdown.exe"), "/r", "/t", "0")
	return err
}

func (w *win) OpenURL(url string) error {
	return exec.Command(system32("rundll32.exe"), "url.dll,FileProtocolHandler", url).Start()
}

func (w *win) OpenApp(url string, width int) error {
	for _, base := range []string{os.Getenv("ProgramFiles(x86)"), os.Getenv("ProgramFiles")} {
		for _, rel := range []string{`Microsoft\Edge\Application\msedge.exe`, `Google\Chrome\Application\chrome.exe`} {
			if exe := filepath.Join(base, rel); base != "" {
				if _, err := os.Stat(exe); err == nil {
					return exec.Command(exe, "--app="+url, fmt.Sprintf("--window-size=%d,900", width)).Start()
				}
			}
		}
	}
	return w.OpenURL(url)
}

func (w *win) PackageID(winget, _ string) string {
	if _, err := exec.LookPath("winget"); err != nil {
		return ""
	}
	return winget
}

func (w *win) Installed(ctx context.Context, id string) bool {
	_, err := run(ctx, 60*time.Second, "winget", "list", "--id", id, "-e", "--accept-source-agreements", "--disable-interactivity")
	return err == nil
}

func (w *win) Install(ctx context.Context, id string) error {
	_, err := run(ctx, 10*time.Minute, "winget", "install", "--id", id, "-e", "--source", "winget", "--silent", "--accept-package-agreements", "--accept-source-agreements", "--disable-interactivity")
	return err
}

// ---------- demo ----------

// On Windows the demo uses the real print service, because creating a service needs an installer.
func (w *win) DemoService() (string, string)             { return "Spooler", "Print Spooler" }
func (w *win) DemoPrepare(context.Context, string) error { return nil }
func (w *win) DemoStopService(ctx context.Context) error { return stopService(ctx, "Spooler") }
func (w *win) DemoCleanup(ctx context.Context) {
	// Never leave the print service stopped after a demo.
	if s, err := w.Service(ctx, "Spooler"); err == nil && s.Found && s.Auto && !s.Running {
		_ = w.StartService(ctx, "Spooler")
	}
}
