param([switch]$RemoveFiles, [switch]$Rollback, [switch]$DesktopWorker)
$ErrorActionPreference = 'Stop'
if (-not $DesktopWorker) {
    $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $command = '"{0}" -NoProfile -ExecutionPolicy Bypass -File "{1}" -DesktopWorker' -f $powershell, $PSCommandPath
    if ($RemoveFiles) { $command += ' -RemoveFiles' }
    if ($Rollback) { $command += ' -Rollback' }
    $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
    $started = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $command; ProcessStartupInformation = $startup }
    if ($started.ReturnValue -ne 0) { throw 'Desktop uninstall worker could not start.' }
    Write-Output 'Desktop worker started. Run with -DesktopWorker from a regular PowerShell window for synchronous diagnostics.'
    return
}
$directory = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'N8Commentary')).TrimEnd('\')
$prefix = $directory + '\'
$key = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.n8tray.commentary'
$receiptPath = Join-Path $directory 'installation.json'
$receipt = if (Test-Path -LiteralPath $receiptPath) { Get-Content -LiteralPath $receiptPath -Raw | ConvertFrom-Json } else { $null }
$statePath = Join-Path $directory 'install-state.json'
if ($Rollback) {
    if ($RemoveFiles) { throw 'Rollback cannot remove installation files.' }
    $receipt = Get-Content -LiteralPath $receiptPath -Raw | ConvertFrom-Json
    $previous = [string]$receipt.previousManifest
    if (-not $previous -or -not ([IO.Path]::GetFullPath($previous)).StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $previous -PathType Leaf)) { throw 'No valid previous host manifest is available.' }
    $null = New-Item -Path $key -Force
    Set-Item -LiteralPath $key -Value $previous
    if ($receipt.previousLocation -and (Test-Path -LiteralPath $receipt.previousLocation.controllerRoot -PathType Container)) {
        foreach ($metadataPath in @($statePath, $receipt.sourceLocationPath) | Where-Object { $_ }) {
            [IO.File]::WriteAllText($metadataPath, ($receipt.previousLocation | ConvertTo-Json))
        }
    } else {
        foreach ($metadataPath in @($statePath, $receipt.sourceLocationPath) | Where-Object { $_ }) { Remove-Item -LiteralPath $metadataPath -ErrorAction SilentlyContinue }
    }
    Write-Output 'Previous native host registration restored. Match the desktop and extension versions before reconnecting.'
    return
}
if (Test-Path -LiteralPath $key) {
    $registered = [string](Get-Item -LiteralPath $key).GetValue('')
    if (-not ([IO.Path]::GetFullPath($registered)).StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { throw 'Registration points outside this installation; refusing to remove it.' }
    Remove-Item -LiteralPath $key
}
if ($RemoveFiles -and (Test-Path -LiteralPath $directory)) {
    # Never remove active binaries or a computed directory outside our named app root.
    $active = @(Get-CimInstance Win32_Process | Where-Object { ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) -or ($_.CommandLine -and $_.CommandLine.IndexOf($prefix, [StringComparison]::OrdinalIgnoreCase) -ge 0) })
    if ($active.Count -gt 0) { throw 'Close the Chrome native connection before removing installed files.' }
    if ((Split-Path $directory -Leaf) -ne 'N8Commentary' -or (Split-Path $directory -Parent) -ne [IO.Path]::GetFullPath($env:LOCALAPPDATA).TrimEnd('\')) { throw 'Unexpected installation path.' }
    Remove-Item -LiteralPath $directory -Recurse -Force
}
foreach ($metadataPath in @($statePath, $receipt.sourceLocationPath) | Where-Object { $_ }) { Remove-Item -LiteralPath $metadataPath -ErrorAction SilentlyContinue }
Write-Output 'Native host unregistered. The checkout, OBS, and Chrome extension were left unchanged.'
