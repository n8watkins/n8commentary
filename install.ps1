# Registers N8 Commentary's Chrome native messaging host for THIS folder.
# Commentary runs from where it is: Traybay starts this folder's
# n8commentary.ps1, settings live in this folder's config\settings.json, and
# Chrome's host (native\native-launcher.exe, compiled here) runs this
# folder's host.cjs. Run it in your own Windows PowerShell; it works
# synchronously and prints what it did. Re-run it after moving the folder.
#
#   .\install.ps1                 # the pinned extension ID from release.json
#   .\install.ps1 -ExtensionId X  # a differently keyed build
#   .\install.ps1 -NoRegister     # build native\ and the manifest only (tests); no registry change
#
# Writes native\ in this folder, one HKCU registry value and Traybay's
# manifest (%LOCALAPPDATA%\Traybay\modules\n8commentary.json, or the folder
# in TRAYBAY_MODULES_DIR), so Traybay shows Commentary. It also removes what
# the previous release wrote under the old contract (the contract 2 manifest
# and the old Chrome native host registration and file), and
# retires the old installed copy (%LOCALAPPDATA%\N8Commentary from 0.5.0):
# its settings are kept, and the folder goes to the Recycle Bin.
param(
    [ValidatePattern('^[a-p]{32}$')][string]$ExtensionId,
    [switch]$NoRegister
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'packaging.ps1')
$root = $PSScriptRoot
$key = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\dev.n8builds.commentary'

$release = Get-CommentaryRelease $root
# The manifest's key pins the extension ID (release.json extensionId).
if (-not $ExtensionId) { $ExtensionId = [string]$release.extensionId }
if ($ExtensionId -notmatch '^[a-p]{32}$') { throw 'Supply -ExtensionId using the ID shown in chrome://extensions.' }
$node = (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1)
if (-not $node) { throw 'N8 Commentary requires Node.js 22 or later on PATH.' }
if ((& $node.Source --version) -notmatch '^v(?<major>\d+)\.' -or [int]$Matches.major -lt [int]$release.minimumNodeMajor) { throw "N8 Commentary requires Node.js $($release.minimumNodeMajor) or later." }

# The launcher Chrome runs. A running launcher (Chrome connected) cannot be
# overwritten, but it can be renamed: build the new one, move the old one
# aside, and remove old ones that are no longer running.
$native = Join-Path $root 'native'
$null = New-Item -ItemType Directory -Force -Path $native
$launcher = Join-Path $native 'native-launcher.exe'
$fresh = Join-Path $native ('native-launcher.new-' + [guid]::NewGuid().ToString('N') + '.exe')
Add-Type -Path (Join-Path $root 'launcher.cs') -OutputAssembly $fresh -OutputType ConsoleApplication
if (Test-Path -LiteralPath $launcher) { Move-Item -LiteralPath $launcher -Destination (Join-Path $native ('native-launcher.old-' + [guid]::NewGuid().ToString('N') + '.exe')) }
Move-Item -LiteralPath $fresh -Destination $launcher
foreach ($old in @(Get-ChildItem -LiteralPath $native -Filter 'native-launcher.old-*.exe' -ErrorAction SilentlyContinue)) {
    Remove-Item -LiteralPath $old.FullName -ErrorAction SilentlyContinue
}
[IO.File]::WriteAllLines((Join-Path $native 'launcher.txt'), [string[]]@($node.Source, (Join-Path $root 'host.cjs'), $root))
$manifestPath = Join-Path $native 'native-host.json'
$manifest = [ordered]@{ name = 'dev.n8builds.commentary'; description = 'N8 Commentary native host'; path = $launcher; type = 'stdio'; allowed_origins = @("chrome-extension://$ExtensionId/") }
[IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json))
$trayManifest = Install-CommentaryManifest -Root $root -Version ([string]$release.desktopVersion)
Write-Output "Traybay manifest written: $trayManifest"
# Contract 2 cleanup, removed in Commentary's first release after Traybay R2
# (see packaging.ps1). Not with a custom modules folder (tests).
if (-not $env:TRAYBAY_MODULES_DIR) {
    $removedManifest = Remove-CommentaryContract2Manifest
    if ($removedManifest) { Write-Output "Removed the contract 2 manifest: $removedManifest" }
}
if ($NoRegister) {
    Write-Output "Built $launcher and $manifestPath (not registered)."
    return
}

$null = New-Item -Path $key -Force
Set-Item -LiteralPath $key -Value $manifestPath
Write-Output "Chrome native host registered for extension $ExtensionId -> $manifestPath"
# Old native host cleanup, removed with the contract 2 cleanup above. The
# extension and this host change names together: reload the extension below.
Remove-CommentaryOldNativeHost -KeepManifest $manifestPath

# ---- Retire the 0.5.0 installed copy ----
$pointer = Join-Path $root 'config\install-location.json'
if (Test-Path -LiteralPath $pointer) { Remove-Item -LiteralPath $pointer; Write-Output 'Removed the old install-location pointer.' }
Move-CommentaryOldInstall -OldRoot (Join-Path $env:LOCALAPPDATA 'N8Commentary') -Root $root
Write-Output 'Reload the extension in chrome://extensions (or restart Chrome) so it connects with this host.'
