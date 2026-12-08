# Unregisters N8 Commentary's Chrome native messaging host and removes the
# launcher that install.ps1 built in native\, and Traybay's manifest for this
# folder. Synchronous; prints what it did.
# The checkout, its settings, OBS and the Chrome extension are left alone.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'packaging.ps1')
$root = $PSScriptRoot
$key = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\dev.n8builds.commentary'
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

# The old registration (contract 2 era), if a previous release left it; removed
# with the cleanup in packaging.ps1 in the first release after Traybay R2.
Remove-CommentaryOldNativeHost

if (Test-Path -LiteralPath $native) {
    $left = @()
    foreach ($file in @(Get-ChildItem -LiteralPath $native -File)) {
        try { Remove-Item -LiteralPath $file.FullName } catch { $left += $file.Name }
    }
    if ($left.Count -gt 0) { Write-Warning "Close Chrome to release $($left -join ', '), then run uninstall.ps1 again." }
    else { Remove-Item -LiteralPath $native; Write-Output "Removed $native." }
}

# Traybay's manifest, only when it points at this folder.
$trayManifest = Join-Path (Get-CommentaryModulesFolder) 'n8commentary.json'
if (Test-Path -LiteralPath $trayManifest) {
    $installed = $null
    try { $installed = [string](Get-Content -Raw -LiteralPath $trayManifest | ConvertFrom-Json).installDir } catch { $installed = $null }
    if ($installed -and [IO.Path]::GetFullPath($installed).TrimEnd('\') -eq [IO.Path]::GetFullPath($root).TrimEnd('\')) {
        Remove-Item -LiteralPath $trayManifest
        Write-Output "Removed Traybay's manifest ($trayManifest)."
    } else {
        Write-Output "Traybay's manifest belongs to another Commentary folder ($installed); left alone."
    }
}
