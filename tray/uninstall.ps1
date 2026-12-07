# Removes the Tally tray app for this Windows user.
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -like '*TallyTray.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Remove-Item (Join-Path ([Environment]::GetFolderPath('Programs')) 'Tally.lnk'), (Join-Path ([Environment]::GetFolderPath('Startup')) 'Tally.lnk') -ErrorAction SilentlyContinue
Start-Sleep -Seconds 1
Remove-Item (Join-Path $env:LOCALAPPDATA 'TallyTray') -Recurse -Force -ErrorAction SilentlyContinue
Write-Host "`n  Tally tray removed. Your data is still on your other synced devices.`n"
