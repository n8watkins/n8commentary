param(
    [ValidatePattern('^[a-p]{32}$')][string]$ExtensionId,
    [string]$DevelopmentRoot,
    [switch]$Repair,
    [switch]$DesktopWorker,
    [string]$ResultPath,
    [string]$StageOnly
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'packaging.ps1')

# Leave regular Chrome registration in the ordinary desktop profile, not an
# MSIX caller's redirected LocalAppData. StageOnly is a non-installing test path.
if (-not $DesktopWorker -and -not $StageOnly) {
    $result = Join-Path $PSScriptRoot ('.install-' + [guid]::NewGuid().ToString('N') + '.json')
    $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $command = '"{0}" -NoProfile -ExecutionPolicy Bypass -File "{1}" -DesktopWorker -ResultPath "{2}"' -f $powershell, $PSCommandPath, $result
    if ($DevelopmentRoot) { $command += ' -DevelopmentRoot "' + $DevelopmentRoot + '"' }
    if ($ExtensionId) { $command += ' -ExtensionId ' + $ExtensionId }
    if ($Repair) { $command += ' -Repair' }
    $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
    try {
        $started = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $command; ProcessStartupInformation = $startup }
        if ($started.ReturnValue -ne 0) { throw "Desktop installer could not start (WMI $($started.ReturnValue))." }
        $deadline = (Get-Date).AddSeconds(60)
        while (-not (Test-Path -LiteralPath $result)) {
            if ((Get-Date) -gt $deadline) { throw 'Desktop installer timed out. Existing host registration was retained unless the worker completed activation.' }
            Start-Sleep -Milliseconds 200
        }
        $outcome = Get-Content -LiteralPath $result -Raw | ConvertFrom-Json
        if (-not $outcome.ok) { throw $outcome.error }
        Write-Output "Commentary host installed: $($outcome.manifest)"
        return
    } finally { Remove-Item -LiteralPath $result -ErrorAction SilentlyContinue }
}

$key = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.n8tray.commentary'
$previousRegistration = $null
$activationStarted = $false
$directory = Join-Path $env:LOCALAPPDATA 'N8Commentary'
$metadataBackup = @{}
try {
    $receiptPath = Join-Path $directory 'installation.json'
    if ($Repair -and -not $ExtensionId -and (Test-Path -LiteralPath $receiptPath)) {
        $receipt = Get-Content -LiteralPath $receiptPath -Raw | ConvertFrom-Json
        $ExtensionId = [string]$receipt.extensionId
    }
    # The manifest's key pins the extension ID (release.json extensionId).
    if (-not $ExtensionId) { $ExtensionId = [string](Get-CommentaryRelease $PSScriptRoot).extensionId }
    if ($ExtensionId -notmatch '^[a-p]{32}$') { throw 'Supply -ExtensionId using the ID shown in chrome://extensions.' }
    $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
    if ((& $node --version) -notmatch '^v(?<major>\d+)\.' -or [int]$Matches.major -lt 22) { throw 'N8 Commentary requires Node.js 22 or later.' }
    $release = Get-CommentaryRelease $PSScriptRoot
    # Each complete payload has a unique location, so an in-use old launcher
    # never has to be deleted or overwritten before replacement succeeds.
    $payload = if ($StageOnly) { [IO.Path]::GetFullPath($StageOnly) } else { Join-Path $directory ('versions\' + $release.desktopVersion + '-' + [guid]::NewGuid().ToString('N')) }
    if (Test-Path -LiteralPath $payload) { throw 'Payload staging directory already exists.' }
    $null = Copy-CommentaryPayload $PSScriptRoot $payload
    $controller = if ($DevelopmentRoot) { [IO.Path]::GetFullPath($DevelopmentRoot) } else { $payload }
    if (-not (Test-Path -LiteralPath (Join-Path $controller 'service.cjs'))) { throw 'DevelopmentRoot must contain the Commentary desktop controller.' }
    if (-not $StageOnly -and -not $DevelopmentRoot) {
        # Local preferences are migrated separately; never included in a ZIP release.
        $settingsSource = Join-Path $PSScriptRoot 'config\settings.json'
        if (Test-Path -LiteralPath $receiptPath) {
            $previousReceipt = Get-Content -LiteralPath $receiptPath -Raw | ConvertFrom-Json
            $previousSettings = Join-Path $previousReceipt.controllerRoot 'config\settings.json'
            if (Test-Path -LiteralPath $previousSettings) { $settingsSource = $previousSettings }
        }
        if (Test-Path -LiteralPath $settingsSource) {
            $null = Get-Content -LiteralPath $settingsSource -Raw | ConvertFrom-Json
            Copy-Item -LiteralPath $settingsSource -Destination (Join-Path $payload 'config\settings.json')
        }
    }
    $launcher = Join-Path $payload 'native-launcher.exe'
    Add-Type -Path (Join-Path $payload 'launcher.cs') -OutputAssembly $launcher -OutputType ConsoleApplication
    @($node, (Join-Path $payload 'host.cjs'), $controller) | Set-Content -LiteralPath (Join-Path $payload 'launcher.txt') -Encoding UTF8
    $manifestPath = Join-Path $payload 'native-host.json'
    $manifest = @{ name = 'com.n8tray.commentary'; description = 'N8 Commentary private native host'; path = $launcher; type = 'stdio'; allowed_origins = @("chrome-extension://$ExtensionId/") }
    [IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json))
    if ($StageOnly) { Write-Output "Staged and compiled without registration: $manifestPath"; return }
    $statePath = Join-Path $directory 'install-state.json'
    $sourceLocationPath = Join-Path $PSScriptRoot 'config\install-location.json'
    foreach ($metadataPath in @($receiptPath, $statePath, $sourceLocationPath)) {
        $metadataBackup[$metadataPath] = if (Test-Path -LiteralPath $metadataPath) { [IO.File]::ReadAllBytes($metadataPath) } else { $null }
    }
    if (Test-Path -LiteralPath $key) { $previousRegistration = (Get-Item -LiteralPath $key).GetValue('') }
    $activationStarted = $true
    $null = New-Item -Path $key -Force
    Set-Item -LiteralPath $key -Value $manifestPath
    $previousLocation = if ($metadataBackup[$statePath]) { [Text.Encoding]::UTF8.GetString($metadataBackup[$statePath]) | ConvertFrom-Json } else { $null }
    $receipt = @{ desktopVersion = $release.desktopVersion; protocolVersion = $release.protocolVersion; extensionId = $ExtensionId; controllerRoot = $controller; payload = $payload; manifest = $manifestPath; previousManifest = $previousRegistration; previousLocation = $previousLocation; sourceLocationPath = $sourceLocationPath }
    $temporary = $receiptPath + '.tmp'
    [IO.File]::WriteAllText($temporary, ($receipt | ConvertTo-Json -Depth 5))
    Move-Item -LiteralPath $temporary -Destination $receiptPath -Force
    $location = @{ controllerRoot = $controller; desktopVersion = $release.desktopVersion; protocolVersion = $release.protocolVersion }
    foreach ($metadataPath in @($statePath, $sourceLocationPath)) {
        [IO.File]::WriteAllText(($metadataPath + '.tmp'), ($location | ConvertTo-Json))
        Move-Item -LiteralPath ($metadataPath + '.tmp') -Destination $metadataPath -Force
    }
    if ($ResultPath) {
        @{ ok = $true; manifest = $manifestPath } | ConvertTo-Json | Set-Content -LiteralPath ($ResultPath + '.tmp') -Encoding UTF8
        Move-Item -LiteralPath ($ResultPath + '.tmp') -Destination $ResultPath -Force
    }
    Write-Output 'Native host activated. Previous payload retained for rollback.'
} catch {
    if ($activationStarted) {
        if ($previousRegistration) { Set-Item -LiteralPath $key -Value $previousRegistration }
        elseif (Test-Path -LiteralPath $key) { Remove-Item -LiteralPath $key }
        foreach ($metadataPath in $metadataBackup.Keys) {
            if ($null -ne $metadataBackup[$metadataPath]) { [IO.File]::WriteAllBytes($metadataPath, $metadataBackup[$metadataPath]) }
            else { Remove-Item -LiteralPath $metadataPath -ErrorAction SilentlyContinue }
        }
    }
    if ($ResultPath) {
        @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json | Set-Content -LiteralPath ($ResultPath + '.tmp') -Encoding UTF8
        Move-Item -LiteralPath ($ResultPath + '.tmp') -Destination $ResultPath -Force
    }
    throw
}
