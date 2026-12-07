# Tally tray — puts Tally next to the clock.
#   Left-click  : pop up the mini Tally above the taskbar (click anywhere else to hide it)
#   Hover       : "$1,851 left of $4,298" (if a worker URL + widget key are set in tally-tray.json)
#   Right-click : Show · Open full Tally · Refresh · Start with Windows · Quit
# Runs from %LOCALAPPDATA%\TallyTray (put there by Install-TallyTray.cmd).
# Uses a borderless WebView2 window when the WebView2 files are present (the installer fetches them),
# otherwise falls back to an Edge app window.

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
  [DllImport("dwmapi.dll")] public static extern int DwmSetWindowAttribute(IntPtr h, int attr, ref int value, int size);
}
"@
Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @"
public class TallyFlyout : System.Windows.Forms.Form {
  // Drop shadow + tool window (no taskbar button)
  protected override System.Windows.Forms.CreateParams CreateParams {
    get { var cp = base.CreateParams; cp.ClassStyle |= 0x20000; cp.ExStyle |= 0x80; return cp; }
  }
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

$wv2Dir = Join-Path $here 'wv2'
$useWebView = $false
if (Test-Path (Join-Path $wv2Dir 'Microsoft.Web.WebView2.WinForms.dll')) {
  try {
    $env:PATH = "$wv2Dir;$env:PATH"
    Add-Type -Path (Join-Path $wv2Dir 'Microsoft.Web.WebView2.Core.dll')
    Add-Type -Path (Join-Path $wv2Dir 'Microsoft.Web.WebView2.WinForms.dll')
    try { [Microsoft.Web.WebView2.Core.CoreWebView2Environment]::SetLoaderDllFolderPath($wv2Dir) } catch {}
    $useWebView = $true
  } catch { $useWebView = $false }
}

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
function Open-Full([string]$tab = 'overview') {
  # Your normal browser, where you already use Tally (it's synced, so it shows the same data)
  Start-Process ($appUrl + '#' + $tab)
  Hide-Flyout
}

if ($useWebView) {
  # ----- borderless WebView2 window -----
  $form = New-Object TallyFlyout
  $form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
  $form.ShowInTaskbar = $false
  $form.TopMost = $true
  $form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
  $form.BackColor = [System.Drawing.Color]::FromArgb(5, 10, 23)
  $form.Text = 'Tally'
  $wv = New-Object Microsoft.Web.WebView2.WinForms.WebView2
  $wv.Dock = [System.Windows.Forms.DockStyle]::Fill
  $wv.DefaultBackgroundColor = $form.BackColor
  $props = New-Object Microsoft.Web.WebView2.WinForms.CoreWebView2CreationProperties
  $props.UserDataFolder = Join-Path $here 'WebView2Data'
  $wv.CreationProperties = $props
  $form.Controls.Add($wv)
  $form.add_HandleCreated({
    # Windows 11: rounded corners and a thin navy outline (ignored on Windows 10)
    $round = 2; [void][TallyWin]::DwmSetWindowAttribute($form.Handle, 33, [ref]$round, 4)
    $border = 0x004B2A1A; [void][TallyWin]::DwmSetWindowAttribute($form.Handle, 34, [ref]$border, 4)
  })
  $wv.add_CoreWebView2InitializationCompleted({
    param($s, $e)
    if (-not $e.IsSuccess) { [System.Windows.Forms.MessageBox]::Show("Couldn't start the Tally window: $($e.InitializationException.Message)", 'Tally'); return }
    $wv.CoreWebView2.Settings.AreDefaultContextMenusEnabled = $false
    $wv.CoreWebView2.Settings.IsZoomControlEnabled = $false
    $wv.CoreWebView2.Settings.IsStatusBarEnabled = $false
    # Links that open new windows go to your normal browser
    $wv.CoreWebView2.add_NewWindowRequested({ param($s2, $e2) $e2.Handled = $true; Start-Process $e2.Uri; Hide-Flyout })
  })
  $wv.add_WebMessageReceived({
    param($s, $e)
    $msg = ''
    try { $msg = $e.TryGetWebMessageAsString() } catch {}
    if ($msg -eq 'hide') { Hide-Flyout }
    elseif ($msg -eq 'quit') { Quit-Tray }
    elseif ($msg -like 'full:*') { Open-Full ($msg.Substring(5)) }
  })
  # Click anywhere else → hide, like a system flyout. Tally's own pop-ups (confirm boxes, file picker)
  # are separate little windows, so check who has focus a moment later before hiding.
  $deact = New-Object System.Windows.Forms.Timer; $deact.Interval = 150
  $deact.add_Tick({
    $deact.Stop()
    if ($form.ContainsFocus) { return }
    $fg = [TallyWin]::GetForegroundWindow(); [uint32]$fgPid = 0; [void][TallyWin]::GetWindowThreadProcessId($fg, [ref]$fgPid)
    $name = ''; try { $name = (Get-Process -Id $fgPid -ErrorAction Stop).ProcessName } catch {}
    if ($fgPid -eq $PID -or $name -eq 'msedgewebview2') { return }
    Hide-Flyout
  })
  $form.add_Deactivate({ $deact.Stop(); $deact.Start() })
  $form.add_FormClosing({ param($s, $e) if ($e.CloseReason -eq [System.Windows.Forms.CloseReason]::UserClosing -and -not $script:quitting) { $e.Cancel = $true; Hide-Flyout } })
  $wv.Source = [Uri]$miniUrl

  function Test-Flyout { return $true }
  function Show-Flyout {
    $r = Get-FlyoutRect
    $form.SetBounds($r.X, $r.Y, $r.W, $r.H)
    $form.Show(); $form.Activate(); [void][TallyWin]::SetForegroundWindow($form.Handle)
    $script:shownAt = Get-Date
    try { [void]$wv.CoreWebView2.ExecuteScriptAsync('window.tallyShown && window.tallyShown()') } catch {}
  }
  function Hide-Flyout { if ($form.Visible) { $form.Hide(); $script:hiddenAt = Get-Date } }
  function Test-FlyoutVisible { return $form.Visible }
  function Refresh-Flyout { try { $wv.Reload() } catch {} }
}
else {
  # ----- fallback: Edge app window -----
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
    [void][TallyWin]::SetWindowPos($script:hwnd, [IntPtr]::Zero, $r.X, $r.Y, $r.W, $r.H, 0x0040)
    [void][TallyWin]::ShowWindow($script:hwnd, 5)
    [void][TallyWin]::SetForegroundWindow($script:hwnd)
    $script:shownAt = Get-Date; $script:hadFocus = $false
    $script:fgAtShow = [TallyWin]::GetForegroundWindow()
  }
  function Hide-Flyout { if (Test-Flyout) { [void][TallyWin]::ShowWindow($script:hwnd, 0); $script:hiddenAt = Get-Date } }
  function Test-FlyoutVisible { return ((Test-Flyout) -and [TallyWin]::IsWindowVisible($script:hwnd)) }
  function Refresh-Flyout { Show-Flyout; Start-Sleep -Milliseconds 150; [System.Windows.Forms.SendKeys]::SendWait('{F5}') }
}
function Toggle-Flyout {
  # A click on the icon first takes focus away (which hides the flyout) — don't pop it straight back up.
  if (((Get-Date) - $script:hiddenAt).TotalMilliseconds -lt 400) { return }
  if (Test-FlyoutVisible) { Hide-Flyout } else { Show-Flyout }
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
$miFull.add_Click({ Open-Full 'overview' })
$miRefresh.add_Click({ Refresh-Flyout; Update-Summary })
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
  if ($useWebView) { return }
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
$script:quitting = $false
function Quit-Tray {
  $script:quitting = $true
  $blur.Stop(); $sum.Stop()
  if ($useWebView) { try { $wv.Dispose(); $form.Close() } catch {} }
  elseif (Test-Flyout) { try { $script:proc.CloseMainWindow() | Out-Null } catch {} }
  $icon.Visible = $false; $icon.Dispose(); $ctx.ExitThread()
}
$miQuit.add_Click({ Quit-Tray })
[System.Windows.Forms.Application]::Run($ctx)
$mutex.ReleaseMutex()
