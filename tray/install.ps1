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
