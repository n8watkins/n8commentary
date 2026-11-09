# Pure payload helpers shared by installation, packaging, and tests.
function Get-CommentaryRelease {
    param([string]$SourceRoot)
    $release = Get-Content -LiteralPath (Join-Path $SourceRoot 'release.json') -Raw | ConvertFrom-Json
    $extension = Get-Content -LiteralPath (Join-Path $SourceRoot 'chrome-extension\manifest.json') -Raw | ConvertFrom-Json
    if ($release.desktopVersion -notmatch '^\d+\.\d+\.\d+$' -or $release.protocolVersion -ne 2) { throw 'Invalid Commentary release contract.' }
    if ($release.extensionVersion -ne $extension.version) { throw 'Extension version does not match release.json.' }
    return $release
}
function Copy-CommentaryPayload {
    param([string]$SourceRoot, [string]$Destination)
    $release = Get-CommentaryRelease $SourceRoot
    $sourceFull = [IO.Path]::GetFullPath($SourceRoot).TrimEnd('\') + '\'
    $destinationFull = [IO.Path]::GetFullPath($Destination).TrimEnd('\') + '\'
    if ($sourceFull -eq $destinationFull) { throw 'Payload destination must differ from its source.' }
    foreach ($relative in $release.files) {
        if ($relative -match '(^|[/\\])(runtime|logs|node_modules)([/\\]|$)' -or $relative -match '(^|[/\\])settings\.json$|\.(pem|key|pfx|log)$') { throw 'Release allowlist contains private or runtime material.' }
        $source = [IO.Path]::GetFullPath((Join-Path $SourceRoot $relative))
        $target = [IO.Path]::GetFullPath((Join-Path $Destination $relative))
        if (-not $source.StartsWith($sourceFull, [StringComparison]::OrdinalIgnoreCase) -or -not $target.StartsWith($destinationFull, [StringComparison]::OrdinalIgnoreCase)) { throw 'Release file escapes its payload directory.' }
        if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "Missing release file: $relative" }
        $null = New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force
        Copy-Item -LiteralPath $source -Destination $target
    }
    return $release
}

# Retires the 0.5.0 installed copy (%LOCALAPPDATA%\N8Commentary): settings
# edited there are kept (copied to Root when it has none, otherwise saved as
# settings.from-old-install.json), then the folder goes to the Recycle Bin,
# unless a process still runs from it. Remove is replaceable for tests.
function Move-CommentaryOldInstall {
    param(
        [string]$OldRoot,
        [string]$Root,
        [scriptblock]$Remove = {
            param($Path)
            Add-Type -AssemblyName Microsoft.VisualBasic
            [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($Path, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)
        }
    )
    if (-not (Test-Path -LiteralPath $OldRoot)) { return }
    $candidates = @(Get-ChildItem -LiteralPath $OldRoot -Recurse -Filter 'settings.json' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending)
    $settings = Join-Path $Root 'config\settings.json'
    if ($candidates.Count -gt 0) {
        $newest = $candidates[0].FullName
        if (-not (Test-Path -LiteralPath $settings)) {
            Copy-Item -LiteralPath $newest -Destination $settings
            Write-Output "Kept the installed copy's settings: $settings"
        } elseif ((Get-FileHash -LiteralPath $newest).Hash -ne (Get-FileHash -LiteralPath $settings).Hash) {
            $saved = Join-Path $Root 'config\settings.from-old-install.json'
            Copy-Item -LiteralPath $newest -Destination $saved -Force
            Write-Warning "The installed copy had different settings; they are saved as $saved. Merge anything you need into $settings."
        }
    }
    $prefix = [IO.Path]::GetFullPath($OldRoot).TrimEnd('\') + '\'
    $busy = @(Get-CimInstance Win32_Process | Where-Object { ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) -or ($_.CommandLine -and $_.CommandLine.IndexOf($prefix, [StringComparison]::OrdinalIgnoreCase) -ge 0) })
    if ($busy.Count -gt 0) {
        Write-Warning "The old installed copy in $OldRoot is still in use ($($busy.Count) process(es): Commentary or Chrome's connection). Stop Commentary, close Chrome, then run install.ps1 again to retire it."
        return
    }
    & $Remove $OldRoot
    Write-Output "Moved the old installed copy to the Recycle Bin: $OldRoot"
}

# ---- N8 Tray contract v2 manifest ----
# The modules folder: N8TRAY_MODULES_DIR (tests), else %LOCALAPPDATA%\N8Tray\modules.
function Get-CommentaryModulesFolder {
    if ($env:N8TRAY_MODULES_DIR) { return $env:N8TRAY_MODULES_DIR }
    return Join-Path $env:LOCALAPPDATA 'N8Tray\modules'
}

# The manifest N8 Tray reads (spec/contract-v2.md in github.com/n8watkins/n8tray):
# a file-status app run by Windows PowerShell, stopped through -Stop (its named
# event), with its own tray icon that hides while N8 Tray hosts it.
function New-CommentaryManifest {
    param([string]$Root, [string]$Version)
    return [ordered]@{
        contract = 2
        id = 'n8commentary'
        name = 'N8 Commentary'
        version = $Version
        group = 'Commentary'
        description = 'YouTube and OBS commentary controller with its own F7 and F8 keys.'
        icon = 'config/n8commentary.ico'
        installDir = [IO.Path]::GetFullPath($Root).TrimEnd('\')
        platforms = @('windows')
        status = [ordered]@{ type = 'file'; intervalSeconds = 3 }
        run = [ordered]@{
            interpreter = 'powershell'
            script = 'n8commentary.ps1'
            args = @()
            stop = [ordered]@{ type = 'exec'; args = @('-Stop'); graceSeconds = 12 }
        }
        actions = @(
            [ordered]@{ id = 'restart'; label = 'Restart'; type = 'exec'; args = @('-Restart') }
            [ordered]@{ id = 'open-obs'; label = 'Open OBS'; type = 'exec'; args = @('-OpenObs') }
        )
        requires = @(
            [ordered]@{ check = 'node'; why = 'Runs the commentary controller and the Chrome bridge.' }
            [ordered]@{ check = 'obs'; why = 'Records the commentary.' }
            [ordered]@{ check = 'browser'; why = 'The N8 Commentary extension watches the video.' }
        )
        resources = [ordered]@{ budget = [ordered]@{ warnMb = 600; maxMb = 1500; cpuWarnPercent = 30; sustainSeconds = 60 } }
        open = [ordered]@{ settings = 'config/settings.json'; logs = 'logs/'; readme = 'README.md'; folder = '.' }
        menu = @([ordered]@{ label = 'Open OBS'; type = 'action'; action = 'open-obs' })
        trayIcon = 'hide-when-hosted'
        autoStartDefault = $false
    }
}

# Writes <modules folder>\n8commentary.json atomically; returns its path.
function Install-CommentaryManifest {
    param([string]$Root, [string]$Version, [string]$Folder = (Get-CommentaryModulesFolder))
    $null = New-Item -ItemType Directory -Force -Path $Folder
    $path = Join-Path $Folder 'n8commentary.json'
    $temporary = $path + '.tmp'
    [IO.File]::WriteAllText($temporary, ((New-CommentaryManifest -Root $Root -Version $Version) | ConvertTo-Json -Depth 8), (New-Object Text.UTF8Encoding $false))
    Move-Item -LiteralPath $temporary -Destination $path -Force
    return $path
}
