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
