# The N8 Commentary app icon: holds every size
# the readers ask for, and matches what tools\icons\build-app-icons.py makes.
BeforeAll {
    $RepoRoot = Split-Path -Parent $PSScriptRoot
    $script:Sizes = @(16, 20, 24, 32, 40, 48, 64, 256)
    function Get-N8IconEntries([string]$Relative) {
        $bytes = [System.IO.File]::ReadAllBytes((Join-Path $RepoRoot $Relative))
        $type = [BitConverter]::ToUInt16($bytes, 2)
        $count = [BitConverter]::ToUInt16($bytes, 4)
        $entries = @()
        for ($i = 0; $i -lt $count; $i++) {
            $at = 6 + 16 * $i
            $width = [int]$bytes[$at]
            if ($width -eq 0) { $width = 256 }
            $offset = [BitConverter]::ToUInt32($bytes, $at + 12)
            $isPng = $bytes[$offset] -eq 0x89 -and $bytes[$offset + 1] -eq 0x50
            $entries += [pscustomobject]@{
                Size   = $width
                Bits   = [BitConverter]::ToUInt16($bytes, $at + 6)
                Format = $(if ($isPng) { 'png' } else { 'bmp' })
            }
        }
        return [pscustomobject]@{ Type = $type; Length = $bytes.Length; Entries = $entries; Hash = (Get-FileHash -LiteralPath (Join-Path $RepoRoot $Relative) -Algorithm SHA256).Hash }
    }
}

Describe "App icons" {
    $cases = @(
        @{ Name = 'N8 Commentary'; Path = 'config\n8commentary.ico' }
    )
    It "<Name> icon holds every size, BMP up to 64 px and PNG at 256 px, in a small file" -ForEach $cases {
        $icon = Get-N8IconEntries $Path
        $icon.Type | Should -Be 1
        @($icon.Entries | ForEach-Object { $_.Size }) | Should -Be $script:Sizes
        foreach ($entry in $icon.Entries) {
            $entry.Bits | Should -Be 32
            $entry.Format | Should -Be $(if ($entry.Size -eq 256) { 'png' } else { 'bmp' })
        }
        $icon.Length | Should -BeLessThan (256 * 1024)
    }
    It "the committed icons and SVG sources match the generator" {
        $python = Get-Command python3, python -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $python) { Set-ItResult -Skipped -Because 'Python is not installed'; return }
        # The Microsoft Store alias is a python.exe that only prints an install hint and exits 9009.
        $works = $false
        try { $null = & $python.Source --version 2>&1; $works = ($LASTEXITCODE -eq 0) } catch { $works = $false }
        if (-not $works) { Set-ItResult -Skipped -Because 'Python does not run (the Microsoft Store alias)'; return }
        $output = & $python.Source (Join-Path $RepoRoot 'tools\icons\build-app-icons.py') --check
        $LASTEXITCODE | Should -Be 0 -Because ($output -join ' ')
    }
}
