# Home Stream for Windows: runs it in the background with an icon by the clock, and starts it when you sign in.
# Started by Install-HomeStream.cmd (double-click it). Safe to run again: it rebuilds the tray app and restarts
# Home Stream, so it is also the way to restart after an update. Keep this file ASCII (Windows PowerShell 5.1).
$ErrorActionPreference = 'Stop'
$app = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path.TrimEnd('\')
$bin = Join-Path $env:LOCALAPPDATA 'HomeStream'
$exe = Join-Path $bin 'HomeStreamTray.exe'
function Say([string]$text, [string]$color = 'Gray') { Write-Host (' ' + $text) -ForegroundColor $color }

Write-Host ''
Say 'Home Stream setup' 'White'
Write-Host ''

# 1. Firewall: phones and TVs reach Home Stream on its port, on private networks only. Asks for admin only when the
#    rule is missing.
$port = 8420
try {
  $m = [regex]::Match((Get-Content -Raw (Join-Path $app 'config.json')), '"port"\s*:\s*(\d+)')
  if ($m.Success) { $port = [int]$m.Groups[1].Value }
} catch { }
if (-not (Get-NetFirewallRule -DisplayName 'HomeStream' -ErrorAction SilentlyContinue)) {
  Say 'Allowing Home Stream through Windows Firewall. Click Yes if Windows asks.'
  $rule = "New-NetFirewallRule -DisplayName HomeStream -Direction Inbound -Protocol TCP -LocalPort $port -Action Allow -Profile Private"
  try { Start-Process powershell -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList @('-NoProfile', '-Command', $rule) }
  catch { Say 'The firewall rule was not added, so phones may not reach this PC. Run this again and click Yes.' 'Yellow' }
}

# 2. Stop Home Stream where it runs now: the tray app (asked to quit, so it saves first), or a console window
#    (start.bat, or an older startup entry).
if (Get-Process HomeStreamTray -ErrorAction SilentlyContinue) {
  Say 'Stopping Home Stream ...'
  if (Test-Path $exe) { Start-Process -FilePath $exe -ArgumentList '--quit' }
  Get-Process HomeStreamTray -ErrorAction SilentlyContinue | Wait-Process -Timeout 20 -ErrorAction SilentlyContinue
  Get-Process HomeStreamTray -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
}
$pidFile = Join-Path $app 'data\server.pid'
$serverPid = 0
try { [void][int]::TryParse(([string](Get-Content -Raw $pidFile)).Trim(), [ref]$serverPid) } catch { }
if ($serverPid -gt 0) {
  $node = Get-CimInstance Win32_Process -Filter "ProcessId=$serverPid" -ErrorAction SilentlyContinue
  if ($node -and $node.Name -eq 'node.exe' -and $node.CommandLine -match 'server\.js') {
    Say 'Closing the Home Stream window that runs now ...'
    $parent = Get-CimInstance Win32_Process -Filter "ProcessId=$($node.ParentProcessId)" -ErrorAction SilentlyContinue
    $ErrorActionPreference = 'Continue'
    & taskkill.exe /PID $serverPid /T /F 2>&1 | Out-Null
    $ErrorActionPreference = 'Stop'
    if ($parent -and $parent.Name -eq 'cmd.exe' -and $parent.CommandLine -match 'server\.js|start\.bat|Home ?Stream') {
      Stop-Process -Id $parent.ProcessId -Force -ErrorAction SilentlyContinue
    }
    Start-Sleep -Seconds 1
  }
}

# 3. Build the tray app with the C# compiler that comes with Windows (.NET Framework 4): nothing is downloaded.
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { $csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe' }
if (-not (Test-Path $csc)) { throw 'The C# compiler that comes with Windows (.NET Framework 4) was not found.' }
New-Item -ItemType Directory -Force -Path $bin | Out-Null
$ico = Join-Path $bin 'HomeStream.ico'
[IO.File]::WriteAllBytes($ico, [Convert]::FromBase64String((Get-Content -Raw (Join-Path $PSScriptRoot 'HomeStream.ico.b64'))))
Say 'Building the Home Stream tray app ...'
$src = Join-Path $PSScriptRoot 'HomeStreamTray.cs'
$ErrorActionPreference = 'Continue'
$built = & $csc /nologo /target:winexe /optimize+ "/out:$exe" "/win32icon:$ico" "/resource:$ico,HomeStream.ico" `
  /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Management.dll $src 2>&1
$code = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
if ($code -ne 0) { $built | ForEach-Object { Say ([string]$_) 'Red' }; throw 'Building the tray app failed.' }

# 4. Start when you sign in to Windows, without a console window. Older startup entries that opened one are moved
#    to data\old-startup. A Start menu entry (Home Stream) starts it by hand.
$startup = [Environment]::GetFolderPath('Startup')
Get-ChildItem -LiteralPath $startup -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -match 'home ?stream' } | ForEach-Object {
  $old = Join-Path $app 'data\old-startup'
  New-Item -ItemType Directory -Force -Path $old | Out-Null
  Move-Item -LiteralPath $_.FullName -Destination (Join-Path $old $_.Name) -Force
  Say ("Moved the old startup entry '" + $_.Name + "' to data\old-startup")
}
if (-not (Test-Path 'HKCU:\Software\HomeStream')) { New-Item -Path 'HKCU:\Software\HomeStream' | Out-Null }
Set-ItemProperty -Path 'HKCU:\Software\HomeStream' -Name 'AppDir' -Value $app
Set-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'HomeStream' -Value ('"{0}" --dir "{1}"' -f $exe, $app)
$shell = New-Object -ComObject WScript.Shell
$lnk = $shell.CreateShortcut((Join-Path ([Environment]::GetFolderPath('Programs')) 'Home Stream.lnk'))
$lnk.TargetPath = $exe
$lnk.Arguments = ('--dir "{0}"' -f $app)
$lnk.WorkingDirectory = $bin
$lnk.IconLocation = "$exe,0"
$lnk.Description = 'Home Stream'
$lnk.Save()

# 5. Start it.
Start-Process -FilePath $exe -ArgumentList ('--dir "{0}" --installed' -f $app)
Write-Host ''
Say 'Done. Home Stream now runs in the background, with its icon by the clock (bottom right).' 'Green'
Say 'Right-click the icon to open Home Stream, copy the address for phones, or restart it.' 'Green'
Say 'It starts by itself when you sign in to Windows. No icon? Click the ^ arrow next to the clock.' 'Green'
Start-Sleep -Seconds 6
