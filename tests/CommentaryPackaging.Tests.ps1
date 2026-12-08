BeforeAll {
    $SourceRoot = Split-Path -Parent $PSScriptRoot
    . (Join-Path $SourceRoot 'packaging.ps1')
    $ScratchRoot = Join-Path ([IO.Path]::GetTempPath()) ('n8commentary-packaging-tests-' + [guid]::NewGuid().ToString('N'))
    $null = New-Item -ItemType Directory -Path $ScratchRoot
}
AfterAll {
    $resolved = [IO.Path]::GetFullPath($ScratchRoot)
    $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
    if ($resolved.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -and (Split-Path $resolved -Leaf) -like 'n8commentary-packaging-tests-*') { Remove-Item -LiteralPath $resolved -Recurse -Force }
}
Describe 'Private Commentary packaging' {
    It 'has an explicit compatible release and excludes runtime/private data' {
        $release = Get-CommentaryRelease $SourceRoot
        $release.protocolVersion | Should -Be 2
        # One version per component: the supervisor header and the manifest agree with release.json.
        $header = (Select-String -LiteralPath (Join-Path $SourceRoot 'n8commentary.ps1') -Pattern '^# Version: (\S+)').Matches[0].Groups[1].Value
        $release.desktopVersion | Should -Be $header
        $manifest = Get-Content -Raw -LiteralPath (Join-Path $SourceRoot 'chrome-extension\manifest.json') | ConvertFrom-Json
        $release.extensionVersion | Should -Be $manifest.version
        $destination = Join-Path $ScratchRoot 'payload'
        $null = Copy-CommentaryPayload $SourceRoot $destination
        $files = @(Get-ChildItem -LiteralPath $destination -File -Recurse)
        $files.Count | Should -Be $release.files.Count
        Test-Path -LiteralPath (Join-Path $destination 'config\settings.json') | Should -BeFalse
        Test-Path -LiteralPath (Join-Path $destination 'config\install-location.json') | Should -BeFalse
        Test-Path -LiteralPath (Join-Path $destination 'runtime') | Should -BeFalse
        Test-Path -LiteralPath (Join-Path $destination 'logs') | Should -BeFalse
    }
    It 'rejects allowlist traversal before copying outside the payload' {
        $fixture = Join-Path $ScratchRoot 'malformed'
        $null = Copy-CommentaryPayload $SourceRoot $fixture
        $release = Get-Content -LiteralPath (Join-Path $fixture 'release.json') -Raw | ConvertFrom-Json
        $release.files = @('../escape.txt')
        $release | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $fixture 'release.json') -Encoding UTF8
        { Copy-CommentaryPayload $fixture (Join-Path $ScratchRoot 'rejected') } | Should -Throw '*escapes*'
    }
    It 'builds a host that runs the folder it was installed from, without changing Chrome registration' {
        $key = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\dev.n8builds.commentary'
        $before = if (Test-Path -LiteralPath $key) { (Get-Item -LiteralPath $key).GetValue('') } else { $null }
        $folder = Join-Path $ScratchRoot 'checkout'
        $release = Copy-CommentaryPayload $SourceRoot $folder
        # Traybay's manifest goes to a scratch modules folder, never the real one.
        $modules = Join-Path $ScratchRoot 'modules'
        $savedModules = $env:TRAYBAY_MODULES_DIR
        $env:TRAYBAY_MODULES_DIR = $modules
        try {
            foreach ($pass in 1..2) {
                # A second install replaces the launcher in place.
                $result = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $folder 'install.ps1') -NoRegister 2>&1
                $LASTEXITCODE | Should -Be 0 -Because ($result -join '; ')
            }
        } finally {
            $env:TRAYBAY_MODULES_DIR = $savedModules
        }
        $trayManifest = Get-Content -Raw -LiteralPath (Join-Path $modules 'n8commentary.json') | ConvertFrom-Json
        $trayManifest.installDir | Should -Be $folder
        $trayManifest.version | Should -Be $release.desktopVersion
        @(Get-ChildItem -LiteralPath $modules).Count | Should -Be 1
        $after = if (Test-Path -LiteralPath $key) { (Get-Item -LiteralPath $key).GetValue('') } else { $null }
        $after | Should -Be $before
        $native = Join-Path $folder 'native'
        @(Get-ChildItem -LiteralPath $native -Filter 'native-launcher*.exe').Count | Should -Be 1
        $paths = [IO.File]::ReadAllLines((Join-Path $native 'launcher.txt'))
        $paths[1] | Should -Be (Join-Path $folder 'host.cjs')
        $paths[2] | Should -Be $folder
        $manifest = Get-Content -LiteralPath (Join-Path $native 'native-host.json') -Raw | ConvertFrom-Json
        $manifest.path | Should -Be (Join-Path $native 'native-launcher.exe')
        $manifest.name | Should -Be 'dev.n8builds.commentary'
        $manifest.allowed_origins | Should -Be @("chrome-extension://$($release.extensionId)/")
    }
    It 'describes Commentary to Traybay as a contract 3 file-status app with a graceful stop' {
        $manifest = New-CommentaryManifest -Root 'C:\Apps\n8commentary\' -Version '1.2.3'
        $manifest.contract | Should -Be 3
        $manifest.'$schema' | Should -Be 'https://raw.githubusercontent.com/n8watkins/traybay/main/spec/schema/manifest.schema.json'
        $manifest.id | Should -Be 'n8commentary'
        $manifest.installDir | Should -Be 'C:\Apps\n8commentary'
        $manifest.status.type | Should -Be 'file'
        $manifest.run.script | Should -Be 'n8commentary.ps1'
        @($manifest.run.args).Count | Should -Be 0
        $manifest.run.stop.type | Should -Be 'exec'
        @($manifest.run.stop.args) | Should -Be @('-Stop')
        @($manifest.actions | ForEach-Object { $_.id }) | Should -Be @('restart', 'open-obs')
        $manifest.trayIcon | Should -Be 'hide-when-hosted'
        foreach ($relative in @($manifest.icon, $manifest.run.script, $manifest.open.settings.Replace('settings.json', 'settings.example.json'), $manifest.open.readme)) {
            Test-Path -LiteralPath (Join-Path $SourceRoot $relative) | Should -BeTrue -Because $relative
        }
        # Every switch the manifest uses exists on the script.
        $parameters = (Get-Command (Join-Path $SourceRoot 'n8commentary.ps1')).Parameters.Keys
        foreach ($switch in @($manifest.run.stop.args) + @($manifest.actions | ForEach-Object { $_.args })) {
            $parameters | Should -Contain $switch.TrimStart('-')
        }
    }
    It 'removes the contract 2 manifest from the old modules folder' {
        $old = Join-Path $ScratchRoot 'old-modules'
        $null = New-Item -ItemType Directory -Force -Path $old
        Set-Content -LiteralPath (Join-Path $old 'n8commentary.json') -Value '{"contract":2}'
        Set-Content -LiteralPath (Join-Path $old 'other.json') -Value '{}'
        Remove-CommentaryContract2Manifest -OldModulesFolder $old | Should -Be (Join-Path $old 'n8commentary.json')
        Test-Path -LiteralPath (Join-Path $old 'n8commentary.json') | Should -BeFalse
        Test-Path -LiteralPath (Join-Path $old 'other.json') | Should -BeTrue
        Remove-CommentaryContract2Manifest -OldModulesFolder $old | Should -BeNullOrEmpty
    }
    It 'removes the old native host registration and file, and keeps the new host file' {
        # A scratch registry key, never Chrome's own; removed again at the end.
        $scratchKey = 'HKCU:\Software\N8CommentaryTests\' + [guid]::NewGuid().ToString('N')
        try {
            $oldFile = Join-Path $ScratchRoot 'old-host.json'
            Set-Content -LiteralPath $oldFile -Value '{ "name": "com.n8tray.commentary" }'
            $null = New-Item -Path $scratchKey -Force
            Set-Item -LiteralPath $scratchKey -Value $oldFile
            $output = Remove-CommentaryOldNativeHost -Key $scratchKey -KeepManifest (Join-Path $ScratchRoot 'new-host.json')
            ($output -join ' ') | Should -Match 'old Chrome native host registration'
            Test-Path -LiteralPath $scratchKey | Should -BeFalse
            Test-Path -LiteralPath $oldFile | Should -BeFalse
            # The file the new install just wrote is kept, even when the old key pointed at it.
            $newFile = Join-Path $ScratchRoot 'new-host.json'
            Set-Content -LiteralPath $newFile -Value '{ "name": "dev.n8builds.commentary" }'
            $null = New-Item -Path $scratchKey -Force
            Set-Item -LiteralPath $scratchKey -Value $newFile
            Remove-CommentaryOldNativeHost -Key $scratchKey -KeepManifest $newFile | Out-Null
            Test-Path -LiteralPath $scratchKey | Should -BeFalse
            Test-Path -LiteralPath $newFile | Should -BeTrue
            # A file that does not carry the old name is never deleted.
            $null = New-Item -Path $scratchKey -Force
            Set-Item -LiteralPath $scratchKey -Value $newFile
            Remove-CommentaryOldNativeHost -Key $scratchKey | Out-Null
            Test-Path -LiteralPath $newFile | Should -BeTrue
            # Nothing registered: nothing happens.
            Remove-CommentaryOldNativeHost -Key $scratchKey | Should -BeNullOrEmpty
        } finally {
            Remove-Item -LiteralPath 'HKCU:\Software\N8CommentaryTests' -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
    It 'retires the old installed copy and keeps its settings' {
        $old = Join-Path $ScratchRoot 'old-install'
        $checkout = Join-Path $ScratchRoot 'migrated'
        $null = New-Item -ItemType Directory -Force -Path (Join-Path $old 'versions\0.5.0-abc\config'), (Join-Path $checkout 'config')
        Set-Content -LiteralPath (Join-Path $old 'versions\0.5.0-abc\config\settings.json') -Value '{ "sceneCollection": "Edited" }'
        $script:removed = @()
        $remove = { param($Path) $script:removed += $Path }
        $output = Move-CommentaryOldInstall -OldRoot $old -Root $checkout -Remove $remove
        Get-Content -Raw (Join-Path $checkout 'config\settings.json') | Should -Match 'Edited'
        $script:removed | Should -Be @($old)
        ($output -join ' ') | Should -Match 'Recycle Bin'
        # Different settings already in the checkout are kept, the old ones saved beside them.
        Set-Content -LiteralPath (Join-Path $checkout 'config\settings.json') -Value '{ "sceneCollection": "Mine" }'
        Move-CommentaryOldInstall -OldRoot $old -Root $checkout -Remove $remove 3>$null | Out-Null
        Get-Content -Raw (Join-Path $checkout 'config\settings.json') | Should -Match 'Mine'
        Get-Content -Raw (Join-Path $checkout 'config\settings.from-old-install.json') | Should -Match 'Edited'
    }
    It 'has no hidden desktop worker, payload versions, receipts or rollback' {
        foreach ($script in @('install.ps1', 'uninstall.ps1')) {
            $text = Get-Content -Raw -LiteralPath (Join-Path $SourceRoot $script)
            $text | Should -Not -Match 'Win32_Process.*Create|DesktopWorker|installation\.json|Rollback|versions\\'
        }
    }
    It 'produces only the allowlisted private ZIP entries' {
        $archive = Join-Path $ScratchRoot 'private-test.zip'
        $result = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $SourceRoot 'package.ps1') -OutputPath $archive 2>&1
        $LASTEXITCODE | Should -Be 0 -Because ($result -join '; ')
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $zip = [IO.Compression.ZipFile]::OpenRead($archive)
        try {
            $entries = @($zip.Entries | Where-Object { $_.Name } | ForEach-Object { $_.FullName.Replace('\', '/') })
            $expected = @((Get-CommentaryRelease $SourceRoot).files)
            $entries.Count | Should -Be $expected.Count
            foreach ($entry in $entries) { $expected | Should -Contain $entry }
        } finally { $zip.Dispose() }
    }
}
