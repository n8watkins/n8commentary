# N8 Commentary desktop supervisor
# Version: 0.5.0
param([switch]$NoTray)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$root = $PSScriptRoot
$runtime = Join-Path $root 'runtime'
$logDirectory = Join-Path $root 'logs'
$null = New-Item -ItemType Directory -Force -Path $runtime, $logDirectory
$statePath = Join-Path $runtime 'state.json'
$logPath = Join-Path $logDirectory 'n8commentary.log'
function Write-CommentaryLog {
    param([string]$Message)
    if ((Test-Path -LiteralPath $logPath) -and (Get-Item -LiteralPath $logPath).Length -gt 1MB) {
        Move-Item -LiteralPath $logPath -Destination ($logPath + '.1') -Force
    }
    Add-Content -LiteralPath $logPath -Value "$(Get-Date -Format o) $Message" -Encoding UTF8
}
$created = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\N8Commentary', [ref]$created)
if (-not $created) {
    $modeEvent = $null
    $name = if ($NoTray) { 'Local\N8Commentary_ManagedMode' } else { 'Local\N8Commentary_StandaloneMode' }
    if ([System.Threading.EventWaitHandle]::TryOpenExisting($name, [ref]$modeEvent)) { [void]$modeEvent.Set(); $modeEvent.Dispose() }
    $mutex.Dispose()
    return
}
$child = $null; $tray = $null; $icon = $null; $form = $null; $timer = $null
$stopEvent = $null; $managedEvent = $null; $standaloneEvent = $null
$script:registered = $false
$script:cueRegistered = $false
$script:cueAttempted = $false
$script:stopReason = 'requested'
$script:modeManaged = [bool]$NoTray
$script:obsSeen = $false
$script:pipeName = $null
try {
    $configPath = Join-Path $root 'config\settings.json'
    if (-not (Test-Path -LiteralPath $configPath)) { Copy-Item -LiteralPath (Join-Path $root 'config\settings.example.json') -Destination $configPath }
    $config = Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json
    if (-not ($config.PSObject.Properties.Name -contains 'obsStartupTimeoutSeconds') -or [int]$config.obsStartupTimeoutSeconds -lt 1 -or [int]$config.obsStartupTimeoutSeconds -gt 120) { throw 'Set obsStartupTimeoutSeconds between 1 and 120 in Commentary settings.' }
    $node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    if ((& $node --version) -notmatch '^v(?<major>\d+)\.' -or [int]$Matches.major -lt 22) { throw 'N8 Commentary requires Node.js 22 or later.' }
    $stopEvent = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::ManualReset, 'Local\N8Commentary_StopRequest')
    $managedEvent = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::AutoReset, 'Local\N8Commentary_ManagedMode')
    $standaloneEvent = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::AutoReset, 'Local\N8Commentary_StandaloneMode')
    [void]$stopEvent.Reset()
    if (@(Get-Process -Name obs64 -ErrorAction SilentlyContinue).Count -eq 0) {
        if (-not (Test-Path -LiteralPath $config.obsExecutable -PathType Leaf)) { throw 'Set obsExecutable in Commentary settings to your OBS executable.' }
        Start-Process -FilePath $config.obsExecutable -WorkingDirectory (Split-Path -Parent $config.obsExecutable) -WindowStyle Hidden | Out-Null
        Write-CommentaryLog 'Started OBS without starting recording or streaming.'
    } else { $script:obsSeen = $true }
    Add-Type -Path (Join-Path $root 'supervisor.cs') -ReferencedAssemblies System.Windows.Forms,System.Drawing
    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName = $node
    $start.Arguments = '"' + (Join-Path $root 'service.cjs') + '" ' + $PID
    $start.WorkingDirectory = $root
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $child = [System.Diagnostics.Process]::Start($start)
    $startedAt = Get-Date
    $form = New-Object N8CommentaryWindow
    $form.ShowInTaskbar = $false
    $form.WindowState = [System.Windows.Forms.FormWindowState]::Minimized
    $form.Opacity = 0
    $null = $form.Handle
    $tray = New-Object System.Windows.Forms.NotifyIcon
    $iconPath = Join-Path $root 'config\n8commentary.ico'
    if (Test-Path -LiteralPath $iconPath) { $icon = New-Object System.Drawing.Icon($iconPath); $tray.Icon = $icon }
    else { $tray.Icon = [System.Drawing.SystemIcons]::Application }
    $tray.Text = 'N8 Commentary - starting'
    $menu = New-Object System.Windows.Forms.ContextMenuStrip
    $statusItem = $menu.Items.Add('Starting OBS...'); $statusItem.Enabled = $false
    $null = $menu.Items.Add('-')
    $settingsItem = $menu.Items.Add('Settings'); $settingsItem.Add_Click({ Start-Process notepad.exe -ArgumentList ('"' + $configPath + '"') })
    $logsItem = $menu.Items.Add('Open log'); $logsItem.Add_Click({ Start-Process notepad.exe -ArgumentList ('"' + $logPath + '"') })
    $disarmItem = $menu.Items.Add('Disable F8'); $disarmItem.Add_Click({ if ($script:pipeName) { [N8CommentaryWindow]::Send($script:pipeName, '{"type":"control","action":"disarm"}') } })
    $null = $menu.Items.Add('-')
    $exitItem = $menu.Items.Add('Stop Commentary (leave OBS open)'); $exitItem.Add_Click({ [void]$stopEvent.Set() })
    $tray.ContextMenuStrip = $menu
    $tray.Visible = -not $script:modeManaged
    $timer = New-Object System.Windows.Forms.Timer
    $timer.Interval = 250
    $timer.Add_Tick({
        try {
            if ($managedEvent.WaitOne(0)) { $script:modeManaged = $true; $tray.Visible = $false }
            if ($standaloneEvent.WaitOne(0)) { $script:modeManaged = $false; $tray.Visible = $true }
            if ($stopEvent.WaitOne(0)) { $form.Close(); return }
            if ($child.HasExited) { $script:stopReason = 'controller-exited'; $form.Close(); return }
            $obsRunning = @(Get-Process -Name obs64 -ErrorAction SilentlyContinue).Count -gt 0
            if ($obsRunning) { $script:obsSeen = $true }
            elseif ($script:obsSeen) { $script:stopReason = 'obs-closed'; $form.Close(); return }
            elseif (((Get-Date) - $startedAt).TotalSeconds -gt [int]$config.obsStartupTimeoutSeconds) { $script:stopReason = 'obs-start-failed'; $form.Close(); return }
            if (-not $script:pipeName) {
                $endpointPath = Join-Path $runtime 'endpoint.json'
                if (Test-Path -LiteralPath $endpointPath) {
                    $endpoint = Get-Content -Raw -LiteralPath $endpointPath | ConvertFrom-Json
                    if ([int]$endpoint.controllerPid -eq $child.Id -and [int]$endpoint.protocolVersion -eq 2) { $script:pipeName = $endpoint.pipe; [N8CommentaryWindow]::Capability = [string]$endpoint.supervisorToken }
                }
            }
            if (Test-Path -LiteralPath $statePath) {
                $state = Get-Content -Raw -LiteralPath $statePath | ConvertFrom-Json
                if ([int]$state.pid -ne $PID -or [int]$state.controllerPid -ne $child.Id) { return }
                $age = ([datetime]::UtcNow - [datetime]::Parse($state.updatedAt).ToUniversalTime()).TotalSeconds
                if ($age -gt 10 -or $age -lt -10) {
                    if ($script:registered) { [void][N8CommentaryWindow]::UnregisterHotKey($form.Handle, 8); $script:registered = $false }
                    if ($script:cueRegistered) { [void][N8CommentaryWindow]::UnregisterHotKey($form.Handle, 7); $script:cueRegistered = $false }
                    $script:cueAttempted = $false
                    $statusItem.Text = 'Controller not responding. Restart Commentary.'
                    return
                }
                if ($state.cueWanted -and -not $script:cueAttempted -and $script:pipeName) {
                    $script:cueAttempted = $true
                    $script:cueRegistered = [N8CommentaryWindow]::RegisterHotKey($form.Handle, 7, 0x4000, 0x76)
                    if ($script:cueRegistered) { [N8CommentaryWindow]::Send($script:pipeName, '{"type":"control","action":"cueHotkey","ready":true}') }
                    else { [N8CommentaryWindow]::Send($script:pipeName, '{"type":"control","action":"cueHotkey","ready":false,"error":"F7 is already in use. Release it in the other application, then restart Commentary."}') }
                } elseif (-not $state.cueWanted -and $script:cueAttempted) {
                    if ($script:cueRegistered) { [void][N8CommentaryWindow]::UnregisterHotKey($form.Handle, 7) }
                    $script:cueRegistered = $false; $script:cueAttempted = $false
                } elseif ($state.cueWanted -and $script:cueRegistered -and -not $state.cueReady) {
                    [N8CommentaryWindow]::Send($script:pipeName, '{"type":"control","action":"cueHotkey","ready":true}')
                }
                $statusItem.Text = [string]$state.message
                $disarmItem.Enabled = [bool]$state.hotkeyWanted
                $title = if ($state.armed) { 'N8 Commentary - F8 ready' } else { 'N8 Commentary - ' + $state.state }
                $tray.Text = $title.Substring(0, [Math]::Min(63, $title.Length))
                if ($state.hotkeyWanted -and -not $script:registered -and $script:pipeName) {
                    $script:registered = [N8CommentaryWindow]::RegisterHotKey($form.Handle, 8, 0x4000, 0x77)
                    if ($script:registered) { [N8CommentaryWindow]::Send($script:pipeName, '{"type":"control","action":"hotkey","ready":true}') }
                    else { [N8CommentaryWindow]::Send($script:pipeName, '{"type":"control","action":"hotkey","ready":false,"error":"F8 is already in use. Stop the old Commentary session, then enable F8 again."}') }
                } elseif ($state.hotkeyWanted -and $script:registered -and -not $state.hotkeyReady -and $script:pipeName) {
                    [N8CommentaryWindow]::Send($script:pipeName, '{"type":"control","action":"hotkey","ready":true}')
                } elseif (-not $state.hotkeyWanted -and $script:registered) {
                    [void][N8CommentaryWindow]::UnregisterHotKey($form.Handle, 8); $script:registered = $false
                }
            }
            $key = 0
            while ($form.Keys.TryDequeue([ref]$key)) {
                if ($key -eq 8 -and $script:registered -and $script:pipeName) {
                    Write-CommentaryLog 'F8 pressed'
                    [N8CommentaryWindow]::Send($script:pipeName, '{"type":"control","action":"toggle"}')
                } elseif ($key -eq 7 -and $script:cueRegistered -and $script:pipeName) {
                    $foregroundChrome = [N8CommentaryWindow]::IsChromeForeground()
                    $cueCommand = @{ type = 'control'; action = 'cue'; foregroundChrome = $foregroundChrome } | ConvertTo-Json -Compress
                    Write-CommentaryLog 'F7 pressed'
                    [N8CommentaryWindow]::Send($script:pipeName, $cueCommand)
                }
            }
        } catch { Write-CommentaryLog ('Supervisor status check: ' + $_.Exception.Message) }
    })
    Write-CommentaryLog "Supervisor started: pid=$PID managed=$NoTray"
    $timer.Start()
    [System.Windows.Forms.Application]::Run($form)
} catch {
    Write-CommentaryLog ('Startup failed: ' + $_.Exception.Message)
    $script:stopReason = 'startup-failed'
    throw
} finally {
    if ($timer) { $timer.Stop(); $timer.Dispose() }
    if ($script:registered -and $form) { [void][N8CommentaryWindow]::UnregisterHotKey($form.Handle, 8) }
    if ($script:cueRegistered -and $form) { [void][N8CommentaryWindow]::UnregisterHotKey($form.Handle, 7) }
    if ($child -and -not $child.HasExited) {
        if ($script:pipeName) {
            $command = @{ type = 'control'; action = 'stop'; reason = $script:stopReason } | ConvertTo-Json -Compress
            [N8CommentaryWindow]::Send($script:pipeName, $command)
            [void]$child.WaitForExit(2000)
        }
        if (-not $child.HasExited) { $child.StandardInput.Close(); [void]$child.WaitForExit(2000) }
        if (-not $child.HasExited) { $child.Kill() }
    }
    # Preserve an explicit terminal reason even if the child crashed before it
    # could publish. Ignore another instance's state and never leave armed=true.
    try {
        $terminal = $null
        if (Test-Path -LiteralPath $statePath) {
            $saved = Get-Content -Raw -LiteralPath $statePath | ConvertFrom-Json
            if ([int]$saved.pid -eq $PID) { $terminal = $saved }
        }
        if (-not $terminal) {
            $terminal = [PSCustomObject]@{ schemaVersion = 1; version = '0.5.0'; pid = $PID; controllerPid = 0; state = 'stopped'; phase = 'stopped'; message = ''; text = ''; error = ''; armed = $false; hotkeyWanted = $false; hotkeyReady = $false; obsConnected = $false; browserConnected = $false; updatedAt = ''; stopReason = '' }
        }
        $terminal.state = 'stopped'; $terminal.phase = 'stopped'
        $terminal.armed = $false; $terminal.hotkeyWanted = $false; $terminal.hotkeyReady = $false
        $terminal.browserConnected = $false
        $terminal.updatedAt = (Get-Date).ToUniversalTime().ToString('o')
        $terminal | Add-Member -NotePropertyName stopReason -NotePropertyValue $script:stopReason -Force
        if ($script:stopReason -eq 'obs-closed') { $terminal.obsConnected = $false; $terminal.message = 'OBS closed. Commentary stopped.' }
        elseif ($script:stopReason -eq 'requested') { $terminal.message = 'Commentary stopped.' }
        else { $terminal.error = 'Commentary stopped: ' + $script:stopReason; $terminal.message = $terminal.error }
        $terminal.text = $terminal.message
        $temporary = $statePath + '.supervisor.tmp'
        [System.IO.File]::WriteAllText($temporary, ($terminal | ConvertTo-Json -Depth 8))
        Move-Item -LiteralPath $temporary -Destination $statePath -Force
    } catch { Write-CommentaryLog ('Could not save final status: ' + $_.Exception.Message) }
    if ($child) { $child.Dispose() }
    if ($tray) { $tray.Visible = $false; $tray.Dispose() }
    if ($icon) { $icon.Dispose() }
    if ($form) { $form.Dispose() }
    foreach ($handle in @($stopEvent, $managedEvent, $standaloneEvent)) { if ($handle) { $handle.Dispose() } }
    $mutex.ReleaseMutex(); $mutex.Dispose()
    Write-CommentaryLog ('Supervisor stopped: ' + $script:stopReason)
}
