# Stops the agent the way Ctrl+Break does and checks that the demo leaves nothing broken behind.
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:RUNNER_TEMP 'zw-stop'
New-Item -ItemType Directory -Force $dir | Out-Null
# Automatic fixes are off, so only the cleanup can start the print service again.
Set-Content -Encoding ascii "$dir\state.json" '{"settings":{"auto_fix":false},"next_ticket":1}'
$p = Start-Process (Resolve-Path ./zerowait.exe).Path -ArgumentList '--demo', '--no-open', '--port', '47611', '--state', $dir -PassThru
for ($i = 0; $i -lt 60; $i++) { try { (New-Object Net.Sockets.TcpClient).Connect('127.0.0.1', 47611); break } catch { Start-Sleep 1 } }
Start-Sleep 3
$left = Join-Path ([IO.Path]::GetTempPath()) 'ZeroWaitDemo'
New-Item -ItemType Directory -Force $left | Out-Null
Stop-Service Spooler
# A helper process sends the signal, because it has to leave its own console to do so.
$code = 'Add-Type -Name K -Namespace W -MemberDefinition ''[DllImport("kernel32.dll")] public static extern bool FreeConsole(); [DllImport("kernel32.dll")] public static extern bool AttachConsole(uint p); [DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(IntPtr h, bool a); [DllImport("kernel32.dll")] public static extern bool GenerateConsoleCtrlEvent(uint e, uint g);''; [W.K]::FreeConsole(); [W.K]::AttachConsole(' + $p.Id + '); [W.K]::GenerateConsoleCtrlEvent(1, 0)'
Start-Process powershell -ArgumentList '-NoProfile', '-EncodedCommand', ([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($code))) -WindowStyle Hidden
$watch = [Diagnostics.Stopwatch]::StartNew()
$ended = $p.WaitForExit(30000)
Write-Host "stopped: $ended after $([int]$watch.Elapsed.TotalSeconds) s, print service: $((Get-Service Spooler).Status), demo files left: $(Test-Path $left)"
if (-not $ended) { $p.Kill() }
$bad = -not $ended -or (Get-Service Spooler).Status -ne 'Running' -or (Test-Path $left)
Start-Service Spooler
if ($bad) { throw 'the agent did not clean up' }
Write-Host 'PASS the print service is running again and the demo files are gone'
