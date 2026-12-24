# Home Stream TV app: build, sign and install it on the Samsung TV.
#
# Before the first run, on the TV: Apps > type 12345 > Developer Mode On > Host PC IP = this PC's address > restart TV.
# Run:  powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\tv\install-tv.ps1 -TvIp <TV_LAN_IP>
# Optional: -Server http://<PC_LAN_IP>:8420  -Outside https://<your-name>.duckdns.org:8443
# Add -Reinstall if the TV already has a copy installed from a different PC (removes old copy first).
#
# What it does (each step is skipped when already done):
#   1. Installs Samsung's Tizen Studio command-line tools into tools\tv\tizen-studio (about 300 MB, no admin needed).
#   2. Makes a signing certificate (Tizen developer certificate; a 2018 TV doesn't need a Samsung account) and keeps
#      it, with its password, in tools\tv\cert. Keep that folder: updates must be signed with the same certificate.
#   3. Packages tools\tv\app into HomeStream.wgt, with this PC's Home Stream address.
#   4. Connects to the TV, installs the app and opens it.
# Everything is logged to tools\tv\install-log.txt.
param(
  [string]$TvIp = '',
  [string]$Server = '',
  [string]$Outside = '',
  [switch]$NoLaunch,
  [switch]$Reinstall
)
if (-not $TvIp) { throw 'Pass your Samsung TV IP address, e.g. -TvIp 192.168.1.150' }
if (-not $Server) {
  $lan = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.PrefixOrigin -ne 'WellKnown' } | Select-Object -First 1).IPAddress
  if (-not $lan) { throw 'Could not auto-detect LAN IP. Pass -Server http://<PC_LAN_IP>:8420' }
  $Server = "http://${lan}:8420"
}
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # Invoke-WebRequest is very slow with its progress bar
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$sdk = Join-Path $here 'tizen-studio'
$tizen = Join-Path $sdk 'tools\ide\bin\tizen.bat'
$sdb = Join-Path $sdk 'tools\sdb.exe'
$certDir = Join-Path $here 'cert'
$profileName = 'HomeStream'
$appId = 'HomeStrm01.HomeStream'
$log = Join-Path $here 'install-log.txt'

function Say($m) { $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $m"; Write-Host $line; Add-Content -Path $log -Value $line }
$script:secret = $null
function Run($exe, [string[]]$argv) {
  $shown = $argv | ForEach-Object { if ($script:secret -and $_ -eq $script:secret) { '***' } else { $_ } }
  Say "> $(Split-Path -Leaf $exe) $($shown -join ' ')"
  $out = & $exe @argv 2>&1 | Out-String
  Add-Content -Path $log -Value $out.TrimEnd()
  Write-Host $out.TrimEnd()
  if ($LASTEXITCODE -ne 0) { throw "$(Split-Path -Leaf $exe) failed (exit $LASTEXITCODE)" }
  return $out
}

Say "---- Home Stream TV install: TV $TvIp, server $Server"

# ---------------------------------------------------------------- 1. Tizen Studio CLI
if (-not (Test-Path $tizen)) {
  Say 'Tizen Studio command-line tools not found: downloading.'
  $base = 'https://download.tizen.org/sdk/Installer/'
  $index = Invoke-WebRequest $base -UseBasicParsing
  $versions = [regex]::Matches($index.Content, 'tizen-studio_(\d+\.\d+(?:\.\d+)?)/') | ForEach-Object { $_.Groups[1].Value } |
    Sort-Object -Unique | Sort-Object { [version]$_ } -Descending
  $installer = $null
  foreach ($v in $versions) {
    $name = "web-cli_Tizen_Studio_${v}_windows-64.exe"
    $dest = Join-Path $env:TEMP $name
    try {
      Say "Trying $base`tizen-studio_$v/$name"
      Invoke-WebRequest "${base}tizen-studio_$v/$name" -OutFile $dest -UseBasicParsing
      $installer = $dest; break
    } catch { Say "  not available: $($_.Exception.Message)" }
  }
  if (-not $installer) { throw 'Could not download the Tizen Studio CLI installer.' }
  Say "Installing into $sdk (this takes a few minutes)"
  $env:__COMPAT_LAYER = 'RunAsInvoker'   # the installer asks for admin; it doesn't need it for this folder
  $p = Start-Process -FilePath $installer -ArgumentList @('--accept-license', "`"$sdk`"") -Wait -PassThru -NoNewWindow
  Say "Installer exit code $($p.ExitCode)"
  if (-not (Test-Path $tizen)) { throw "Tizen CLI still missing at $tizen" }
}
Say "Tizen CLI: $tizen"

# ---------------------------------------------------------------- 2. signing certificate + profile
New-Item -ItemType Directory -Force -Path $certDir | Out-Null
$pwFile = Join-Path $certDir 'password.txt'
$p12 = Join-Path $certDir 'HomeStream-author.p12'
if (-not (Test-Path $pwFile)) {
  $chars = [char[]]'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  $pw = -join (1..20 | ForEach-Object { $chars[(Get-Random -Maximum $chars.Length)] })
  Set-Content -Path $pwFile -Value $pw -NoNewline
}
$pw = (Get-Content $pwFile -Raw).Trim()
$script:secret = $pw
if (-not (Test-Path $p12)) {
  Run $tizen @('certificate', '-a', 'HomeStream', '-p', $pw, '-c', 'US', '-n', 'Home Stream', '-f', 'HomeStream-author') | Out-Null
  $made = Get-ChildItem -Path (Split-Path $sdk -Parent) -Recurse -Filter 'HomeStream-author.p12' -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -ne $p12 } | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if (-not $made) { $made = Get-ChildItem -Path $env:USERPROFILE -Recurse -Filter 'HomeStream-author.p12' -ErrorAction SilentlyContinue | Select-Object -First 1 }
  if (-not $made) { throw 'The certificate was made but its file was not found.' }
  Copy-Item $made.FullName $p12
  Say "Certificate kept at $p12"
}
$profiles = Run $tizen @('security-profiles', 'list')
if ($profiles -notmatch "(?m)^\s*$profileName\s") {   # match a profile row, not the loaded path line
  Run $tizen @('security-profiles', 'add', '-n', $profileName, '-a', $p12, '-p', $pw) | Out-Null
}

# ---------------------------------------------------------------- 3. package
$build = Join-Path $env:TEMP 'homestream-tv-build'
if (Test-Path $build) { Remove-Item -Recurse -Force $build }
Copy-Item -Recurse (Join-Path $here 'app') $build
$boot = Join-Path $build 'boot.js'
$bootText = (Get-Content $boot -Raw).Replace('http://192.168.1.100:8420', $Server)
if ($Outside) { $bootText = $bootText.Replace('https://your-name.duckdns.org:8443', $Outside) }
Set-Content -Path $boot -Value $bootText -NoNewline
Run $tizen @('package', '-t', 'wgt', '-s', $profileName, '--', $build) | Out-Null
$wgt = Get-ChildItem -Path $build -Filter '*.wgt' | Select-Object -First 1
if (-not $wgt) { throw 'Packaging made no .wgt file.' }
Copy-Item $wgt.FullName (Join-Path $here 'HomeStream.wgt') -Force
Say "Package: $(Join-Path $here 'HomeStream.wgt')"

# ---------------------------------------------------------------- 4. install on the TV
Run $sdb @('connect', $TvIp) | Out-Null
$devices = Run $sdb @('devices')
$serial = ($devices -split "`n" | Where-Object { $_ -match [regex]::Escape($TvIp) } | Select-Object -First 1) -replace '\s.*$', ''
if (-not $serial) { throw "The TV at $TvIp didn't connect. Is Developer Mode on with this PC's address, and was the TV restarted?" }
Say "TV: $serial"
try {
  if ($Reinstall) {
    Say 'Removing the copy already on the TV first (-Reinstall).'
    & $tizen uninstall -p $appId -s $serial 2>&1 | Out-String | ForEach-Object { Add-Content -Path $log -Value $_.TrimEnd(); Write-Host $_.TrimEnd() }
  }
  $out = Run $tizen @('install', '-n', 'HomeStream.wgt', '-s', $serial, '--', $here)
  # `tizen install` can end with exit code 0 even when the TV refused the package: read what it said.
  if ($out -match '(?i)fail' -and $out -notmatch '(?i)installed the package') {
    if ($out -match '(?i)certificate|signature|author') { throw 'The TV refused the app''s signature. If it already has Home Stream from another PC, run again with -Reinstall. TVs from 2023 on (Tizen 7+) need a Samsung certificate, which this installer does not create.' }
    throw 'The TV refused the install (see the output above).'
  }
  if (-not $NoLaunch) { Run $tizen @('run', '-p', $appId, '-s', $serial) | Out-Null }
  Say 'Done: Home Stream is installed on the TV.'
} finally {
  # leave nothing running in the background
  & $sdb disconnect $TvIp 2>&1 | Out-Null
  & $sdb kill-server 2>&1 | Out-Null
}
