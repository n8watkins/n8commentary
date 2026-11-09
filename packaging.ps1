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
