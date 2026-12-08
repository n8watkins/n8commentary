# The checks CI runs, runnable locally the same way:
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\ci.ps1 [-Skip Lint,Tests,JavaScript,Native]
# 1. every .ps1 parses in Windows PowerShell 5.1;
# 2. PSScriptAnalyzer with tools\PSScriptAnalyzerSettings.psd1;
# 3. every .json parses;
# 4. Node.js unit tests (`node --test`); native launcher compilation;
# 5. Pester 5 tests in tests\ (they install into scratch folders, and `-NoRegister`
#    keeps Chrome's registry alone; one test writes and removes a scratch key
#    under HKCU\Software\N8CommentaryTests).
# Needs Node.js 22+, Pester 5 and PSScriptAnalyzer on PSModulePath.
param([string[]]$Skip = @())

$ErrorActionPreference = "Stop"
$Skip = @($Skip -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $root
$failures = New-Object System.Collections.Generic.List[string]
$tracked = @(git ls-files 2>$null | Where-Object { $_ -and (Test-Path -LiteralPath (Join-Path $root $_) -PathType Leaf) })
if ($tracked.Count -eq 0) { throw 'tools\ci.ps1 needs a git checkout (git ls-files lists nothing).' }

Write-Output "== Parse check"
foreach ($file in @($tracked | Where-Object { $_ -like "*.ps1" })) {
    $tokens = $null
    $errors = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile((Join-Path $root $file), [ref]$tokens, [ref]$errors)
    foreach ($e in @($errors)) { $failures.Add("parse: ${file}:$($e.Extent.StartLineNumber): $($e.Message)") }
}

if ($Skip -notcontains "Lint") {
    Write-Output "== PSScriptAnalyzer"
    Import-Module PSScriptAnalyzer
    $settings = Join-Path $root "tools\PSScriptAnalyzerSettings.psd1"
    foreach ($file in @($tracked | Where-Object { $_ -like "*.ps1" })) {
        foreach ($r in @(Invoke-ScriptAnalyzer -Path (Join-Path $root $file) -Settings $settings)) {
            $failures.Add("lint: ${file}:$($r.Line): $($r.RuleName): $($r.Message)")
        }
    }
}

Write-Output "== JSON check"
foreach ($file in @($tracked | Where-Object { $_ -like "*.json" })) {
    try {
        [void]([System.IO.File]::ReadAllText((Join-Path $root $file), [System.Text.Encoding]::UTF8) | ConvertFrom-Json)
    } catch {
        $failures.Add("json: ${file}: $($_.Exception.Message)")
    }
}

if ($Skip -notcontains "JavaScript") {
    Write-Output "== Node unit tests"
    $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $node) {
        $failures.Add("javascript: Node.js 22 or later is required")
    } else {
        & $node.Source --test
        if ($LASTEXITCODE -ne 0) { $failures.Add("javascript: unit tests failed") }
    }
}

if ($Skip -notcontains "Native") {
    Write-Output "== Native messaging launcher compilation"
    # Compilation only: never run or install the host or touch Chrome's registry.
    $compileFolder = Join-Path ([System.IO.Path]::GetTempPath()) ("n8commentary-compile-" + [guid]::NewGuid().ToString("N"))
    try {
        $null = New-Item -ItemType Directory -Path $compileFolder
        Add-Type -Path (Join-Path $root "launcher.cs") -OutputAssembly (Join-Path $compileFolder "native-launcher.exe") -OutputType ConsoleApplication
    } catch {
        $failures.Add("native launcher: $($_.Exception.Message)")
    } finally {
        # Both removals name a file or an emptied folder this run created; no recursive deletion.
        Remove-Item -LiteralPath (Join-Path $compileFolder "native-launcher.exe") -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $compileFolder -ErrorAction SilentlyContinue
    }
}

if ($Skip -notcontains "Tests") {
    Write-Output "== Pester"
    Import-Module Pester -MinimumVersion 5.0
    $config = New-PesterConfiguration
    $config.Run.Path = Join-Path $root "tests"
    $config.Run.PassThru = $true
    $config.Output.Verbosity = "Detailed"
    $result = Invoke-Pester -Configuration $config
    if ($result.FailedCount -gt 0) { $failures.Add("pester: $($result.FailedCount) test(s) failed") }
}

if ($failures.Count -gt 0) {
    Write-Output ""
    Write-Output "FAILED ($($failures.Count)):"
    $failures | ForEach-Object { Write-Output "  $_" }
    exit 1
}
Write-Output "All checks passed."
