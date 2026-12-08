# Contract conformance for N8 Commentary, the way Traybay sees it:
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\probe-commentary.ps1 [-Contract <path to traybay-contract.exe>]
#
# Copies Commentary's release files to a scratch folder, installs its Traybay
# manifest into a scratch modules folder (TRAYBAY_MODULES_DIR) and validates it
# with `traybay-contract check`, then starts it against the conformance kit's
# test tray in a scratch runtime folder (TRAYBAY_RUN_DIR), with a stand-in
# obs64.exe, and runs `traybay-contract probe`. It also checks that install.ps1
# removes a contract 2 manifest from a scratch copy of the old modules folder. Finally it checks that the test
# tray's lease hid the icon and that `-Stop` stops Commentary gracefully.
# Nothing outside the scratch folder is touched; it refuses to run while a
# Commentary is already running (they share one named mutex).
param([string]$Contract = 'traybay-contract')
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
. (Join-Path $repo 'packaging.ps1')

function Test-CommentaryRunning {
    $existing = $null
    if ([System.Threading.Mutex]::TryOpenExisting('Local\N8Commentary', [ref]$existing)) { $existing.Dispose(); return $true }
    return $false
}
function Wait-Until([scriptblock]$Condition, [int]$Seconds, [string]$What) {
    $deadline = (Get-Date).AddSeconds($Seconds)
    while (-not (& $Condition)) {
        if ((Get-Date) -gt $deadline) { throw "Timed out after $Seconds s waiting for $What" }
        Start-Sleep -Milliseconds 200
    }
}

if (Test-CommentaryRunning) { throw 'N8 Commentary is running on this computer; stop it before probing a scratch copy.' }

$work = Join-Path ([IO.Path]::GetTempPath()) ('n8commentary-probe-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
$app = Join-Path $work 'n8commentary'
$runDir = Join-Path $work 'run'
$modules = Join-Path $work 'modules'
$null = New-Item -ItemType Directory -Force -Path $work
$release = Copy-CommentaryPayload $repo $app
$env:TRAYBAY_RUN_DIR = $runDir
$env:TRAYBAY_MODULES_DIR = $modules
$failures = New-Object System.Collections.Generic.List[string]
$hostTray = $null; $commentary = $null; $obs = $null

try {
    Write-Output '== install.ps1 -NoRegister writes the manifest'
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $app 'install.ps1') -NoRegister
    if ($LASTEXITCODE -ne 0) { throw 'install.ps1 failed' }
    $manifest = Join-Path $modules 'n8commentary.json'

    Write-Output '== traybay-contract check'
    & $Contract check $manifest
    if ($LASTEXITCODE -ne 0) { $failures.Add('check: the manifest is not valid') }
    if ((Get-Content -Raw -LiteralPath $manifest | ConvertFrom-Json).contract -ne 3) { $failures.Add('manifest: contract is not 3') }

    Write-Output '== install.ps1 removes the contract 2 manifest from the old modules folder'
    # A scratch LOCALAPPDATA with an old manifest in it; the real folders and the registry are never touched.
    $fakeLocal = Join-Path $work 'localappdata'
    $oldFolder = Join-Path $fakeLocal 'N8Tray\modules'
    $null = New-Item -ItemType Directory -Force -Path $oldFolder
    Set-Content -LiteralPath (Join-Path $oldFolder 'n8commentary.json') -Value '{"contract":2}'
    $savedLocal = $env:LOCALAPPDATA; $savedModules = $env:TRAYBAY_MODULES_DIR
    try {
        $env:LOCALAPPDATA = $fakeLocal; $env:TRAYBAY_MODULES_DIR = $null
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $app 'install.ps1') -NoRegister
        $installExit = $LASTEXITCODE
    } finally { $env:LOCALAPPDATA = $savedLocal; $env:TRAYBAY_MODULES_DIR = $savedModules }
    if ($installExit -ne 0) { $failures.Add('migration: install.ps1 failed with the default folders') }
    if (Test-Path -LiteralPath (Join-Path $oldFolder 'n8commentary.json')) { $failures.Add('migration: the contract 2 manifest is still in the old folder') }
    if (-not (Test-Path -LiteralPath (Join-Path $fakeLocal 'Traybay\modules\n8commentary.json'))) { $failures.Add('migration: the manifest is not in the Traybay modules folder') }

    # A stand-in OBS: a windowless program named obs64.exe that waits.
    $obsFolder = Join-Path $work 'obs'
    $null = New-Item -ItemType Directory -Force -Path $obsFolder
    $obsExe = Join-Path $obsFolder 'obs64.exe'
    Add-Type -TypeDefinition 'public static class StandInObs { public static void Main() { System.Threading.Thread.Sleep(-1); } }' -OutputAssembly $obsExe -OutputType WindowsApplication
    $settings = Get-Content -Raw -LiteralPath (Join-Path $app 'config\settings.example.json') | ConvertFrom-Json
    $settings.obsExecutable = $obsExe
    [IO.File]::WriteAllText((Join-Path $app 'config\settings.json'), ($settings | ConvertTo-Json))

    Write-Output '== the test tray hosts Commentary; Commentary starts'
    $hostTray = Start-Process -FilePath $Contract -ArgumentList 'host', '--hosting', 'n8commentary' -WindowStyle Hidden -PassThru
    Wait-Until { Test-Path -LiteralPath (Join-Path $runDir 'host.json') } 15 'the test tray lease'
    $commentary = Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + (Join-Path $app 'n8commentary.ps1') + '"') -WindowStyle Hidden -PassThru
    $statusPath = Join-Path $runDir 'n8commentary.status.json'
    Wait-Until { Test-Path -LiteralPath $statusPath } 60 'the status file'
    $obs = Get-Process -Name obs64 -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $obsExe } | Select-Object -First 1
    # Two samples, so CPU figures exist.
    Start-Sleep -Seconds 6
    Get-Content -Raw -LiteralPath $statusPath

    Write-Output '== traybay-contract probe'
    & $Contract probe $manifest --run-dir $runDir
    if ($LASTEXITCODE -ne 0) { $failures.Add('probe: a check failed') }

    $log = Get-Content -Raw -LiteralPath (Join-Path $app 'logs\n8commentary.log')
    if ($log -notmatch 'Host lease: hosted') { $failures.Add('lease: Commentary did not see the test tray host it') }

    Write-Output '== -Stop stops it gracefully'
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $app 'n8commentary.ps1') -Stop
    if ($LASTEXITCODE -ne 0) { $failures.Add('stop: -Stop did not report success') }
    if (-not $commentary.WaitForExit(5000)) { $failures.Add('stop: Commentary still runs after -Stop') }
    if (Test-CommentaryRunning) { $failures.Add('stop: the mutex is still held') }
    $log = Get-Content -Raw -LiteralPath (Join-Path $app 'logs\n8commentary.log')
    if ($log -notmatch 'Supervisor stopped: requested') { $failures.Add('stop: the log does not say it stopped on request') }
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $app 'n8commentary.ps1') -Stop
    if ($LASTEXITCODE -ne 0) { $failures.Add('stop: -Stop on a stopped Commentary is not a success') }
} finally {
    foreach ($process in @($commentary, $hostTray, $obs)) {
        if ($process -and -not $process.HasExited) { Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue }
    }
    Get-Content -LiteralPath (Join-Path $app 'logs\n8commentary.log') -ErrorAction SilentlyContinue | Select-Object -Last 15
}

if ($failures.Count -gt 0) {
    Write-Output "FAILED ($($failures.Count)):"
    $failures | ForEach-Object { Write-Output "  $_" }
    exit 1
}
Write-Output "Commentary $($release.desktopVersion) passes the contract checks."
