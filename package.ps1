param([Parameter(Mandatory)][string]$OutputPath)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'packaging.ps1')
$archive = [IO.Path]::GetFullPath($OutputPath)
if (Test-Path -LiteralPath $archive) { throw 'Choose a new output archive; existing releases are not overwritten.' }
$stage = Join-Path ([IO.Path]::GetTempPath()) ('n8commentary-package-' + [guid]::NewGuid().ToString('N'))
try {
    $release = Copy-CommentaryPayload $PSScriptRoot $stage
    $null = New-Item -ItemType Directory -Path (Split-Path -Parent $archive) -Force
    Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $archive
    Write-Output "Private Commentary $($release.desktopVersion) payload: $archive"
} finally {
    $resolved = [IO.Path]::GetFullPath($stage)
    $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
    if ($resolved.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -and (Split-Path $resolved -Leaf) -like 'n8commentary-package-*') { Remove-Item -LiteralPath $resolved -Recurse -Force -ErrorAction SilentlyContinue }
}
