# ZeroWait: self-repair endpoint app specification

December 21, 2026

ZeroWait is a lightweight endpoint agent plus a small cloud control plane that fixes nine of the twelve recurring ticket types silently, walks users through the other three (password reset, account unlock and software requests) in three clicks or fewer, and opens a fully pre-populated ticket in whatever ITSM tool you run only when both fail.

## Summary and assumptions

The 44% target is reachable if the twelve catalog issues make up at least 55% of current ticket volume and ZeroWait resolves 80% of those without a human (0.55 × 0.80 = 0.44). The first job of the pilot is to confirm the first number from your own ticket history; the metrics model in this spec then proves the second.

The design rests on four principles:

- **Detect before the user notices.** Every auto-fixed issue has a health probe that runs on a schedule or on an OS event, so most fixes happen before anyone would have opened a ticket.
- **Smallest safe action first.** Each remediation is a ladder of steps from least to most invasive; the agent stops at the first step that clears the probe.
- **Every action is explainable.** Each step writes a signed, append-only audit record (what was seen, what was done, what changed, how to undo it).
- **The core never knows which ITSM tool it talks to.** Tickets go through a canonical ticket model and a connector interface; vendor details live only in adapters.

### Assumptions made where details were not given

| Area | Assumption | Why it matters |
| --- | --- | --- |
| Fleet | About 1,500 to 5,000 endpoints, roughly 80% Windows 10 22H2 / Windows 11 and 20% macOS 13 or later, corporate-owned | Sets agent footprint, OS APIs and rollout ring sizes |
| Management | Devices are enrolled in an MDM/UEM (Microsoft Intune for Windows, Intune or Jamf Pro for macOS) | Used to deploy the agent, push config profiles and grant macOS privacy permissions |
| Identity | Microsoft Entra ID is the identity provider, with hybrid on-prem Active Directory for some accounts; Okta is supported through the same abstraction | Drives password reset and unlock flows |
| ITSM | ServiceNow is the primary target; Jira Service Management, Freshservice and Zendesk adapters are specified to prove the abstraction | Only one adapter is needed at launch |
| Antivirus | Microsoft Defender for Endpoint on Windows; a third-party EDR on macOS via a vendor plug-in | Antivirus remediation must never fight the EDR |
| Patching | Windows Update for Business / Intune update rings, and macOS software updates via MDM | ZeroWait handles the reboot, not the patch itself |
| Software catalog | Intune Company Portal / Jamf Self Service already exist, or the agent installs from an approved package repository | Self-service installs reuse an approved catalog |
| Users | Standard users without local admin rights | Agent runs privileged work in a system service, never in the user session |
| Baseline | At least 6 months of ticket history can be exported from the ITSM tool | Needed to measure the 44% reduction honestly |

Each assumption can be swapped without changing the architecture: the identity, ITSM, antivirus and software-catalog dependencies all sit behind plug-in interfaces.

## Issue catalog and tier mapping

Nine issues are fixed silently on the device, two credential issues and one request type go through guided self-help, and every one of the twelve falls back to a pre-populated ticket. Blue screen crash is the one auto-fixed item where the agent can only reduce recurrence, not undo the crash, so it is scoped as “auto-recover and prevent”.

| # | Issue | Tier | Trigger | What “resolved” means |
| --- | --- | --- | --- | --- |
| 1 | Password reset | Guided self-help | User opens the app or the sign-in screen link | New password set at the IdP and cached credential refreshed on the device |
| 2 | Account locked | Guided self-help | IdP lockout event or user request | Account unlocked after identity verification; lockout source identified |
| 3 | Printer stuck | Self-Repair | Spooler job age, spooler stopped, printer offline event | Queue clear, spooler running, test page or next job prints |
| 4 | Disk full | Self-Repair | System volume below 10% or 15 GB free | Free space above 20% without touching user data |
| 5 | Laptop slow | Self-Repair | Sustained CPU, memory or disk pressure for 10 minutes | Pressure below threshold, cause recorded |
| 6 | Slow boot | Self-Repair | Boot-to-desktop over 90 seconds on two consecutive boots | Boot time back under baseline for that model |
| 7 | Blue screen crash | Self-Repair (recover and prevent) | Unexpected shutdown or new crash dump | Known-cause fix applied, no repeat crash in 7 days |
| 8 | App keeps crashing | Self-Repair | Same app faults 3 or more times in 24 hours | App runs 24 hours without a fault |
| 9 | Software install | Self-service | User request in the app | Approved package installed and verified |
| 10 | Update needs reboot | Self-Repair | Pending-reboot flag older than 24 hours | Reboot completed within the user’s chosen window |
| 11 | Antivirus not running | Self-Repair | AV service stopped, real-time protection off, or signatures older than 3 days | Protection on and signatures current |
| 12 | Service stopped | Self-Repair | A watched service is stopped but set to start automatically | Service running and stable for 15 minutes |

Anything outside this catalog (hardware faults, network outages, access requests, line-of-business bugs) goes straight to the ticket fallback with diagnostics attached. New issue types are added as remediation packs without changing the agent.

## Solution architecture

ZeroWait has three layers: an on-device agent that detects and fixes, a cloud control plane that holds policy, audit and metrics, and a connector hub that is the only part that talks to ITSM and identity vendors.

![Architecture: device, ZeroWait cloud and existing tools](images/architecture.png)

On the device\
ZeroWait cloud\
Your existing tools\
zw-tray · User session, no rights\
zw-agent · SYSTEM or root service\
Remediation packs · Signed, one per issue\
Self-help portal · Reset, unlock, app requests\
Control plane API · Policy, packs, audit intake\
Admin console · Rings, approvals, search\
Identity broker · Holds no passwords\
Connector hub · Canonical ticket, adapters\
Metrics store · Baseline and dashboards\
Identity provider · Entra ID, Okta, AD\
ITSM tool · ServiceNow, JSM, more

The device talks only to the ZeroWait cloud over mutual TLS; vendor-specific code lives only in the connector hub’s adapters and the identity broker. MDM deploys the agent and its permissions, and audit events also stream to your SIEM.

| Component | Runs where | Responsibility |
| --- | --- | --- |
| Agent service (zw-agent) | Device, as SYSTEM (Windows service) or root (macOS LaunchDaemon) | Probes, remediation engine, local audit log, policy cache, offline queue |
| User helper (zw-tray) | Device, in the user session, no privileges | Tray or menu bar icon, notifications, self-help screens, consent prompts |
| Remediation packs | Device, signed bundles loaded by the agent | One pack per catalog issue: probes, action ladder, rollback, success check |
| Control plane API | Cloud, in a region you choose | Device registry, policy and pack distribution, audit ingestion, kill switch |
| Self-help portal | Cloud, also embedded in zw-tray | Password reset, unlock and software request flows, reachable from a phone when the laptop is locked |
| Identity broker | Cloud | Talks to Entra ID, Okta or AD for verification, reset and unlock; holds no passwords |
| Connector hub | Cloud | Canonical ticket model, adapter runtime, retry queue, status sync |
| Metrics store | Cloud warehouse plus dashboards | Event stream, ticket baseline, deflection and reduction reports |
| Admin console | Cloud web app | Policy editing, rings, pack approval, audit search, dashboards |

The agent works fully offline: it keeps fixing and queues audit records and ticket requests until it reaches the control plane again. The control plane never pushes arbitrary commands or scripts; it only distributes signed policy and signed remediation packs, so a compromised console cannot run code on endpoints.

Suggested stack: the agent in Go (one codebase, native service on both OSes, small static binary of about 15 MB); OS-specific actions in thin native modules (PowerShell and WMI/CIM on Windows, Swift and shell on macOS) invoked only through the pack runtime; the control plane and connector hub as containerised services behind an API gateway, with a message queue (for example Azure Service Bus or Amazon SQS) between ingestion, connectors and metrics.

## Endpoint agent

The agent is a single privileged service plus an unprivileged user helper; every issue is handled by the same detect, decide, act, verify, record loop, so a new issue type is a new pack, not new agent code.

![Resolution flow: self-heal, self-help, ticket](images/resolution-flow.png)

Issue detected\
Auto-fix ladder\
Probe clears?\
Resolved and logged\
Guided self-help\
Pre-filled ticket\
yes\
no, user step offered\
password, unlock, app request\
out of scope\
fixed\
fails or declined

Credential issues and app requests go straight to guided self-help; when a pack has no user step, a failed auto-fix goes straight to a pre-filled ticket.

### Processes and privilege split

- **zw-agent** runs as SYSTEM on Windows and as a root LaunchDaemon on macOS. It is the only process allowed to change the system. It exposes a local IPC channel (a named pipe on Windows, a Unix domain socket on macOS) that accepts a fixed set of typed requests from zw-tray, authenticated by the caller’s code signature and session ID.
- **zw-tray** runs in each user session with the user’s rights. It shows notifications, self-help screens and consent prompts. It cannot ask the agent to run arbitrary commands, only to start a named pack or answer a prompt.
- **zw-updater** is a small watchdog that restarts the agent if it stops and installs signed agent updates from the control plane.

### The resolution loop

1. **Detect.** Probes run on three triggers: OS events (Windows Event Log subscriptions, macOS Unified Logging and launchd notifications), schedules (every 5 to 60 minutes per probe), and user requests from the tray. Probes are read-only.
2. **Decide.** The policy engine checks the pack’s preconditions: is the pack enabled for this device’s ring, is the device on battery below 20%, is the user presenting (screen sharing or full-screen app), has this pack already run its maximum attempts today, and does the action need consent.
3. **Act.** The engine runs the pack’s action ladder one step at a time, least invasive first. Before each step it takes the snapshot the step declares (service state, registry or plist values, file list) so the step can be undone.
4. **Verify.** After each step the pack’s success check reruns the original probe. If it passes, the loop stops; if not, the next step runs. If the ladder is exhausted, the loop escalates.
5. **Record.** Every step writes an audit record (see Safety controls). Outcomes are sent to the control plane as telemetry events.
6. **Escalate.** A failed or out-of-policy issue goes to self-help if the pack defines a user-facing step, otherwise straight to the connector hub as a ticket request carrying the diagnostic bundle.

### Remediation pack format

A pack is a signed, versioned bundle with a manifest and OS-specific scripts. The manifest is declarative so that reviewers can see exactly what a pack may do.

```yaml
id: printer-stuck
version: 1.4.0
platforms: [windows, macos]
probes:
  - id: stale-job
    every: 10m
    on_events: [PrintService/Operational:372]
    condition: oldest_job_age > 15m or spooler_state != running
ladder:
  - id: restart-spooler
    risk: low
    snapshot: [service:Spooler]
    rollback: restore-service-state
  - id: clear-stale-jobs
    risk: medium
    scope: jobs older than 15m owned by the current user
    consent: notify
  - id: reinstall-queue
    risk: medium
    consent: ask
success: stale-job == false
max_attempts_per_day: 3
escalate: ticket
ticket_category: Hardware > Printing
```

### Footprint and performance budget

| Resource | Budget |
| --- | --- |
| Idle CPU | Under 0.5% averaged over 1 hour |
| Peak CPU during a remediation | Under 10% of one core, throttled when the user is active |
| Memory | Under 60 MB resident for agent plus tray |
| Disk | Under 150 MB including 30 days of local audit log |
| Network | Under 2 MB per device per day, batched |

Heavy work (disk cleanup, index rebuilds) runs only when the device is idle, on AC power, and outside the user’s active hours unless the user starts it.

## Remediation rules for the twelve issues

Each issue has a probe, an action ladder that runs least invasive first, guardrails, and an escalation rule; the risk level on each step decides whether it runs silently, notifies the user, or asks first (see Safety controls). Steps marked (W) are Windows-only and (M) macOS-only.

### 1. Password reset (self-help)

- **Detect:** user clicks “Forgot password” on the sign-in screen link, in zw-tray, or on the portal from a phone. Also a proactive nudge 14, 7 and 1 days before expiry.
- **Flow:** verify identity with the IdP (MFA push or passkey, with a fallback of two methods), user sets a new password in the IdP-hosted page, the agent then refreshes cached credentials: Windows triggers a line-of-sight check to AD or Entra sign-in; macOS updates the local account through Platform SSO or prompts Keychain password sync.
- **Guardrails:** the agent and ZeroWait never see the password; policy and complexity checks are the IdP’s.
- **Escalate:** verification fails twice, the account is privileged (admin or service accounts are excluded), or the user has no registered MFA method.

### 2. Account locked (self-help)

- **Detect:** IdP lockout event (Entra sign-in logs or AD event 4740 via the identity broker), or the user selecting “I’m locked out”.
- **Flow:** verify identity as above, unlock through the IdP API, then find the lockout source: the agent lists stale saved credentials (Windows Credential Manager, macOS Keychain entries for corporate domains, mapped drives, mobile mail profiles reported by the IdP) and offers to remove them in one click.
- **Guardrails:** unlock is rate-limited to 3 per user per 24 hours; a fourth lockout or lockouts from unknown IPs raise a security ticket instead of unlocking.
- **Escalate:** verification fails, suspected attack pattern, or repeat lockouts after the stale-credential cleanup.

### 3. Printer stuck (auto-fixed)

- **Detect:** oldest job older than 15 minutes, spooler or CUPS stopped, queue in error or paused, printer offline events.
- **Ladder:** (1) restart the Print Spooler service (W) or cupsd and resume the queue (M); (2) cancel the current user’s jobs older than 15 minutes, notifying the user; (3) clear the spooler folder for orphaned files only (W); (4) remove and re-add the queue from the managed printer definition, after asking.
- **Guardrails:** never cancel other users’ jobs on shared machines; never add a printer that is not in the managed list.
- **Escalate:** printer unreachable on the network after the ladder (likely hardware, paper or toner), with queue state and printer IP attached.

### 4. Disk full (auto-fixed)

- **Detect:** system volume below 10% or 15 GB free, whichever is larger; growth rate projecting full within 7 days.
- **Ladder:** (1) empty OS temp folders and files older than 7 days; (2) clear known caches: Windows Update download cache, Delivery Optimization cache, browser caches, Xcode DerivedData and simulator caches, Teams and Office caches (M/W); (3) run Storage Sense / DISM component cleanup (W) or remove local Time Machine snapshots older than 24 hours (M); (4) empty the Recycle Bin or Trash for items older than 30 days, notifying the user; (5) show the user a list of their largest files with one-click move to OneDrive or delete.
- **Guardrails:** only paths on the allow list are ever deleted; user profile folders (Documents, Desktop, Downloads, Pictures), synced folders and anything matching the protected-path list are never touched automatically. Steps 1 to 3 run silently; step 4 notifies; step 5 is user-driven.
- **Escalate:** free space still below 10% after step 4 and the user declines step 5, or a single unknown file or folder above 20 GB is growing.

### 5. Laptop slow (auto-fixed)

- **Detect:** sustained pressure for 10 minutes: CPU above 85%, memory commit above 90% or swap growth, disk queue length above 2, thermal throttling, or low power mode stuck on.
- **Ladder:** (1) identify the top offending process; if it is a known runaway background agent (search indexer, OneDrive, Spotlight mds, update workers), restart it; (2) disable startup items not on the approved list for the next boot; (3) reset the power plan to Balanced (W) or clear a stuck low power mode (M); (4) ask the user to close or restart a heavy foreground app, naming it; (5) recommend a reboot if uptime is over 7 days, with a snooze.
- **Guardrails:** never kill a foreground app or any process with unsaved documents without asking; never stop security tools.
- **Escalate:** pressure persists after a reboot, or hardware signals appear (SMART warnings, battery health below 70%, constant thermal throttling).

### 6. Slow boot (auto-fixed)

- **Detect:** boot duration from the Diagnostics-Performance log (W, event 100) or from the unified log boot markers (M) above 90 seconds, or 50% above the median for that hardware model, on two consecutive boots.
- **Ladder:** (1) identify the slowest startup items and services from the boot trace; (2) disable non-approved startup items and delay non-critical services to delayed start (W) or unload non-approved LaunchAgents (M); (3) clear a stuck pending update or Group Policy that blocks sign-in; (4) turn Fast Startup back on if policy allows (W); (5) schedule a disk check at next idle.
- **Guardrails:** the approved startup list comes from policy; security, VPN and management agents are always protected.
- **Escalate:** boot still slow after two clean boots, with boot trace summary attached.

### 7. Blue screen crash (auto-recover and prevent)

- **Detect:** unexpected shutdown (Kernel-Power 41, BugCheck 1001) or new minidump (W); kernel panic report in /Library/Logs/DiagnosticReports (M).
- **Ladder:** (1) parse the bugcheck code and faulting module locally; (2) match against the known-fix table maintained in the control plane (for example a specific display, Wi-Fi, VPN or storage driver version); (3) apply the known fix: roll back or update that driver from the approved driver catalog, or apply the vendor firmware update through the OEM tool; (4) run system file and disk health checks (SFC and DISM on Windows); (5) if crashes repeat, tell the user and offer a callback.
- **Guardrails:** driver changes always create a restore point (W) and are allowed only from the approved catalog; never more than one driver change per 24 hours.
- **Escalate:** any unknown bugcheck signature, 2 or more crashes in 7 days, or memory or storage hardware codes. The ticket carries the minidump summary, not the full dump, unless policy allows upload.

### 8. App keeps crashing (auto-fixed)

- **Detect:** the same application faults 3 or more times in 24 hours (Application Error 1000 and Windows Error Reporting on Windows, .ips crash reports on macOS).
- **Ladder:** (1) clear the app’s cache and temporary profile data (known locations per app, such as the Teams or Outlook cache); (2) reset app add-ins to the approved set (Office add-ins, browser extensions); (3) repair the install (Office Click-to-Run quick repair, MSI repair, or reinstall from the software catalog); (4) reset the app’s user settings after backing them up, asking first.
- **Guardrails:** per-app recipes are allow-listed; unknown apps get only diagnostics plus a reinstall offer if the app is in the catalog. Backups of reset settings are kept 14 days.
- **Escalate:** crashes continue after repair, or the app is not in the catalog. If 5% or more of devices report the same app crash in a day, ZeroWait opens one problem record instead of many tickets.

### 9. Software install (self-service)

- **Detect:** user request in zw-tray or the portal (“I need an app”).
- **Flow:** search the approved catalog; free and pre-approved apps install immediately through Intune, Jamf or the agent’s package runtime; licensed apps create an approval request routed to the user’s manager in the ITSM tool, then install automatically on approval.
- **Guardrails:** only signed packages from the approved catalog; no admin rights are ever granted to the user.
- **Escalate:** app not in the catalog becomes a pre-filled software request ticket with the user’s justification.

### 10. Update needs reboot (auto-fixed)

- **Detect:** pending-reboot markers (Windows Update RebootRequired, Component Based Servicing RebootPending, PendingFileRenameOperations; macOS softwareupdate pending restart) older than 24 hours.
- **Ladder:** (1) notify the user with a choice of tonight, a time they pick, or now; (2) if snoozed, remind at increasing urgency up to the compliance deadline in policy (default 72 hours for security updates); (3) at the deadline, give a 15-minute countdown with a save-your-work warning and reboot; (4) after reboot, confirm the update installed and the pending flag is clear.
- **Guardrails:** never reboot during a meeting, a presentation or full-screen app, or with unsaved-document windows open before the deadline; maximum 3 snoozes.
- **Escalate:** the update fails to install after reboot, or the device reboots into the same pending state twice.

### 11. Antivirus not running (auto-fixed)

- **Detect:** AV service stopped, real-time protection off, tamper protection off, or signatures older than 3 days (Defender status via Get-MpComputerStatus on Windows; vendor status API on macOS).
- **Ladder:** (1) start the AV service; (2) trigger a signature update; (3) re-apply the managed AV policy through the MDM; (4) run a quick scan once protection is back; (5) if real-time protection was turned off locally, record who and when.
- **Guardrails:** ZeroWait never disables, excludes or reconfigures the AV; it can only start, update and re-request policy. If tamper protection blocks a step, the agent stops and escalates.
- **Escalate:** always notify the security team (not only the service desk) if protection cannot be restored within 30 minutes, or if the AV was turned off by a user or process.

### 12. Service stopped (auto-fixed)

- **Detect:** a service on the watch list is stopped while set to automatic start (W), or a required LaunchDaemon is not loaded (M). The watch list comes from policy: VPN client, backup agent, print spooler, Windows Update, time sync, management agents, line-of-business services.
- **Ladder:** (1) start the service; (2) if it stops again within 15 minutes, restart its dependencies then the service; (3) reset the service’s start type and recovery options to the policy baseline; (4) repair or reinstall the owning package from the catalog.
- **Guardrails:** only services on the watch list are touched; restart attempts are capped at 3 per hour with backoff to avoid restart loops.
- **Escalate:** service still fails after step 4, with its last 50 log events attached.

## Extended catalog: nine more issue types and two deflection features

Nine more common ticket types follow the same detect, fix, verify and escalate pattern as the original twelve, and two deflection features stop duplicate and avoidable tickets before they are raised. Add them as remediation packs in Phase 5, starting with the outage banner and Wi-Fi and VPN connectivity, then Outlook and Teams, because those usually remove the most tickets.

| # | Issue | Tier | Trigger | What “resolved” means |
| --- | --- | --- | --- | --- |
| 13 | Wi-Fi and VPN connectivity | Self-healing | Network change events, failed DNS or gateway probes, VPN tunnel down while off the corporate network | Connected, DNS resolves internal names, VPN tunnel up |
| 14 | Outlook and Teams problems | Self-healing | Repeated app faults, sync errors, mailbox stuck in “Disconnected” or “Updating” | App opens, mail and chat sync for 30 minutes |
| 15 | OneDrive and mapped drives | Self-healing | Sync client errors or conflicts, a policy drive letter missing | Sync healthy, no unresolved conflicts, all policy drives mapped |
| 16 | Audio, webcam and display | Self-healing | Device missing or in error, default device changed, user reports before a meeting | Devices present, working and set as default |
| 17 | Browser problems | Self-healing | Repeated crashes, certificate errors on corporate sites, user report | Browser opens corporate sites without errors |
| 18 | Early warnings: disk, battery, licences | Prevent before failure | SMART warnings, battery health below 80%, licence or activation expiry within 30 days | Replacement or renewal arranged before failure |
| 19 | MFA or authenticator reset | Guided self-help | User request, or a sign-in failing on MFA | New authenticator registered, old one removed |
| 20 | Access requests (shared mailbox, folder, group) | Self-service | User request | Access granted after manager or owner approval |
| 21 | Peripheral requests (mouse, headset, keyboard, dock) | Self-service | User request, or a battery or hardware early warning | Request approved and fulfilled |

### Remediation rules for the extended catalog

**13. Wi-Fi and VPN connectivity.** Ladder: (1) run diagnostics (adapter state, IP, gateway, DNS, captive portal, VPN tunnel) and show the user a plain result; (2) flush the DNS cache and renew the IP lease; (3) toggle the adapter and rejoin the managed Wi-Fi profile; (4) restart the VPN client service and reconnect; (5) renew an expired Wi-Fi or VPN certificate (see Wi-Fi and VPN credential expiry). Guardrails: never change network settings outside the managed profiles; never join an unmanaged network. Escalate when the gateway is unreachable for several users on the same site, which points to an outage, not a device fault.

**14. Outlook and Teams problems.** Ladder: (1) restart the app at a moment the user chooses; (2) clear the Teams cache and the Outlook offline address book and temporary files; (3) reset add-ins to the approved set; (4) rebuild the Outlook profile or OST file after asking, keeping a backup of the old one for 14 days; (5) run Office quick repair. Guardrails: never delete mail data that only exists locally (such as PST files); profile rebuilds always ask first. Escalate when mailbox-side errors come back from the service, with the error codes attached.

**15. OneDrive and mapped drives.** Ladder: (1) restart the sync client; (2) resolve conflicts by keeping both copies with clear names, never by deleting; (3) reset the sync client if it stays stuck; (4) remap missing policy drives using the user’s credentials and the drive map in policy. Guardrails: no file is ever deleted; Known Folder Move settings are never changed. Escalate when quota is full or the file server is unreachable.

**16. Audio, webcam and display.** Ladder: (1) restart the audio service (Windows) or Core Audio (macOS); (2) set the corporate headset or dock as the default device; (3) re-enable a device that is disabled or stuck in error; (4) roll back a driver updated in the last 7 days from the approved catalog; (5) reset display layout and resolution for a newly docked monitor. A “Test my meeting setup” button lets the user run these checks 5 minutes before a call. Escalate hardware faults.

**17. Browser problems.** Ladder: (1) clear the cache and cookies for the failing site only, after asking; (2) reset browser extensions to the approved set; (3) re-import the corporate root certificates and re-apply the managed browser policy; (4) repair or reinstall the browser from the catalog. Guardrails: never clear saved passwords or browsing history; never add certificate exceptions.

**18. Early warnings.** Disk: SMART or NVMe health warnings, reallocated sectors, or wear above 90% raise a hardware replacement request with the evidence attached and nudge the user to back up. Battery: health below 80% (warn) or 60% (replace), or high cycle count, raises a battery replacement request. Licences and activations: Windows and Office activation state, and named-user software licences from the software catalog, warn the user and the licence owner 30, 14 and 7 days before expiry and renew automatically where the licensing system allows it.

**19. MFA or authenticator reset.** The flow follows password reset rules. The user verifies with a method that still works (a second registered method, a temporary access pass issued by the identity broker after manager confirmation, or a service desk callback), registers the new authenticator on the identity provider’s own page, and the old method is removed. Privileged accounts are excluded and always go to the service desk. Every reset is logged and sent to the SIEM.

**20. Access requests.** The user picks a shared mailbox, folder or group from a searchable list of requestable resources (published from the directory with their owners), gives a reason, and submits. The connector hub creates a request item in the ITSM tool routed to the resource owner or the user’s manager. On approval, access is granted through the identity provider or group management, and the app confirms when it works. Sensitive resources can require two approvals. Access is never granted locally on the device.

**21. Peripheral requests.** The user picks from the approved hardware catalog (mouse, keyboard, headset, webcam, dock, monitor, replacement charger or battery), confirms the delivery location, and submits. Items under a cost threshold are auto-approved; others go to the manager. Early warnings in issue 18 pre-fill a request for the failing part.

### Deflection features

**Outage banner.** The connector hub reads active major incidents and known outages from the ITSM tool (a new optional connector method, listActiveIncidents, backed by the major incident or service status table) and from vendor status feeds configured by admins. The app shows a banner at the top of the home screen to users whose site, department or services are affected: “Email is slow for everyone right now. IT is on it. Next update by 2:30 PM.” A “This affects me too” button adds the user to the incident as an affected user instead of creating a new ticket. The banner clears when the incident is resolved. Banners are scoped so unaffected users never see them.

**Smart search.** A search box at the top of the home screen accepts plain language (“my headset isn’t working”, “can’t open Outlook”). The app matches the text against the issue catalog, the software and hardware catalogs and approved knowledge articles, and shows the matching one-click fix or request first. If the problem matches an active outage, it shows the outage instead. Matching runs on the device against a synced index, so search text is not sent to the cloud unless the user goes on to create a ticket. A ticket is offered only after the suggestions, and the text the user typed pre-fills it.

### Metrics for the extended catalog

- **Outage deflection:** “This affects me too” clicks versus new tickets raised during each major incident.
- **Search deflection:** searches that end in a fix or request without a ticket, divided by all searches (target above 50%).
- **Prevented failures:** disks and batteries replaced before failure, and licences renewed before expiry.
- **Approval time:** median time from access or peripheral request to fulfilment.

## Security tool and patch compliance

Every hour, at every boot and on every relevant OS event, the agent confirms that each required security tool is installed, running, connected and up to date, and that OS and application patches are within policy; it fixes what it safely can and sends the rest to the security queue within minutes. This extends issue 11 (Antivirus not running) into a full security posture check.

### Required controls and checks

| Control | Windows check | macOS check | Healthy when | Safe auto-fix | If still failing |
| --- | --- | --- | --- | --- | --- |
| Antivirus and anti-malware, including spyware | Defender status (service, real-time protection, antivirus and antispyware signature age, engine version) or third-party vendor plug-in | XProtect and XProtect Remediator versions, plus third-party vendor plug-in | Installed, service running, real-time on, signatures under 24 hours old, engine at N or N-1 | Start service, force signature update, re-request MDM policy, quick scan | Security queue ticket and SIEM alert after 30 minutes |
| EDR sensor | Sensor service running, last check-in to vendor console | Sensor daemon loaded, system extension approved, last check-in | Running and checked in within 24 hours, version at N or N-1 | Restart sensor service | Security queue ticket |
| Web filter or secure web gateway (for example Zscaler, Netskope, Umbrella) | Client installed, service running, tunnel or policy state reported by the client | Same, plus network extension approved | Connected, policy enforced, version at N or N-1, vendor test page blocked | Restart client service, reconnect tunnel | Security queue ticket |
| Data loss prevention (for example Purview Endpoint DLP, Symantec, Forcepoint) | Onboarding state, service running, policy sync time | Agent running, Full Disk Access granted, policy sync time | Running, policy synced within 24 hours | Restart service, trigger policy sync | Security queue ticket |
| Firewall | Enabled on domain, private and public profiles | Application firewall on | Enabled per baseline | Re-apply MDM firewall policy | Security queue ticket |
| Disk encryption | BitLocker on, recovery key escrowed | FileVault on, recovery key escrowed | Encrypted, key escrowed | None (report only) | Security queue ticket |
| OS updates | Windows Update Agent and update ring status: latest quality update installed | Software Update and declarative device management status | Security updates installed within 7 days of release, other quality updates within 14 days, feature version supported | Trigger update scan and install through WUfB or MDM in the maintenance window; reboot handled by issue 10 | Patch ticket after deadline |
| Third-party application patches | Installed versions of browsers, Office, PDF readers, Zoom, Teams, Java and other catalog apps | Same, through the catalog and Jamf patch titles | At the catalog’s approved version within 14 days (7 for critical CVEs) | Update from the approved catalog (Intune, winget repository, Jamf) when the app is closed | Patch ticket after deadline |
| Platform security | Secure Boot, TPM, Credential Guard, screen lock policy | SIP, Gatekeeper, screen lock policy | Matches baseline | None (report only) | Security queue ticket |

The list of required tools and their thresholds is a security baseline set in the admin console, with different baselines possible for groups such as developers or kiosks. Vendor names above are examples; the agent supports whichever products you run.

### Security tool plug-ins

Security products sit behind a plug-in interface, in the same way ITSM tools sit behind connectors, so swapping antivirus or web filter vendors means changing a plug-in, not the agent. Each plug-in implements five read or low-risk calls: isInstalled, getStatus, getVersion, getDefinitionsAge and remediate (limited to start, update and policy resync). Plug-ins prefer the vendor’s local CLI or OS-registered status (Windows Security Center, macOS system extension state) and fall back to the vendor’s cloud API through the control plane.

### Rules specific to security tools

- ZeroWait never disables, uninstalls, pauses, adds exclusions to, or changes the policy of any security tool. It may only start, update, resync, or reinstall from the approved catalog.
- A required tool that is missing is reinstalled from the catalog through the MDM, silently, and the event is reported to security.
- Signs of tampering (a tool stopped by a user or process, tamper protection off, a tool uninstalled) skip auto-fix and raise an immediate high-priority security alert with the process and user that caused it.
- Patch installs follow the same consent rules as other high-risk steps: they wait for idle time or the maintenance window, and only the reboot deadline is enforced.

### Posture status and reporting

- Each device gets a posture status: **Compliant** (all checks pass), **At risk** (a check is failing but inside its grace period, auto-fix in progress), or **Non-compliant** (grace period passed or tampering detected).
- zw-tray shows a “Device protection” card to the user, in plain language: “Antivirus is on and up to date. 1 update will install tonight.”
- The admin console shows fleet coverage per control, patch compliance by OS and app, and the list of non-compliant devices.
- Optional: posture is written back to Intune or Jamf as a compliance signal, so Conditional Access can limit access for non-compliant devices. This is off by default because it can lock users out; see open decisions.
- Escalations go to a security assignment group in the ITSM tool through the same connector layer, and every posture change is sent to the SIEM.

### Wi-Fi and VPN credential expiry

The agent tracks the expiry date of every credential that keeps the user connected, renews it automatically where it can, and warns the user well before it runs out, so nobody loses Wi-Fi or VPN access on a Monday morning.

| Credential | How the agent reads the expiry | Automatic renewal | User reminder |
| --- | --- | --- | --- |
| Wi-Fi certificate (802.1X EAP-TLS) | Certificate valid-to date in the user or machine certificate store (Windows) or Keychain (macOS), matched to the Wi-Fi profile by issuer and template from policy | Trigger the MDM certificate profile to renew (Intune SCEP or PKCS renewal, Jamf AD CS connector) or AD CS auto-enrolment, from 30 days before expiry | Only if renewal has not succeeded by 14 days before expiry |
| VPN certificate (machine or user) | Same certificate stores, matched to the VPN profile | Same renewal path as the Wi-Fi certificate | Only if renewal has not succeeded by 14 days before expiry |
| Wi-Fi or VPN password (PEAP or username and password) | Password expiry date from the identity provider, through the identity broker | None; renewal is the user’s own password change | 14, 7, 3 and 1 days before expiry, with a one-click link to the password reset flow |
| VPN token or client licence | VPN client status or vendor API (for example GlobalProtect, AnyConnect, Zscaler) | Re-request through the VPN client where its API allows | 7 days before expiry |

- The agent reads only certificate metadata (subject, issuer, template, valid-to date, thumbprint). It never reads or exports private keys.
- After a renewal the agent confirms that the Wi-Fi and VPN profiles use the new certificate, by checking the profile binding and a test connection where the device is on a trusted network.
- If renewal still fails 7 days before expiry, the agent opens a ticket for the network or PKI team with the certificate details and the renewal error, so the user is never cut off.
- An expired credential that caused a connection failure is treated as a fix: the agent renews it, reconnects, and tells the user what happened.
- zw-tray shows both dates on the Device protection screen (“Wi-Fi certificate valid until 12 Mar 2027”) and adds a reminder card to the home screen only when the user needs to act.
- Metric: connectivity tickets caused by expired Wi-Fi or VPN credentials, target zero after Phase 3.

## Safety controls

Every action is classified by risk, bounded by allow lists and rate limits, snapshotted before it runs, and recorded in a tamper-evident log, so the worst case of a bad pack is a logged, reversible change on a small ring of devices.

### Risk classes and consent

| Risk class | Examples | Consent rule | Rollback requirement |
| --- | --- | --- | --- |
| Read-only | Probes, log collection | None | None |
| Low | Start a stopped service, restart spooler, trigger AV update, delete OS temp files | Silent; shown in the tray activity history | Snapshot of prior state where state changes |
| Medium | Cancel print jobs, empty Trash older than 30 days, disable startup items, clear app cache | Notify with a 60-second “Undo” or “Not now” option | Mandatory snapshot or quarantine copy |
| High | Reboot, driver rollback or update, app reinstall, settings reset | Ask the user, or a policy deadline with countdown | Restore point, settings backup, or reinstall path |
| Prohibited | Deleting user documents, changing security tool configuration, granting admin rights, touching other users’ data | Never allowed in any pack | Not applicable |

### Guardrails

- **Protected-path list.** A built-in list (user profile document folders, OneDrive and iCloud sync roots, system and program folders, Keychains, credential stores, security tool folders) plus admin-added paths. The pack runtime resolves every path, including symlinks and junctions, and refuses any delete that lands inside a protected path.
- **Allow-listed deletion only.** Cleanup packs delete only from named locations with age filters. There is no generic “delete largest files” action.
- **Quarantine before delete.** Medium-risk deletions move files to a quarantine folder on the same volume and purge them after 72 hours, so Undo is instant. Disk-pressure cases above 95% full may skip quarantine for OS caches only.
- **Thresholds.** A single action may not free or remove more than a set amount (default 20 GB or 5,000 files) without asking; a pack may not run more than its max\_attempts\_per\_day; a service may not be restarted more than 3 times per hour.
- **Context checks.** No high-risk action while the user is presenting, in a call, on battery below 20%, or with unsaved documents open, except at a hard compliance deadline.
- **Blast-radius limits.** The control plane watches success and rollback rates per pack version. If a pack’s failure or rollback rate exceeds 5% across 50 or more runs in an hour, it is automatically paused fleet-wide and the pack owner is paged.
- **Kill switch.** Admins can disable any pack, any ring, or the whole agent remediation engine within 5 minutes of the next policy poll; agents also honour a disable flag sent via MDM config profile if the control plane is unreachable.
- **Two-person rule.** A new pack or a change to a pack’s risk class needs approval from a second admin and a pass in the test ring before it can reach production rings.

### Audit trail

Each step writes one record locally and to the control plane:

```json
{
  "event_id": "01JFZ8…",
  "device_id": "dev-7f3a",
  "pack": "disk-full@2.1.0",
  "step": "clear-update-cache",
  "risk": "low",
  "trigger": "probe:free_space_pct=7.4",
  "consent": "silent",
  "before": {"free_gb": 8.9},
  "after": {"free_gb": 21.3},
  "changes": ["deleted 1,204 files from SoftwareDistribution/Download"],
  "rollback": "not required (cache)",
  "result": "success",
  "ts": "2026-12-21T09:14:03Z",
  "prev_hash": "9c1e…"
}
```

Records are hash-chained (each includes the hash of the previous one) and signed with the device’s agent key, so gaps or edits are detectable. Local logs are kept for 30 days; central audit is kept for 13 months, long enough to compare against the same season of the baseline. Support staff can search the audit by device, user, pack or ticket number, and every ticket raised by ZeroWait links to its audit trail.

### Pack supply chain

Packs and agent builds are code-signed by a dedicated signing key held in an HSM or cloud KMS. The agent refuses unsigned or downgraded packs, and pins the control plane’s TLS certificate. Pack scripts run in a constrained runtime: PowerShell in Constrained Language Mode with only the pack’s declared cmdlets on Windows, and a limited shell environment with a fixed command allow list on macOS.

## Guided self-help and identity flows

The user-facing side is one small window with five buttons and a plain-language promise: most problems are fixed in three clicks or fewer, and if a step fails the user is one click from a ticket that already contains everything support needs.

### Where users reach it

- **Tray or menu bar icon** (zw-tray) with a home screen: “Reset my password”, “Unlock my account”, “Get an app”, “Fix my computer”, “Talk to IT”.
- **Sign-in screen link** “Can’t sign in?” on Windows (Entra SSPR on the lock screen) and macOS (Platform SSO or a login window message pointing to the portal URL and QR code).
- **Web portal** on any phone or browser, for when the laptop is locked or will not start.
- **Proactive notifications** from the agent: “We fixed your printer”, “Your password expires in 3 days”, “Restart tonight to finish updates?”

### Design rules for every flow

1. Three clicks or fewer to a result for the common path; no step asks the user to type a command or open a settings page.
2. Plain language at a reading age of about 12; no error codes on screen (they go in the ticket).
3. Every screen shows progress (“Step 2 of 3”) and a visible “Get help from IT” link.
4. Every flow ends in one of three states: fixed and confirmed, handed to a person with a ticket number, or cancelled by the user.
5. Accessible: keyboard navigable, screen-reader labels, WCAG 2.1 AA contrast, localised strings.

### Password reset flow

1. User picks “Reset my password” (or “Can’t sign in?” from the sign-in screen or portal).
2. ZeroWait hands off to the IdP’s own verification: Entra SSPR or Okta recovery with MFA push, passkey, authenticator code or SMS fallback as your policy allows. ZeroWait receives only a signed assertion that verification succeeded.
3. The user sets the new password in the IdP-hosted page (embedded web view pointing at the IdP domain). The password goes straight from the user to the IdP over TLS.
4. The agent completes the device side: on Windows it prompts the user to lock and sign back in so the cached credential updates (with a VPN connect step first if the device is off-network and on-prem AD is involved); on macOS it syncs the local password via Platform SSO, or guides the Keychain password update.
5. Confirmation screen; the event is logged as a deflected ticket.

**If it fails:** after two failed verifications or any IdP error, the flow shows “We could not verify you. We have opened ticket INC0123456 and someone will call you on your registered number” and creates a ticket flagged Identity with the failure reason, never the attempted answers.

### Account unlock flow

1. Triggered by the user or by an IdP lockout event pushed to zw-tray (“Your account was locked at 09:12. Unlock now?”).
2. Identity verification as in password reset.
3. The identity broker calls the IdP unlock API (Microsoft Graph or AD via an on-prem relay; Okta Users API).
4. The agent scans for the likely lockout source and shows it: “An old password is saved for the file share. Remove it?” One click removes the stale credential.
5. Confirmation, plus a note if the same source caused a previous lockout.

### Software request flow

1. User searches the catalog by name or task (“PDF editor”).
2. Approved free apps show “Install”; licensed apps show “Request” with an estimated approval time; unknown apps show “Ask IT for this app”.
3. Install runs in the background with a progress bar; the agent verifies the app launches.
4. Requests create an approval in the ITSM tool; on approval the install runs automatically and the user is notified.

### Credential safety requirements

- ZeroWait never collects, stores, logs, or transmits a password, PIN, MFA code or security answer. Verification and password entry happen on IdP-hosted pages; ZeroWait handles only OIDC tokens and signed results.
- The identity broker uses a dedicated app registration with least-privilege permissions (for Entra: the Graph permissions needed for user authentication methods and the Helpdesk Administrator scope limited by an administrative unit that excludes privileged accounts).
- Privileged, break-glass and service accounts are excluded from self-service reset and unlock by group membership.
- All identity events are logged with user, method, outcome and source IP, and forwarded to the SIEM.
- Rate limits: 3 resets and 3 unlocks per user per 24 hours; 10 failed verifications from one IP in an hour blocks that IP for the portal and alerts security.

## User experience and visual design

ZeroWait should feel like a friendly assistant that quietly looks after the laptop, not an IT tool: one glance tells the user their device is healthy, one click fixes or requests something, and every fix ends with a small moment of reassurance.

### Experience principles

1. **Calm by default.** The home screen leads with one big health status (“All good” in green) and the day’s good news (“3 things fixed for you this week, 26 minutes saved”). Problems appear as clear cards with one button, never as raw errors.
2. **One click to a result.** The five most common actions are large tiles on the home screen. Search understands plain phrases such as “printer not working” or “need Photoshop”.
3. **Show the care.** After a silent fix the user gets a short, friendly toast (“Your printer was stuck. We cleared it and your document is printing”) with an Undo link where relevant.
4. **Respect focus.** Nothing pops up during meetings, presentations or full-screen work; notifications are batched and the user picks quiet hours.
5. **Human tone.** Short sentences, no jargon, light warmth (“You’re all set”), never blame (“Something went wrong on our side”).
6. **Always a way out.** “Talk to IT” is visible on every screen and opens a pre-filled ticket or a chat in two clicks.

### Look and feel

- **Visual style:** soft, rounded cards on a light warm background, generous spacing, and a single bright brand colour for actions. Dark mode follows the OS setting.
- **Colour meaning:** green for healthy, amber for “we’re fixing it”, red only when the user must act. Colour is never the only signal; each state also has an icon and a word.
- **Health ring:** an animated ring on the home screen fills as checks pass (security, updates, disk, performance), giving a satisfying at-a-glance score.
- **Motion:** small, quick animations (a check mark drawing in, a tile lifting on hover), all switched off when the OS “reduce motion” setting is on.
- **Native feel:** Fluent-style acrylic panel on Windows, a menu bar popover on macOS, system fonts (Segoe UI Variable and SF Pro), and native notifications.
- **Accessibility:** WCAG 2.1 AA contrast, full keyboard use, screen-reader labels, text that scales with OS settings, and localisation into your company’s languages.

### Features that make people come back

- **Weekly “Your device this week” summary:** issues prevented, time saved, updates installed, with a one-tap rating.
- **Device protection card:** a plain-language view of security posture (“Antivirus on, web protection on, 1 update tonight”).
- **Smart reminders:** password expiry, storage running low, restart needed, each with a one-click fix and a choice of time.
- **Ticket tracker:** open tickets with a live status timeline, so users stop calling to ask for updates.
- **Tips that fit the moment:** one short tip at most per week, linked to something the user just did (for example how to free space with OneDrive Files On-Demand).
- **Feedback in one tap:** a thumbs up or down after each fix, feeding the satisfaction metric.

### Live CPU and RAM on the front panel

The home screen shows a **Live performance** card under the health ring. It has a CPU bar and a RAM bar (“10.1 of 16 GB”), a 60-second sparkline for each, a status label (Normal, Busy or Very busy) and the app using the most right now. Users can see at a glance why the laptop feels slow, and “my laptop is slow” tickets arrive with evidence.

**How the agent reads the values.** The agent samples once a second only while the panel is open. When the panel is closed, it falls back to the 60-second health sample it already takes for the Laptop slow rule. It sends values to the tray UI over the local IPC channel only, and never as a raw stream to the cloud.

|  | Windows | macOS |
| --- | --- | --- |
| CPU % | `GetSystemTimes` deltas (idle against kernel plus user time) between samples, or the PDH counter `\Processor Information(_Total)\% Processor Utility` | `host_statistics(HOST_CPU_LOAD_INFO)` tick deltas across user, system, idle and nice |
| RAM used | `GlobalMemoryStatusEx` (`ullTotalPhys` minus `ullAvailPhys`) | `host_statistics64(HOST_VM_INFO64)`: active, wired and compressed pages times the page size, against `hw.memsize` from `sysctl` |
| Top app | `NtQuerySystemInformation` or the PDH `\Process(*)\% Processor Time` counter, grouped by app and divided by the core count | `proc_pid_rusage` CPU time deltas for each process, grouped by app bundle |

**Thresholds and colour.** Green is below 70%, amber is 70 to 89%, and red is 90% or more. The label follows the higher of the two values. The bar is never the only signal, because the number and the status label are always shown. Red only becomes a prompt (“Teams is using a lot of memory. Restart it?”) after 5 minutes above 90%, which hands over to the Laptop slow remediation rule.

**Cost and privacy.** Sampling must stay under 0.5% CPU, and it pauses when the panel is hidden or the device is on battery saver. Only the app name of the top process is shown, never window titles or file names. Per-second values stay on the device. The cloud receives only the 5-minute aggregates already used by the health score.

The prototype uses a clearly labelled simulation for these values, because a web page cannot read the device’s real CPU or memory.

### Password expiry and Wi-Fi network on the front panel

Two small cards sit under the status card on Home.

- **Password expires in:** a live countdown (“3 days 5 h”) with the expiry date. The card turns amber at 7 days or less, and one tap opens the password change flow.
- **Connected to Wi-Fi:** the network name (SSID), signal strength in four bars, the band, and whether the VPN is on. One tap runs the Wi-Fi and VPN fix.

Users see both without asking IT, so “my password expired” and “which network am I on?” calls go away.

**How the agent reads password expiry.** The identity broker in the cloud works this out, not the device, so it is right even when the laptop is offline from the domain.

| Directory | Source | Notes |
| --- | --- | --- |
| On-premises or hybrid Active Directory | The constructed attribute `msDS-UserPasswordExpiryTimeComputed` on the user object, read over LDAP by the identity broker’s directory connector | It already takes fine-grained password policies into account. A value of 0 or the maximum means “never expires”, and the card then shows **No expiry** in green. |
| Entra ID (cloud-only) | Microsoft Graph `lastPasswordChangeDateTime` plus the domain’s `passwordValidityPeriodInDays` | Tenants with no expiry policy show **No expiry**. |
| Other identity providers | The provider’s password-policy API through the same connector interface | Falls back to hiding the card if the provider cannot say. |

The broker sends the agent only the expiry time, never anything about the password itself. The agent caches it and refreshes it every 6 hours and after each password change, and the countdown ticks locally.

**How the agent reads the Wi-Fi network.**

|  | Windows | macOS |
| --- | --- | --- |
| SSID, signal and band | Native Wifi API: `WlanQueryInterface` with `wlan_intf_opcode_current_connection` (SSID, `wlanSignalQuality`, PHY type) | CoreWLAN: `CWWiFiClient.shared().interface()` (`ssid()`, `rssiValue()`, `wlanChannel()`) |
| Change events | `WlanRegisterNotification` for connect, disconnect and signal changes | CoreWLAN event delegate for SSID and link changes |
| VPN state | The VPN client’s API or its network adapter state | `NEVPNManager` or the VPN client’s API |
| Permission needed | From Windows 11 24H2, Wi-Fi details need location access for the app. Set **Let Windows apps access location** for ZeroWait through Intune. | From macOS 14, the SSID is hidden unless the app has Location Services permission. Grant it through an MDM privacy (PPPC) profile where your MDM supports it, or prompt once at first run. |

If permission is missing, the card shows **Connected to Wi-Fi** with the signal bars but no network name, plus a one-line hint for IT. The SSID is shown only on the device and is never sent to the cloud except inside a ticket the user raises.

The prototype simulates both values (a 3-day countdown and the network CORP-SECURE), because a web page cannot read the device’s password policy or Wi-Fi.

### Measuring that users love it

Track weekly active users of the tray (target above 40% of the fleet opening it at least once a week), self-help completion rate, the post-fix rating (target 4.5 out of 5), and opt-out or quiet-mode rates by department. Run a 10-person usability test in the Phase 2 pilot and fix every issue that blocks a task before Phase 3.

See the clickable [ZeroWait app prototype](../prototype/index.html) for the home screen, guided fixes, password and unlock flows, app catalog, device protection, request tracker and notifications.

## ITSM connector layer

The core emits one vendor-neutral ticket object and calls one five-method interface; each ITSM product is a separate adapter that maps that object to its own API, so switching from ServiceNow to Jira Service Management means writing or enabling an adapter, not changing the agent or the core.

### Canonical ticket model

```json
{
  "zw_ticket_id": "zw-2026-000481",
  "idempotency_key": "dev-7f3a:printer-stuck:2026-12-21",
  "kind": "incident",
  "catalog_issue": "printer-stuck",
  "title": "Printer queue stuck after automated fixes on LAPTOP-7F3A",
  "summary": "Oldest job 47 min. Spooler restart and job clear did not help. Printer 10.2.4.18 not reachable.",
  "priority": "P3",
  "impact": "single_user",
  "requester": {"upn": "user@corp.example", "employee_id": "E1043"},
  "device": {"id": "dev-7f3a", "hostname": "LAPTOP-7F3A", "os": "Windows 11 23H2", "model": "Latitude 7440", "serial": "…"},
  "category_path": ["Hardware", "Printing"],
  "attempted_remediations": [
    {"step": "restart-spooler", "result": "no_change"},
    {"step": "clear-stale-jobs", "result": "no_change"}
  ],
  "diagnostics": {"bundle_ref": "zw://diag/7c2e…", "highlights": {"printer_ping": "timeout", "queue_state": "error"}},
  "audit_link": "https://zerowait.corp.example/audit/zw-2026-000481",
  "suggested_resolution": "Check printer power, network cable, or paper jam at Floor 3 East.",
  "source": "agent_escalation",
  "created_at": "2026-12-21T09:31:00Z"
}
```

Required fields are title, requester, kind, catalog\_issue and idempotency\_key; everything else is optional so simple ITSM tools still work.

### Connector interface

```typescript
interface TicketConnector {
  capabilities(): ConnectorCapabilities;          // custom fields, attachments, webhooks, approvals
  createTicket(t: CanonicalTicket): Promise<TicketRef>;      // must honour idempotency_key
  updateTicket(ref: TicketRef, patch: TicketPatch): Promise<void>; // add work notes, attach diagnostics, resolve
  getStatus(ref: TicketRef): Promise<CanonicalStatus>;        // new | in_progress | waiting_user | resolved | closed | cancelled
  handleWebhook(req: InboundEvent): Promise<StatusChange[]>;  // optional push sync
  listActiveIncidents?(): Promise<ActiveIncident[]>;           // optional: outages for the outage banner
  addAffectedUser?(incident: TicketRef, upn: string): Promise<void>; // optional: "This affects me too"
}
```

The connector hub owns everything that is not vendor-specific: a durable outbound queue, retries with exponential backoff, a dead-letter queue with alerting, idempotency, rate limiting per adapter, field mapping configuration, PII redaction rules, and the status cache that zw-tray reads so users can see “Your ticket INC0123456 is In progress”.

### Ticket behaviours the hub enforces

- **Deduplication.** One open ticket per device per catalog issue; repeats add a work note to the open ticket.
- **Problem grouping.** When the same issue and signature hit more than a configured share of devices (default 2% of a site or 50 devices in an hour), the hub raises one problem or major incident and links the individual cases, instead of flooding the queue.
- **Auto-resolution.** If the agent later fixes the issue (for example the printer comes back), the hub adds a note and resolves the ticket with resolution code “Auto-resolved by ZeroWait”, if the ITSM workflow allows it.
- **Attachment policy.** Diagnostic bundles are attached only up to the adapter’s size limit; larger bundles stay in ZeroWait storage and the ticket carries a link that requires ITSM-authenticated access.
- **Two-way status sync.** Webhooks where available, polling every 5 minutes otherwise. Status changes made by agents in the ITSM tool reach the user’s tray within 1 minute on webhook adapters.

### Adapters for common platforms

| Platform | Create and update | Status sync | Mapping notes |
| --- | --- | --- | --- |
| ServiceNow ITSM | Table API on incident and sc\_req\_item, or a Scripted REST endpoint in a scoped app; OAuth 2.0 client credentials | Business rule or Flow Designer outbound REST to the hub, polling fallback | catalog\_issue to category and subcategory; device to cmdb\_ci by serial; correlation\_id stores idempotency\_key |
| Jira Service Management | REST API create request on a service desk and request type; OAuth 2.0 or API token | Jira webhooks on issue\_updated | Request type per catalog issue; device in a custom field or Assets object |
| Freshservice | Tickets API v2; API key | Workflow Automator webhook | Category, subcategory and item fields; device linked to an asset by serial |
| Zendesk | Tickets API; OAuth | Triggers with webhook target | Tags for catalog issue; diagnostics as an internal note |
| BMC Helix ITSM | REST API on HPD:IncidentInterface\_Create; JWT | Polling or event subscription | Operational categorisation tiers; CI by serial |
| Ivanti Neurons for ITSM | REST OData business objects; API key | Polling | Category and service mapping |
| Generic email | SMTP to the desk mailbox with a structured body | Inbound email parse or none | Fallback for tools without an API |
| Generic webhook | HTTPS POST of the canonical JSON, HMAC signed | Inbound webhook | For in-house tools or iPaaS (Power Automate, Workato) |

Adapter field mappings live in configuration, not code, so an admin can map catalog issues to categories and assignment groups in the console. Each adapter ships with a contract test suite (create, idempotent re-create, update, resolve, webhook) that runs against a sandbox instance of the vendor before release.

### Writing a new adapter

1. Implement the five interface methods and declare capabilities.
2. Provide a default field-mapping file for the 12 catalog issues.
3. Pass the shared contract tests against a vendor sandbox.
4. Register the adapter with its auth method; secrets live in the cloud key vault, never in config files.

A typical adapter is about 500 to 1,000 lines and one to two weeks of work once the hub exists.

## Telemetry and metrics model

The 44% target is measured as the drop in human-handled tickets per 100 devices per week against a seasonally matched baseline, confirmed by a control group of devices without ZeroWait, so the number holds up even if headcount or seasons change.

### Baseline

1. Export at least 6 months (ideally 12) of tickets from the ITSM tool: created date, category, short description, resolution notes, requester, device, channel, time to resolve.
2. Classify each ticket into one of the 12 catalog issues or “other”, using category mappings first and a keyword and text classifier for the rest; a sample of 300 tickets is hand-checked and the classifier must reach at least 90% agreement.
3. Compute the baseline rate per 100 devices per week, overall and per catalog issue, and the catalog share (the catalog’s portion of all tickets). The catalog share decides whether 44% is realistic (see Summary).
4. Freeze the baseline and publish it on the dashboard before rollout starts.

### Primary metric

```latex
\text{Ticket reduction} = 1 - \frac{\text{human-handled tickets per 100 devices per week (ZeroWait devices, current period)}}{\text{baseline tickets per 100 devices per week (same weeks of prior year, or pre-rollout)}}
```

The target is a reduction of 0.44 or more, sustained for 8 consecutive weeks across the production fleet. A human-handled ticket is any ticket a person works on, including ones ZeroWait created as a fallback; tickets auto-resolved by ZeroWait without a human touch do not count.

**Control group.** During rollout, 5% of devices in each ring stay on detect-only mode (probes run and log, nothing is fixed). The difference between their ticket rate and the active devices’ rate is the causal effect of ZeroWait, separating it from seasonal changes, Windows release cycles or hiring waves.

### Supporting metrics

| Metric | Definition | Target |
| --- | --- | --- |
| Auto-fix success rate | Issues cleared by the action ladder / issues detected, per pack | Above 85% for auto-fixed issues |
| Self-help completion | Self-help flows ending fixed / flows started | Above 75% |
| Deflection | Issues resolved by ZeroWait that match a baseline ticket type / all catalog issues raised | Above 80% |
| Fallback ticket quality | Fallback tickets resolved without asking the user for more information | Above 70% |
| Fallback time to resolve | Median resolution time of ZeroWait-created tickets vs baseline for the same category | 30% faster |
| Repeat rate | Same device, same issue within 7 days after a fix | Below 10% |
| Rollback rate | Steps undone by user or automatically / steps run | Below 2% |
| Detection lead | Share of issues fixed before the user contacted IT | Above 60% |
| User satisfaction | One-question rating after a self-help flow or proactive fix | 4.2 of 5 or higher |
| Agent health | Devices reporting in the last 24 hours / managed devices | Above 97% |
| Effort saved | Deflected tickets × baseline average handling minutes for that type | Reported, no target |

**Security posture metrics**, reported alongside ticket reduction: security tool coverage (devices with every required tool healthy, target above 98%), OS patch compliance within the 7-day and 14-day windows (target above 95%), third-party patch compliance (target above 90%), and median time from non-compliant to compliant (target under 24 hours).

### Event schema

The agent sends a small set of typed events, batched every 15 minutes: issue\_detected, remediation\_step, issue\_resolved, issue\_escalated, selfhelp\_started, selfhelp\_completed, ticket\_created, ticket\_status\_changed, user\_feedback, agent\_heartbeat. Each carries device ID, pseudonymous user ID, pack and version, catalog issue, timestamps and outcome. No file names, document contents or browsing data are sent.

### Dashboards

- **Executive view:** ticket reduction vs the 44% target by week, with the control group line, and effort hours saved.
- **Service desk view:** per catalog issue: detected, auto-fixed, self-helped, escalated; fallback ticket quality; top failing packs.
- **Engineering view:** per pack version: success, rollback and repeat rates, by OS version and hardware model, which feeds pack improvements.

The ITSM ticket feed is joined to ZeroWait events on device and user each night, so a ticket raised by phone or email for an issue ZeroWait already saw is counted as a miss and reviewed.

## Security, privacy and permitted access

The agent may read system health data and change only what a signed pack declares; it may not read user content, monitor activity, or access other users’ data, and this boundary is written into a published access charter that employees can read.

### What the agent may and may not access

| Data or capability | Access | Purpose |
| --- | --- | --- |
| Performance counters, service and process lists, boot and crash logs | Read | Detection |
| System event logs and unified log, filtered to named sources | Read | Detection and diagnostics |
| Disk usage by folder; file sizes and ages in allow-listed cache and temp paths | Read, and delete in those paths only | Disk cleanup |
| File and folder sizes in the user profile | Read sizes and names only, shown only to that user on their screen | Largest-files helper; never uploaded |
| Print queues, installed apps, drivers, startup items, services | Read and change per pack | Remediation |
| AV and EDR status | Read; start, update, re-request policy | Antivirus remediation |
| Saved credential entry names (not secrets) for corporate domains | Read names, delete on user consent | Lockout source cleanup |
| Document contents, email, chat, browser history, keystrokes, screen, camera, microphone, location | No access | Not needed, prohibited |
| Other users’ profiles on shared devices | No access | Prohibited |
| Passwords, MFA codes, tokens of other apps | No access | Prohibited |

### Privacy controls

- **Data minimisation.** Telemetry uses a pseudonymous user ID; the mapping to the real user lives only in the control plane and is used for tickets and self-help.
- **Redaction.** Diagnostic bundles are scrubbed on the device before upload: user names in paths are replaced with a token, and patterns for emails, IP addresses outside the corporate range, and secrets are removed. Admins can review the redaction rules.
- **Transparency.** zw-tray has an “Activity” tab listing every action ZeroWait took on the device in the last 30 days, in plain language, and a link to the access charter.
- **Retention.** Raw events 90 days, aggregated metrics 3 years, central audit 13 months, diagnostic bundles 30 days after the linked ticket closes.
- **Residency.** Control plane and storage deployed in the region your data protection rules require (for example EU or India).
- **Legal.** A data protection impact assessment and works council or employee consultation where required, completed before Phase 2.

### Security controls

- Mutual TLS between agent and control plane with a per-device certificate issued at enrolment and bound to the device’s TPM (Windows) or Secure Enclave (macOS) where available.
- Signed agent, signed packs, anti-downgrade, certificate pinning (see Safety controls).
- Agent binaries and folders protected from tampering by standard users; uninstall requires an MDM command or an admin token.
- Admin console behind SSO with MFA and role-based access: Viewer, Service desk (audit search, ticket links), Pack author (draft packs), Approver (publish to rings), Security (kill switch, identity settings).
- All admin actions are audited; logs stream to your SIEM.
- Annual penetration test of agent, portal and identity broker before production; security review of every new pack type.

## Deployment and device compatibility

ZeroWait ships as a signed MSI and a signed, notarised macOS PKG, deployed silently through your MDM with a config profile that grants permissions, so users never see an install prompt or a permission dialog.

### Supported platforms

| Platform | Versions | Notes |
| --- | --- | --- |
| Windows 11 | 22H2 and later, x64 and Arm64 | Primary target |
| Windows 10 | 22H2 (Enterprise and Pro) | Supported until your migration completes; Windows 10 is past mainstream support, so only devices covered by Extended Security Updates should stay in scope |
| macOS | 13 Ventura and later, Apple silicon and Intel | Platform SSO features need macOS 14 or later |
| Shared or kiosk devices | Windows 11 multi-session, shared Macs | Credential flows run in portal mode only; no per-user cleanup |
| Linux, ChromeOS, mobile | Not in scope for v1 | Portal self-help works from any browser |

### Windows deployment

- Intune Win32 app (MSI wrapped) or Configuration Manager package; install context System.
- Installs zw-agent as an automatic service with recovery set to restart, zw-tray as a per-user startup item, and zw-updater as a scheduled task.
- Enrolment token and tenant URL delivered by MSI properties or an Intune configuration profile.
- Defender for Endpoint: add the signed agent to the allowed list by certificate (not by path exclusions); WDAC or AppLocker rules allow the publisher certificate.

### macOS deployment

- Signed and notarised PKG via Intune or Jamf Pro.
- Configuration profile with a PPPC (Privacy Preferences Policy Control) payload granting the agent Full Disk Access (needed for cache sizes and crash logs) and System Events access; a managed login item payload so the user cannot disable zw-tray; a notifications payload.
- LaunchDaemon for zw-agent, LaunchAgent for zw-tray.
- No kernel or system extensions are required.

### Network requirements

Outbound HTTPS (443) to the control plane domain only; works over the internet without VPN. Identity calls to on-prem AD go through the identity broker’s on-prem relay, not from the device. Proxy-aware with PAC support.

### Agent updates

The agent updates itself through the same ring structure as packs: test, pilot, early adopters, broad. Updates are staged over 7 days and can be paused fleet-wide. N-1 version support is guaranteed so a paused ring keeps working.

## Phased rollout plan

The rollout runs in six phases (0 to 5) over about 36 weeks, each ending at a gate with measurable exit criteria, and the 44% claim is made only after 8 weeks at full fleet in Phase 5.

![Rollout roadmap: six phases and their gates](images/rollout-roadmap.png)

No phase starts until the gate above it is met; a missed gate repeats the phase with fixes rather than pushing forward.

### Phase 0: Discovery and baseline (weeks 1 to 4)

- Export and classify ticket history; confirm the catalog share and set the realistic target.
- Confirm the IdP, ITSM tool, MDM, AV and fleet mix; adjust the assumptions table.
- Draft the access charter; start the privacy assessment and employee consultation.
- **Gate:** baseline frozen and published; catalog share known; privacy sign-off path agreed.

### Phase 1: Build the minimum product (weeks 5 to 14)

- Agent, tray, pack runtime, audit log, control plane, admin console.
- First adapter (ServiceNow by assumption) and the generic webhook adapter.
- The six highest-volume packs from the baseline (likely password reset, account locked, printer stuck, disk full, update needs reboot, service stopped).
- **Gate:** all six packs pass automated tests on a lab of at least 20 Windows and 10 macOS images; security review passed; kill switch tested.

### Phase 2: Pilot (weeks 15 to 20)

- About 100 devices: the IT team first, then one friendly department.
- Packs start in detect-only mode for 1 week, then low-risk actions, then medium and high.
- Weekly review of every escalation and every rollback.
- **Gate:** auto-fix success above 80%, rollback rate below 2%, no data loss incidents, user rating 4 or higher, idle CPU and memory within budget.

### Phase 3: Expand and add the remaining packs (weeks 21 to 28)

- Grow to about 25% of the fleet in two rings, with the 5% control group held back in each.
- Add laptop slow, slow boot, blue screen crash, app keeps crashing, antivirus not running and software install packs.
- Enable problem grouping and auto-resolution in the ITSM tool.
- **Gate:** ticket reduction on active devices of at least 30% vs control; fallback ticket quality above 60%.

### Phase 4: Broad deployment (weeks 29 to 36)

- Remaining fleet in weekly waves of about 20%, ordered by site, with service desk briefings before each wave.
- Communications: launch email, intranet page with the access charter, tray onboarding tour.
- **Gate:** 97% of devices reporting; no open severity 1 or 2 issues from ZeroWait.

### Phase 5: Measure and optimise (week 37 onward)

- Measure for 8 consecutive weeks against the baseline and the control group, then release the control group.
- Monthly pack review: retire packs with low value, tune thresholds, add new packs from the top “other” ticket categories.
- Add a second ITSM adapter only if the business plans to migrate tools.
- **Gate:** 44% reduction sustained for 8 weeks, or a documented gap analysis with the next packs that close it.

### Team

A core team of 4 to 6: product owner (service desk lead), 2 agent engineers (Windows and macOS), 1 cloud and integration engineer, 1 identity and security engineer (part time), plus a service desk analyst seconded during the pilot to review escalations.

## Risks and decisions for the IT lead

The biggest risk is that the twelve catalog issues are a smaller share of tickets than assumed; Phase 0 settles that before build money is spent.

| Risk | Effect | Mitigation |
| --- | --- | --- |
| Catalog issues are under 55% of tickets | 44% is not reachable from these twelve alone | Measure in Phase 0; add packs for the next largest “other” categories in Phase 5 |
| A faulty pack harms devices | Data loss or outages, loss of trust | Risk classes, protected paths, quarantine, rings, auto-pause at 5% failure, kill switch |
| Users ignore reboot prompts | Update reboot packs stall | Policy deadlines with countdown; reporting to managers for repeat snoozers |
| Identity permissions are too broad | Self-service reset becomes an attack path | Administrative-unit scoping, privileged exclusion, rate limits, SIEM alerts |
| Agent conflicts with EDR or other management tools | Blocked actions or false detections | Publisher allow-listing, joint testing with the security team in Phase 1 |
| Tickets still arrive by phone and email | Reduction under-measured or under-achieved | Nightly join to catch misses; service desk scripts that point users to self-help |
| Employee privacy concerns | Rollout delays | Published access charter, Activity tab, early consultation |

### Build or buy

Commercial digital employee experience platforms (for example Nexthink, ControlUp, 1E or Lakeside SysTrack) already offer endpoint telemetry and remediation scripts. They are worth a 2-week evaluation in Phase 0: if one covers most of the agent layer, ZeroWait’s own scope shrinks to the self-help experience, the connector hub and the metrics model, which remain the parts that make the 44% measurable and ITSM-agnostic.

### Decisions to confirm

- [ ] Confirm the ITSM tool for the first adapter (assumed ServiceNow).
- [ ] Confirm the IdP and whether on-prem AD accounts are in scope for reset and unlock.
- [ ] Confirm the fleet mix and minimum OS versions.
- [ ] Approve the protected-path list and the default risk-class consent rules.
- [ ] Decide build vs buy for the agent layer after the Phase 0 evaluation.
- [ ] Approve the 5% control group for the measurement period.
- [ ] Confirm the required security tools and vendors (antivirus, EDR, web filter, DLP) and their thresholds for the security baseline.
- [ ] Decide whether non-compliant posture should feed Conditional Access and limit access.
