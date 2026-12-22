# Runs the agent with a normal user's rights and checks that it hands a blocked fix to IT.
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:RUNNER_TEMP 'zw-limited'
New-Item -ItemType Directory -Force $dir | Out-Null
$exe = (Resolve-Path ./zerowait.exe).Path
$cmd = Join-Path $dir 'run.cmd'
Set-Content -Encoding ascii $cmd "@`"$exe`" --state `"$dir\state`" fix service > `"$dir\out.json`" 2>&1`r`n@echo done > `"$dir\done.txt`""
Stop-Service Spooler
try {
  runas /trustlevel:0x20000 "cmd /c $cmd"
  for ($i = 0; $i -lt 60 -and -not (Test-Path "$dir\done.txt"); $i++) { Start-Sleep 1 }
  $raw = Get-Content -Raw "$dir\out.json"
  Write-Host $raw
  $o = $raw | ConvertFrom-Json
  if ($o.result -ne 'needs_admin' -or -not $o.ticket) { throw "expected needs_admin with a ticket, got $($o.result)" }
  if ((Get-Service Spooler).Status -ne 'Stopped') { throw 'the service should still be stopped' }
  Write-Host 'PASS a blocked fix becomes a request for IT'
} finally { Start-Service Spooler }
