# Tally tray — puts Tally next to the clock.
#   Left-click  : pop up the mini Tally above the taskbar (click anywhere else to hide it)
#   Hover       : "$1,851 left of $4,298" (if a worker URL + widget key are set in tally-tray.json)
#   Right-click : Show · Open full Tally · Refresh · Start with Windows · Quit
# Runs from %LOCALAPPDATA%\TallyTray (put there by Install-TallyTray.cmd).

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

# One copy at a time
$mutex = New-Object System.Threading.Mutex($false, 'Local\TallyTray')
if (-not $mutex.WaitOne(0)) { exit }

Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class TallyWin {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
}
"@
[void][TallyWin]::SetProcessDPIAware()
[System.Windows.Forms.Application]::EnableVisualStyles()

# ---------- settings ----------
$cfgPath = Join-Path $here 'tally-tray.json'
$cfg = [pscustomobject]@{ appUrl = 'https://peekmeek.github.io/Finance-App/'; workerUrl = ''; widgetKey = '' }
if (Test-Path $cfgPath) { try { $cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json } catch {} }
$appUrl = $cfg.appUrl.TrimEnd('/') + '/'
$miniUrl = $appUrl + '?mini=1'
$profileDir = Join-Path $here 'EdgeProfile'

$browser = @(
  "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
  "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
  "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe",
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $browser) { [System.Windows.Forms.MessageBox]::Show('Tally needs Microsoft Edge or Google Chrome.', 'Tally'); exit }

# ---------- flyout window ----------
$script:proc = $null
$script:hwnd = [IntPtr]::Zero
$script:shownAt = [DateTime]::MinValue
$script:hiddenAt = [DateTime]::MinValue
$script:hadFocus = $false
$script:fgAtShow = [IntPtr]::Zero

function Get-Scale { $g = [System.Drawing.Graphics]::FromHwnd([IntPtr]::Zero); $s = $g.DpiX / 96; $g.Dispose(); return $s }
function Get-FlyoutRect {
  $s = Get-Scale
  $wa = [System.Windows.Forms.Screen]::FromPoint([System.Windows.Forms.Cursor]::Position).WorkingArea
  $w = [int](410 * $s); $h = [int][Math]::Min(780 * $s, $wa.Height - 24 * $s)
  $x = $wa.Right - $w - [int](12 * $s); $y = $wa.Bottom - $h - [int](12 * $s)
  return @{ X = $x; Y = $y; W = $w; H = $h }
}
function Test-Flyout { return ($script:proc -and -not $script:proc.HasExited -and $script:hwnd -ne [IntPtr]::Zero -and [TallyWin]::IsWindow($script:hwnd)) }
function Start-Flyout {
  $r = Get-FlyoutRect
  $edgeArgs = @("--app=$miniUrl", "--user-data-dir=`"$profileDir`"", "--window-size=$($r.W),$($r.H)", "--window-position=$($r.X),$($r.Y)",
                '--no-first-run', '--no-default-browser-check', '--disable-features=Translate,msEdgeSidebarV2')
  $script:proc = Start-Process -FilePath $browser -ArgumentList $edgeArgs -PassThru
  $script:hwnd = [IntPtr]::Zero
  for ($i = 0; $i -lt 60 -and $script:hwnd -eq [IntPtr]::Zero; $i++) {
    Start-Sleep -Milliseconds 100
    try { $script:proc.Refresh(); $script:hwnd = $script:proc.MainWindowHandle } catch {}
  }
}
function Show-Flyout {
  if (-not (Test-Flyout)) { Start-Flyout }
  if ($script:hwnd -eq [IntPtr]::Zero) { return }
  $r = Get-FlyoutRect
  [void][TallyWin]::SetWindowPos($script:hwnd, [IntPtr]::Zero, $r.X, $r.Y, $r.W, $r.H, 0x0040) # SWP_SHOWWINDOW
  [void][TallyWin]::ShowWindow($script:hwnd, 5)                                                  # SW_SHOW
  [void][TallyWin]::SetForegroundWindow($script:hwnd)
  $script:shownAt = Get-Date; $script:hadFocus = $false
  $script:fgAtShow = [TallyWin]::GetForegroundWindow()
}
function Hide-Flyout { if (Test-Flyout) { [void][TallyWin]::ShowWindow($script:hwnd, 0); $script:hiddenAt = Get-Date } }
function Toggle-Flyout {
  # A click on the icon first steals focus (which auto-hides the flyout) — don't pop it straight back up.
  if (((Get-Date) - $script:hiddenAt).TotalMilliseconds -lt 400) { return }
  if ((Test-Flyout) -and [TallyWin]::IsWindowVisible($script:hwnd)) { Hide-Flyout } else { Show-Flyout }
}
function Open-Full {
  # Your normal browser, where you already use Tally (it's synced, so it shows the same data)
  Start-Process $appUrl
  Hide-Flyout
}

# ---------- tray icon ----------
$icon = New-Object System.Windows.Forms.NotifyIcon
$icoPath = Join-Path $here 'tally.ico'
$icon.Icon = if (Test-Path $icoPath) { New-Object System.Drawing.Icon($icoPath) } else { [System.Drawing.SystemIcons]::Application }
$icon.Text = 'Tally'
$icon.Visible = $true

$startupLnk = Join-Path ([Environment]::GetFolderPath('Startup')) 'Tally.lnk'
$menu = New-Object System.Windows.Forms.ContextMenuStrip
$miShow = $menu.Items.Add('Show Tally'); $miShow.Font = New-Object System.Drawing.Font($miShow.Font, [System.Drawing.FontStyle]::Bold)
$miFull = $menu.Items.Add('Open full Tally')
$miRefresh = $menu.Items.Add('Refresh')
[void]$menu.Items.Add('-')
$miStartup = New-Object System.Windows.Forms.ToolStripMenuItem('Start with Windows'); [void]$menu.Items.Add($miStartup)
[void]$menu.Items.Add('-')
$miQuit = $menu.Items.Add('Quit')
$icon.ContextMenuStrip = $menu
$menu.add_Opening({ $miStartup.Checked = Test-Path $startupLnk })

$miShow.add_Click({ Show-Flyout })
$miFull.add_Click({ Open-Full })
$miRefresh.add_Click({ Show-Flyout; Start-Sleep -Milliseconds 150; [System.Windows.Forms.SendKeys]::SendWait('{F5}'); Update-Summary })
$miStartup.add_Click({
  if (Test-Path $startupLnk) { Remove-Item $startupLnk -Force }
  else {
    $ws = New-Object -ComObject WScript.Shell; $l = $ws.CreateShortcut($startupLnk)
    $l.TargetPath = "$env:WINDIR\System32\wscript.exe"; $l.Arguments = '"' + (Join-Path $here 'TallyTray.vbs') + '"'
    $l.IconLocation = $icoPath; $l.WorkingDirectory = $here; $l.Description = 'Tally'; $l.Save()
  }
})
$icon.add_MouseUp({ param($s, $e) if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) { Toggle-Flyout } })

# ---------- hover summary from your worker ----------
function Update-Summary {
  if (-not $cfg.workerUrl -or -not $cfg.widgetKey) { return }
  try {
    $d = Invoke-RestMethod -Uri ($cfg.workerUrl.TrimEnd('/') + '/summary') -Headers @{ 'X-Tally-Key' = $cfg.widgetKey } -TimeoutSec 10
    $left = [Math]::Round([double]$d.left); $bud = [Math]::Round([double]$d.budgeted)
    $txt = if ($left -ge 0) { "Tally - `${0:N0} left of `${1:N0}" -f $left, $bud } else { "Tally - `${0:N0} over budget" -f (-$left) }
    $icon.Text = $txt.Substring(0, [Math]::Min(63, $txt.Length))
  } catch { $icon.Text = 'Tally' }
}

# ---------- timers ----------
$blur = New-Object System.Windows.Forms.Timer; $blur.Interval = 250
$blur.add_Tick({
  if (-not (Test-Flyout) -or -not [TallyWin]::IsWindowVisible($script:hwnd)) { return }
  if (((Get-Date) - $script:shownAt).TotalMilliseconds -lt 400) { return }
  $fg = [TallyWin]::GetForegroundWindow()
  if ($fg -eq $script:hwnd) { $script:hadFocus = $true; return }
  # Hide once you click somewhere else — either after the flyout had focus, or if focus moved on from where it was.
  if ($script:hadFocus -or $fg -ne $script:fgAtShow) { Hide-Flyout }
})
$blur.Start()
$sum = New-Object System.Windows.Forms.Timer; $sum.Interval = 15 * 60 * 1000
$sum.add_Tick({ Update-Summary }); $sum.Start()
Update-Summary

$ctx = New-Object System.Windows.Forms.ApplicationContext
$miQuit.add_Click({
  $blur.Stop(); $sum.Stop()
  if (Test-Flyout) { try { $script:proc.CloseMainWindow() | Out-Null } catch {} }
  $icon.Visible = $false; $icon.Dispose(); $ctx.ExitThread()
})
[System.Windows.Forms.Application]::Run($ctx)
$mutex.ReleaseMutex()
