# Installs the Tally tray app for this Windows user (no admin needed).
$ErrorActionPreference = 'Stop'
$src = Split-Path -Parent $MyInvocation.MyCommand.Path
$dest = Join-Path $env:LOCALAPPDATA 'TallyTray'
Write-Host "`n  Tally for the Windows taskbar`n  ------------------------------"

# stop a running copy so files can be replaced
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -like '*TallyTray.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }

New-Item -ItemType Directory -Force -Path $dest | Out-Null
Copy-Item (Join-Path $src 'TallyTray.ps1'), (Join-Path $src 'tally.ico') -Destination $dest -Force
Get-ChildItem $dest -File | Unblock-File

# WebView2 connector files for the borderless window (the WebView2 engine itself ships with Windows 11)
$wv2 = Join-Path $dest 'wv2'
if (-not (Test-Path (Join-Path $wv2 'Microsoft.Web.WebView2.WinForms.dll'))) {
  Write-Host "  Downloading Microsoft WebView2 files for the borderless window..."
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $tmp = Join-Path $env:TEMP ('tally-wv2-' + [guid]::NewGuid())
    New-Item -ItemType Directory -Force -Path $tmp | Out-Null
    $zip = Join-Path $tmp 'webview2.zip'
    Invoke-WebRequest -Uri 'https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2' -OutFile $zip -UseBasicParsing
    Expand-Archive -Path $zip -DestinationPath (Join-Path $tmp 'pkg') -Force
    New-Item -ItemType Directory -Force -Path $wv2 | Out-Null
    $pkg = Join-Path $tmp 'pkg'
    foreach ($name in 'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll') {
      $f = Get-ChildItem -Path (Join-Path $pkg 'lib') -Recurse -Filter $name | Where-Object { $_.FullName -match '\\net4' } | Sort-Object FullName | Select-Object -First 1
      if (-not $f) { throw "$name not found in the package" }
      Copy-Item $f.FullName $wv2 -Force
    }
    $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'win-arm64' } elseif ([Environment]::Is64BitProcess) { 'win-x64' } else { 'win-x86' }
    Copy-Item (Join-Path $pkg "runtimes\$arch\native\WebView2Loader.dll") $wv2 -Force
    Get-ChildItem $wv2 -File | Unblock-File
    Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host "  Done."
  } catch {
    Write-Host "  Couldn't get the WebView2 files ($($_.Exception.Message))." -ForegroundColor Yellow
    Write-Host "  Tally will use a regular Edge window instead. Run this installer again later to retry."
    Remove-Item $wv2 -Recurse -Force -ErrorAction SilentlyContinue
  }
}

$cfgPath = Join-Path $dest 'tally-tray.json'
$cfg = if (Test-Path $cfgPath) { Get-Content $cfgPath -Raw | ConvertFrom-Json } else { [pscustomobject]@{ appUrl = 'https://peekmeek.github.io/Finance-App/'; workerUrl = ''; widgetKey = '' } }
$a = Read-Host "  Tally address [$($cfg.appUrl)]"; if ($a) { $cfg.appUrl = $a.Trim() }
Write-Host "`n  Optional: show 'money left' when you hover the icon."
Write-Host "  Uses the worker URL and widget key from Tally -> Settings -> Home-screen widget. Press Enter to skip."
$w = Read-Host "  Worker URL [$($cfg.workerUrl)]"; if ($w) { $cfg.workerUrl = $w.Trim().TrimEnd('/') }
$k = Read-Host "  Widget key [$(if ($cfg.widgetKey) { 'keep current' } else { 'none' })]"; if ($k) { $cfg.widgetKey = $k.Trim() }
$cfg | ConvertTo-Json | Set-Content -Path $cfgPath -Encoding UTF8

# hidden launcher (no console window flash)
$vbs = Join-Path $dest 'TallyTray.vbs'
$ps1 = Join-Path $dest 'TallyTray.ps1'
Set-Content -Path $vbs -Encoding ASCII -Value ('CreateObject("WScript.Shell").Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""' + $ps1 + '""", 0, False')

$ws = New-Object -ComObject WScript.Shell
function New-TallyShortcut($path) {
  $l = $ws.CreateShortcut($path)
  $l.TargetPath = "$env:WINDIR\System32\wscript.exe"; $l.Arguments = '"' + $vbs + '"'
  $l.IconLocation = (Join-Path $dest 'tally.ico'); $l.WorkingDirectory = $dest; $l.Description = 'Tally'; $l.Save()
}
New-TallyShortcut (Join-Path ([Environment]::GetFolderPath('Programs')) 'Tally.lnk')
$s = Read-Host "`n  Start Tally when Windows starts? [Y/n]"
if ($s -notmatch '^[nN]') { New-TallyShortcut (Join-Path ([Environment]::GetFolderPath('Startup')) 'Tally.lnk') }

Start-Process "$env:WINDIR\System32\wscript.exe" -ArgumentList ('"' + $vbs + '"')
Write-Host "`n  Done! Tally is now by your clock (check the ^ overflow arrow if you don't see it)."
Write-Host "  First time: click it, then Settings -> Sync between devices -> Join household with your code.`n"
