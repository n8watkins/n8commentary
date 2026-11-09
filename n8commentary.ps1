# N8 Commentary desktop supervisor
# Version: 0.9.0
#
# Starts OBS if needed (minimized, never recording or streaming), protects
# runtime\, starts the Node controller (service.cjs) and hands the rest to
# the compiled N8CommentaryWindow (supervisor.cs): F7/F8, the controller
# link, OBS and controller exit, the stop and mode requests from N8 Tray,
# and the standalone tray icon. Nothing is polled while it runs.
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
    if ('N8CommentaryWindow' -as [type]) { [N8CommentaryWindow]::Log($Message); return }
    if ((Test-Path -LiteralPath $logPath) -and (Get-Item -LiteralPath $logPath).Length -gt 1MB) {
        Move-Item -LiteralPath $logPath -Destination ($logPath + '.1') -Force
    }
    Add-Content -LiteralPath $logPath -Value "$(Get-Date -Format o) $Message" -Encoding UTF8
}

# runtime\ holds the session tokens: only this user and SYSTEM may read it.
# Done here, in-process, instead of a PowerShell child per controller start.
function Protect-CommentaryRuntime {
    param([string]$Path)
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $system = New-Object Security.Principal.SecurityIdentifier 'S-1-5-18'
    $current = [IO.Directory]::GetAccessControl($Path)
    $ids = @($current.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value })
    if ($current.AreAccessRulesProtected -and $ids.Count -eq 2 -and $ids -contains $sid.Value -and $ids -contains $system.Value) { return }
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($id in @($sid, $system)) {
        $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($id, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
    }
    [IO.Directory]::SetAccessControl($Path, $acl)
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
$child = $null; $form = $null
$stopEvent = $null; $managedEvent = $null; $standaloneEvent = $null
$stopReason = 'requested'
try {
    $configPath = Join-Path $root 'config\settings.json'
    if (-not (Test-Path -LiteralPath $configPath)) { Copy-Item -LiteralPath (Join-Path $root 'config\settings.example.json') -Destination $configPath }
    $config = Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json
    if (-not ($config.PSObject.Properties.Name -contains 'obsStartupTimeoutSeconds') -or [int]$config.obsStartupTimeoutSeconds -lt 1 -or [int]$config.obsStartupTimeoutSeconds -gt 120) { throw 'Set obsStartupTimeoutSeconds between 1 and 120 in Commentary settings.' }
    $node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    if ((& $node --version) -notmatch '^v(?<major>\d+)\.' -or [int]$Matches.major -lt 22) { throw 'N8 Commentary requires Node.js 22 or later.' }
    Add-Type -Path (Join-Path $root 'supervisor.cs') -ReferencedAssemblies System.Windows.Forms, System.Drawing, System.Web.Extensions
    [N8CommentaryWindow]::LogPath = $logPath
    $stopEvent = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::ManualReset, 'Local\N8Commentary_StopRequest')
    $managedEvent = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::AutoReset, 'Local\N8Commentary_ManagedMode')
    $standaloneEvent = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::AutoReset, 'Local\N8Commentary_StandaloneMode')
    [void]$stopEvent.Reset()
    if (@(Get-Process -Name obs64 -ErrorAction SilentlyContinue).Count -eq 0) {
        if (-not (Test-Path -LiteralPath $config.obsExecutable -PathType Leaf)) { throw 'Set obsExecutable in Commentary settings to your OBS executable.' }
        # Minimized, not hidden: OBS's window stays one click away on the taskbar.
        Start-Process -FilePath $config.obsExecutable -WorkingDirectory (Split-Path -Parent $config.obsExecutable) -WindowStyle Minimized | Out-Null
        Write-CommentaryLog 'Started OBS minimized, without starting recording or streaming.'
    }
    Protect-CommentaryRuntime $runtime

    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName = $node
    $start.Arguments = '"' + (Join-Path $root 'service.cjs') + '" ' + $PID
    $start.WorkingDirectory = $root
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    # stdin is the controller's parent signal; stderr goes to this log.
    $start.RedirectStandardInput = $true
    $start.RedirectStandardError = $true
    $start.EnvironmentVariables['N8_COMMENTARY_RUNTIME_PROTECTED'] = '1'
    $start.EnvironmentVariables['N8_COMMENTARY_MANAGED'] = $(if ($NoTray) { '1' } else { '0' })
    $child = [System.Diagnostics.Process]::Start($start)

    $form = New-Object N8CommentaryWindow
    # The keys (cueKey, toggleKey), and whether the cue key is only taken
    # while Chrome is in front (cueKeyOnlyInChrome, default on).
    foreach ($entry in @(@{ setting = 'cueKey'; default = 'F7' }, @{ setting = 'toggleKey'; default = 'F8' })) {
        $text = if ($config.PSObject.Properties.Name -contains $entry.setting) { [string]$config.($entry.setting) } else { $entry.default }
        $modifiers = [uint32]0; $key = [uint32]0
        if (-not [N8CommentaryWindow]::TryParseKey($text, [ref]$modifiers, [ref]$key)) { throw "Set $($entry.setting) in Commentary settings to a key such as F7 or Ctrl+Alt+F7 (not '$text')." }
        if ($entry.setting -eq 'cueKey') { $form.CueKey = $key; $form.CueModifiers = $modifiers; $form.CueKeyName = $text }
        else { $form.ToggleKey = $key; $form.ToggleModifiers = $modifiers; $form.ToggleKeyName = $text }
    }
    if ($form.CueKey -eq $form.ToggleKey -and $form.CueModifiers -eq $form.ToggleModifiers) { throw 'cueKey and toggleKey must be different.' }
    $form.CueOnlyInChrome = -not ($config.PSObject.Properties.Name -contains 'cueKeyOnlyInChrome') -or [bool]$config.cueKeyOnlyInChrome
    $form.RuntimePath = $runtime
    $form.ConfigPath = $configPath
    $form.IconPath = Join-Path $root 'config\n8commentary.ico'
    $null = $form.Handle
    $form.CreateTrayIcon(-not $NoTray)
    $form.WatchEvents($stopEvent, $managedEvent, $standaloneEvent)
    $form.AttachController($child)
    $form.WatchObs([int]$config.obsStartupTimeoutSeconds)
    $form.WatchForeground()
    Write-CommentaryLog "Supervisor started: pid=$PID managed=$NoTray controller=$($child.Id)"
    [System.Windows.Forms.Application]::Run($form)
    $stopReason = $form.StopReason
} catch {
    Write-CommentaryLog ('Startup failed: ' + $_.Exception.Message)
    $stopReason = 'startup-failed'
    throw
} finally {
    if ($child -and -not $child.HasExited) {
        # The form asked the controller to stop with the reason; give it time
        # to publish, then close its stdin, then end it.
        [void]$child.WaitForExit(2000)
        if (-not $child.HasExited) { try { $child.StandardInput.Close() } catch { Write-CommentaryLog "controller stdin already closed" }; [void]$child.WaitForExit(2000) }
        if (-not $child.HasExited) { $child.Kill() }
    }
    # Preserve an explicit terminal reason even if the controller crashed
    # before it could publish. Ignore another instance's state, never leave
    # armed=true, and never keep the last video's title.
    try {
        $terminal = $null
        if (Test-Path -LiteralPath $statePath) {
            $saved = Get-Content -Raw -LiteralPath $statePath | ConvertFrom-Json
            if ([int]$saved.pid -eq $PID) { $terminal = $saved }
        }
        if (-not $terminal) {
            $terminal = [PSCustomObject]@{ schemaVersion = 2; version = '0.9.0'; pid = $PID; controllerPid = 0; state = 'stopped'; phase = 'stopped'; message = ''; text = ''; error = ''; armed = $false; hotkeyWanted = $false; hotkeyReady = $false; obsConnected = $false; browserConnected = $false; updatedAt = ''; stopReason = '' }
        }
        $terminal.state = 'stopped'; $terminal.phase = 'stopped'
        $terminal.armed = $false; $terminal.hotkeyWanted = $false; $terminal.hotkeyReady = $false
        $terminal.browserConnected = $false
        $terminal | Add-Member -NotePropertyName target -NotePropertyValue $null -Force
        $terminal.updatedAt = (Get-Date).ToUniversalTime().ToString('o')
        $terminal | Add-Member -NotePropertyName stopReason -NotePropertyValue $stopReason -Force
        if ($stopReason -eq 'obs-closed') { $terminal.obsConnected = $false; $terminal.message = 'OBS closed. Commentary stopped.'; $terminal.error = '' }
        elseif ($stopReason -eq 'requested') { $terminal.message = 'Commentary stopped.'; $terminal.error = '' }
        else { $terminal.error = 'Commentary stopped: ' + $stopReason; $terminal.message = $terminal.error }
        $terminal.text = $terminal.message
        $temporary = $statePath + '.supervisor.tmp'
        [System.IO.File]::WriteAllText($temporary, ($terminal | ConvertTo-Json -Depth 8))
        Move-Item -LiteralPath $temporary -Destination $statePath -Force
    } catch { Write-CommentaryLog ('Could not save final status: ' + $_.Exception.Message) }
    if ($child) { $child.Dispose() }
    if ($form) { $form.Dispose() }
    foreach ($handle in @($stopEvent, $managedEvent, $standaloneEvent)) { if ($handle) { $handle.Dispose() } }
    $mutex.ReleaseMutex(); $mutex.Dispose()
    Write-CommentaryLog ('Supervisor stopped: ' + $stopReason)
}
