# ZeroWait: self-healing endpoint app

ZeroWait is designed to cut service desk tickets by about 44%. It fixes common laptop problems before users notice them, walks users through the few problems that need them, and opens a pre-filled ticket in any ITSM tool only when both of those fail.

This folder holds the design stage of the app: the full specification and a clickable prototype of the desktop app. The endpoint agent itself has not been built yet. The rollout plan in the spec describes how to build it.

## What's here

| Path | What it is |
| --- | --- |
| [`docs/SPEC.md`](docs/SPEC.md) | The architecture and implementation specification: endpoint agent, remediation rules for all 12 ticket types, safety controls, security and patch checks, Wi-Fi and VPN credential expiry, self-help flows, the ITSM connector layer, metrics, privacy, deployment and a phased rollout |
| [`docs/images/`](docs/images) | Architecture, resolution flow and rollout roadmap diagrams |
| [`prototype/index.html`](prototype/index.html) | A clickable prototype of the desktop app in a single file, with no build step |
| [`design/`](design) | The source files for the design canvas the prototype was drawn in |

## Try the prototype

Open `prototype/index.html` in any browser by double-clicking it. Things to try:

- **Home:** the device health ring, the weekly "fixed for you" banner, and one-tap tiles
- **Reset password / Unlock account:** three-step guided flows. ZeroWait never sees the password.
- **Fix printer / Free up space:** what the user sees after a silent fix, plus a one-tap rating
- **Get an app:** a self-service catalog that installs apps or requests approval
- **Protection tab:** antivirus, web filter, DLP, EDR, firewall, encryption, OS and app patches, and Wi-Fi and VPN certificate expiry
- **Requests tab / Talk to IT:** a live ticket timeline, plus a short form that raises a new request with device details already attached
- **Activity tab:** every automatic fix, with Undo
- **Settings (gear icon):** quiet hours, staying quiet in meetings, and the Friday summary
- **Right-hand panel:** example notifications and the Friday weekly summary. Their buttons work and stay in sync with the app.

## The 12 ticket types it covers

| Self-help | Self-service | Fixed automatically |
| --- | --- | --- |
| Password reset, Account locked | Software install | Printer stuck, Disk full, Laptop slow, Slow boot, Blue screen crash, App keeps crashing, Update needs reboot, Antivirus not running, Service stopped |

## Key design choices

- **Works with any ITSM tool.** The app builds one standard ticket and sends it through a connector interface. ServiceNow, Jira Service Management, Freshservice, Zendesk, BMC Helix and Ivanti are handled by separate adapters.
- **Safe by default.** Every fix is ranked by risk, limited by protected-path lists and rate limits, backed up before it runs, and recorded in a tamper-evident audit log. Each fix type has a kill switch.
- **No credentials touched.** Password reset and unlock verify identity with the company identity provider. ZeroWait never stores or sends a password.
- **Measurable.** The 44% target is measured against a frozen ticket baseline and a 5% control group.

Brand colour: indigo `#4F46E5`. Font: Plus Jakarta Sans.
