# Play Salvage Basin against the AI (playable mode).
# From PowerShell, in the rts-game folder:
#   powershell -ExecutionPolicy Bypass -File tools\play.ps1
# Options: -Port 8342 (1024-65535; the team uses 8300-8399) -Seed 7
#          -NoBrowser -Ai hard (easy, normal, hard or 1-3)
#          -Style rusher (plain, rusher, boomer, turtle, auto) -MopUp
# Starts the sim server in WSL and opens http://localhost:<port>/ in
# the default browser once THIS server answers. Press Ctrl+C in this
# window to stop the server.
# If the port is busy it says so and starts nothing. If the build or
# the server fails, no browser opens.
param(
    [int]$Port = 8342,
    [int]$Seed = -1,
    [switch]$NoBrowser,
    [string]$Ai = "",
    [string]$Style = "",
    [switch]$MopUp
)
if ($Port -lt 1024 -or $Port -gt 65535) {
    Write-Host "Port $Port is out of range: use 1024-65535 (e.g. 8342)."
    exit 2
}

# Is something already listening on the port? (A WSL server shows up on
# Windows' 127.0.0.1 through WSL's localhost relay.)
function Test-PortBusy([int]$p) {
    $c = New-Object System.Net.Sockets.TcpClient
    try {
        $r = $c.BeginConnect('127.0.0.1', $p, $null, $null)
        if (-not $r.AsyncWaitHandle.WaitOne(800)) { return $false }
        $c.EndConnect($r)
        return $true
    } catch {
        return $false
    } finally {
        $c.Close()
    }
}
if (Test-PortBusy $Port) {
    $alt = if ($Port -eq 8399) { 8300 } else { $Port + 1 }
    Write-Host "Port $Port is already in use (another Salvage Basin server, or another program)."
    Write-Host "Stop that one first, or run: tools\play.ps1 -Port $alt"
    exit 3
}

$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
# Windows path -> WSL path. wslpath handles drive letters and UNC paths;
# fall back to /mnt/<drive>/... if it is not available.
$wslRoot = (& wsl -e wslpath -a $root 2>$null)
if ($LASTEXITCODE -ne 0 -or -not $wslRoot) {
    $drive = $root.Substring(0, 1).ToLower()
    $wslRoot = '/mnt/' + $drive + ($root.Substring(2) -replace '\\', '/')
}
$wslRoot = "$wslRoot".Trim()
$url = "http://localhost:$Port/"
# A random token: the browser opens only when the server answering on
# the port is the one started here (not an older one).
$token = [guid]::NewGuid().ToString('N')
Write-Host "Salvage Basin: starting the server in WSL; the game opens at $url"

$job = $null
if (-not $NoBrowser) {
    $job = Start-Job -ScriptBlock {
        param($u, $t)
        # Wait for the build and the server, up to three minutes. curl.exe
        # ships with Windows 10; Invoke-WebRequest timed out on WSL's
        # localhost relay in testing even when the server was up.
        for ($i = 0; $i -lt 180; $i++) {
            $got = & curl.exe -s -m 1 ($u + 'id')
            if ($LASTEXITCODE -eq 0 -and "$got".Trim() -eq $t) { Start-Process $u; return }
            Start-Sleep -Seconds 1
        }
        # Never "try anyway": a browser on a dead or foreign server only
        # confuses.
    } -ArgumentList $url, $token
}
# (PowerShell 5.1 drops empty arguments, so "no seed" is "-".)
$seedArg = if ($Seed -ge 0) { "$Seed" } else { '-' }
$wslArgs = @('-e', 'bash', "$wslRoot/tools/play.sh", "$Port", $seedArg, $token)
if ($Ai) { $wslArgs += @('--ai', $Ai) }
if ($Style) { $wslArgs += @('--style', $Style) }
if ($MopUp) { $wslArgs += '--mopup' }
& wsl @wslArgs
$code = $LASTEXITCODE
if ($job) {
    # The server has stopped (or never started): no browser after this.
    Stop-Job $job -ErrorAction SilentlyContinue
    Remove-Job $job -Force -ErrorAction SilentlyContinue
}
if ($code -eq 3) { Write-Host "Not started: the port is busy (see above)." }
elseif ($code -ne 0) { Write-Host "The server stopped with an error (exit code $code); see above." }
exit $code
