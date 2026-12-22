# ZeroWait: self-healing endpoint app

ZeroWait is designed to cut service desk tickets by about 44%. It fixes common laptop problems before users notice them, walks users through the few problems that need them, and opens a pre-filled ticket in any ITSM tool only when both of those fail.

This folder holds the full specification, a clickable prototype, and a [working agent for Windows and macOS](agent/) that you can demo on a real computer. The rollout plan in the spec describes how to take it to a whole company.

## What's here

| Path | What it is |
| --- | --- |
| [`agent/`](agent) | The real agent: live device data, real fixes with undo, requests for IT, and demo controls that cause real, harmless faults |
| [`docs/SPEC.md`](docs/SPEC.md) | The architecture and implementation specification: endpoint agent, remediation rules for all 21 issue types, the outage banner and smart search, early warnings, safety controls, security and patch checks, Wi-Fi and VPN credential expiry, self-help flows, the ITSM connector layer, metrics, privacy, deployment and a phased rollout |
| [`docs/images/`](docs/images) | Architecture, resolution flow and rollout roadmap diagrams |
| [`prototype/index.html`](prototype/index.html) | A clickable prototype of the desktop app in a single file, with no build step |
| [`design/`](design) | The source files for the design canvas the prototype was drawn in |

## Try the prototype

Open `prototype/index.html` in any browser by double-clicking it. Things to try:

- **Search box on Home:** type a problem in plain words ("headset not working", "locked out") and get the matching fix. If no fix fits, Ask IT opens a request with your words already filled in.
- **Outage banner:** a known problem shows at the top. "This affects me too" adds you to the existing incident instead of raising a new ticket. Searching for that problem offers the same.
- **More ways we can help:** five more one-tap fixes (Wi-Fi and VPN, Outlook and Teams, OneDrive and shared drives, meeting audio and video, browser). This list also has authenticator reset for a new or lost phone, access requests for a shared mailbox, folder or group with manager approval, and equipment requests.
- **Live performance (Home):** real-time CPU and RAM bars with a one-minute history, a Normal, Busy or Very busy label, and the app using the most. The prototype simulates the values, because a web page cannot read the device's real CPU or memory. The spec says how the agent reads them on Windows and macOS.
- **Password expiry and Wi-Fi (Home):** a live countdown to password expiry (amber at 7 days or less, tap to change it), and the Wi-Fi network name with signal, band and VPN state (tap to run the Wi-Fi fix). Both are simulated in the prototype. The spec says how the agent reads them.
- **Home:** the device health ring, the weekly "fixed for you" banner, and one-tap tiles
- **Reset password / Unlock account:** three-step guided flows. ZeroWait never sees the password.
- **Fix printer / Free up space:** what the user sees after a silent fix, plus a one-tap rating
- **Get an app:** a self-service catalog that installs apps or requests approval
- **Protection tab:** antivirus, web filter, DLP, EDR, firewall, encryption, OS and app patches, Wi-Fi and VPN certificate expiry, plus early warnings for disk health, battery wear, and Windows, Office and licence expiry. A worn battery can be replaced in one tap.
- **Requests tab / Talk to IT:** a live ticket timeline, plus a short form that raises a new request with device details already attached
- **Activity tab:** every automatic fix, with Undo
- **Settings (gear icon):** quiet hours, staying quiet in meetings, and the Friday summary
- **Right-hand panel:** example notifications and the Friday weekly summary. Their buttons work and stay in sync with the app.

## The 21 issue types it covers

| Self-help | Self-service | Fixed automatically | Early warning |
| --- | --- | --- | --- |
| Password reset, Account locked, Authenticator (MFA) reset | Software install, Access requests, Equipment requests | Printer stuck, Disk full, Laptop slow, Slow boot, Blue screen crash, App keeps crashing, Update needs reboot, Antivirus not running, Service stopped, Wi-Fi and VPN, Outlook and Teams, OneDrive and mapped drives, Audio, webcam and display, Browser problems | Failing disk, worn battery and expiring licences (one early-warning pack) |

Two features cut tickets without fixing anything: the **outage banner**, which links affected users to one open incident, and **smart search**, which sends plain-word problems to the right fix.

## Key design choices

- **Works with any ITSM tool.** The app builds one standard ticket and sends it through a connector interface. ServiceNow, Jira Service Management, Freshservice, Zendesk, BMC Helix and Ivanti are handled by separate adapters.
- **Safe by default.** Every fix is ranked by risk, limited by protected-path lists and rate limits, backed up before it runs, and recorded in a tamper-evident audit log. Each fix type has a kill switch.
- **No credentials touched.** Password reset and unlock verify identity with the company identity provider. ZeroWait never stores or sends a password.
- **Measurable.** The 44% target is measured against a frozen ticket baseline and a 5% control group.

Brand colour: indigo `#4F46E5`. Font: Plus Jakarta Sans.

## Tests

`tests/harness.js` holds 214 functional checks that run inside the page. To run them in Chromium with Playwright installed: `node tests/run_chromium.js`. The same harness was also run in Firefox and WebKit through Selenium.
