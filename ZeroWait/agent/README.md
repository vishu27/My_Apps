# ZeroWait agent

The real ZeroWait app for Windows and macOS. It is one small program with nothing to install. It reads live data from the computer, repairs common problems by itself, and saves a ready-made request for IT when it cannot.

This is a demo build. It is good enough to show on a real computer, and it is not ready to roll out to a whole company. [What is still missing](#not-in-this-build) lists the gaps.

## Run the demo

Get the zip for your computer, or build both with `./build.sh` (needs Go and `zip`).

- **Windows:** unzip it, then double-click `Start demo.cmd` and choose Yes. The administrator rights let ZeroWait stop and start the print service.
- **Mac:** unzip it in Downloads, then run this in Terminal:
  `cd ~/Downloads/ZeroWait-Mac && xattr -dr com.apple.quarantine . && ./zerowait --demo`

The build is not signed yet, so both systems show a warning the first time. The `READ ME FIRST.txt` in each zip says what to choose. **Windows 11 computers with Smart App Control on will not run it at all**, so check that first ([how](#on-a-company-laptop-or-without-administrator-rights)).

Start it with those files to get the demo controls. Opening `zerowait.exe` on its own runs the normal app: a phone-sized window without the controls, where the bell opens your messages.

### A five-minute demo

| Show | Do this | What happens |
| --- | --- | --- |
| Live data | Open the Home screen next to Task Manager or Activity Monitor | CPU, memory, disk and network match |
| A stopped service | Demo controls: **Stop the print service** (Windows) or **Stop a service** (Mac) | ZeroWait notices within about 5 seconds and starts it |
| A full temp folder | **Fill temp with 300 MB** | The old files are set aside. **Undo** brings them back, **Free the space now** deletes them |
| A slow computer | **Start a runaway task** | CPU jumps, then ZeroWait finds the task and stops it |
| Security posture | Protection tab | Antivirus, firewall, encryption, updates and more, read from this computer |
| Handing over to IT | Search for something odd, then **Ask IT** | A request with the device details already filled in |
| Proof | Activity tab, then `zerowait verify-log` | Every change is listed, and the log shows if anyone edited it |

The demo faults are real but harmless. They only use things that ZeroWait made or can start again, and they are cleaned up when you close it. **Show sample outage** is the one simulated item, and it is labelled Sample.

### On a company laptop, or without administrator rights

Ask IT before you run it. ZeroWait makes real changes, and many companies block programs they have not approved.

- **No administrator rights on Windows:** double-click `Start demo (no admin).cmd`. The temp folder, runaway task, live data, protection and requests all work. Stopping the print service does not, so skip that step.
- **"Windows protected your PC" (SmartScreen):** choose More info, then Run anyway. It appears because the build is not signed. If there is no Run anyway button, IT has blocked unknown programs.
- **"Smart App Control blocked an app that may be unsafe":** this computer cannot run the demo. This is not SmartScreen: there is no Run anyway button, and Microsoft offers [no exception for a single app](https://support.microsoft.com/windows/smart-app-control-faq-285ea03d-fa88-4d56-882e-6698afdb7003). Use another computer, or wait for a signed build. Turning Smart App Control off lowers protection for the whole computer, so that is a decision for its owner, or for IT on a company laptop. To check beforehand, open Windows Security, App & browser control, Smart App Control.
- **Blocked by antivirus or "blocked by your administrator":** stop there. Do not turn protection off. Ask IT to allow the file, or use a computer that IT does not manage.
- **Try it before the audience arrives.** Run the whole demo once on the same computer and network.

## What is real today

| Issue | Windows | macOS |
| --- | --- | --- |
| Service stopped | Starts watched services (administrator) | Starts watched launchd jobs |
| Printer stuck | Starts the spooler, cancels your own stuck jobs | Resumes the queue, cancels your own stuck jobs |
| Disk full | Moves temp files older than 7 days to quarantine for 3 days | Same |
| Laptop slow | Shows the busiest app and what to do. It never closes your apps | Same |
| Wi-Fi and VPN | Tests the connection, clears the DNS cache, renews the address (administrator) | Same |
| Antivirus | Reads Defender or another registered product, updates Defender's virus list | Reads XProtect |
| Update needs restart | Finds a pending restart, restarts at the time you pick | Restart at a time you pick, once planned |
| Software install | Installs with winget | Installs with Homebrew, if the Mac has it |
| Password, unlock, authenticator | Opens your sign-in provider's page. ZeroWait sees no secrets | Same |
| OneDrive | Starts it if it stopped | Same |
| Meeting setup, browser | Checks devices, certificates and the clock | Same |
| Crashes, disk and battery health | Finds them and offers to tell IT | Same |

When a value cannot be read, the app says so. It never fills in a made-up one.

## Set your password page

**Reset password** and **Unlock account** open the address in `password_url`. Put a `config.json` next to the program:

```json
{ "password_url": "https://selfservice.example.com/" }
```

Without one, ZeroWait opens Microsoft's page. To ship the same settings in both zips, save the file as `packaging/config.json` before you run `./build.sh`. Git ignores it, so company addresses stay out of the repository.

## Connect a ticket tool

Requests stay on the computer until a tool is connected. Use the same `config.json`, or one in the ZeroWait folder for a single computer (`%LOCALAPPDATA%\ZeroWait` or `~/Library/Application Support/ZeroWait`):

```json
{
  "connector": { "type": "servicenow", "url": "https://yourcompany.service-now.com" },
  "password_url": "https://aka.ms/sspr",
  "watch_services": ["Spooler", "Audiosrv"],
  "check_sites": ["https://intranet.example.com"],
  "disabled_fixes": [],
  "observe": false
}
```

- `servicenow` needs `ZEROWAIT_SERVICENOW_TOKEN`, or `ZEROWAIT_SERVICENOW_USER` and `ZEROWAIT_SERVICENOW_PASSWORD`, as environment variables.
- `webhook` posts JSON to any address, signed with `ZEROWAIT_WEBHOOK_SECRET`. Use it for tools such as Power Automate.
- `observe: true` looks but never changes anything. `disabled_fixes` switches off single fixes.

The ServiceNow and webhook connectors were tested against stand-in servers, not against a live ServiceNow. A new tool needs four short methods: see `Connector` in `internal/agent/tickets.go`.

## Safety

- It deletes nothing straight away. Old temp files wait in quarantine for 3 days.
- It cannot leave the temp folder, follows no links, and skips files in use.
- It never closes your apps, never changes security settings, and never restarts unless you picked the time. A missed restart is dropped.
- An automatic fix runs at most 3 times an hour (20 in demo mode) and pauses for 15 minutes after a failure.
- The window is served only to this computer, and only to the browser that ZeroWait opened.

## Not in this build

- Code signing, an installer, and deployment through Intune or Jamf
- A background service with a separate user window. This build is one program with the rights of whoever starts it. A company rollout needs the split in the [specification](../docs/SPEC.md), because the settings folder belongs to the user.
- The cloud console, telemetry and the 44% measurement
- Password expiry on Mac and for Entra ID accounts, which needs your identity provider
- Fixes for Outlook and Teams, mapped drives, slow boot and drivers. These become requests for IT.

## Develop and test

```
go test ./...                                   # unit tests
go build -o zerowait . && ./zerowait --demo      # run it
node tests/e2e.js ./zerowait chromium shots      # the whole demo in a real browser (needs Playwright)
```

GitHub Actions runs all of this on Windows and macOS machines in Chrome, Firefox and WebKit. Linux works for development only.
