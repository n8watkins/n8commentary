# Unregisters N8 Commentary's Chrome native messaging host and removes the
# launcher that install.ps1 built in native\. Synchronous; prints what it did.
# The checkout, its settings, OBS and the Chrome extension are left alone.
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$key = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.n8tray.commentary'
$native = Join-Path $root 'native'
$ours = @(([IO.Path]::GetFullPath($native).TrimEnd('\') + '\'), ([IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'N8Commentary')).TrimEnd('\') + '\'))

if (Test-Path -LiteralPath $key) {
    $registered = [string](Get-Item -LiteralPath $key).GetValue('')
    $full = if ($registered) { [IO.Path]::GetFullPath($registered) } else { '' }
    if (-not ($ours | Where-Object { $full.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) })) {
        throw "The registered host ($registered) belongs to another Commentary folder; run that folder's uninstall.ps1."
    }
    Remove-Item -LiteralPath $key
    Write-Output "Chrome native host unregistered ($registered)."
} else {
    Write-Output 'No Chrome native host was registered.'
}

if (Test-Path -LiteralPath $native) {
    $left = @()
    foreach ($file in @(Get-ChildItem -LiteralPath $native -File)) {
        try { Remove-Item -LiteralPath $file.FullName } catch { $left += $file.Name }
    }
    if ($left.Count -gt 0) { Write-Warning "Close Chrome to release $($left -join ', '), then run uninstall.ps1 again." }
    else { Remove-Item -LiteralPath $native; Write-Output "Removed $native." }
}
