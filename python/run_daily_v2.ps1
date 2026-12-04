# run_daily_v2.ps1 -- Task Scheduler entry point (written 03/12/2026).
# Same three steps as run_daily.ps1 (run_daily.ps1 is left untouched), plus:
#   * the output of every step is captured in the log (the old transcript kept only start/end lines)
#   * exit codes are tracked and a meaningful process exit code is returned to Task Scheduler
#   * a degraded corporate-actions scrape (HTTP 403 / fewer than 15 categories) is retried, and if it
#     stays degraded the screen is NOT run (a wrong F5 would put a bad signal into the paper test)
#   * logs\last_run_status.txt (overwritten) and logs\status_history.csv (appended) say what happened
#
# Exit codes:  0 = OK (also when only broker_summary failed: the screen does not read it)
#              1 = live post failed / Apps Script replied ERROR or something unexpected
#              2 = live post SKIPPED (first-write-wins: no newer date; normal on an IDX holiday)
#              3 = live post OK but the Daily All Tickers prices post failed
#              4 = corporate-actions scrape still degraded after retries; screen NOT run
#              5 = the ingest step or corporate step could not be started at all
#              6 = RUN WINDOW GUARD: started on a weekday between 08:45 and 16:30 Jakarta time; nothing was run
#
# Run-window guard (added 04/12/2026): a Live post only counts for the paper test if it is made after the
# day's data is final and before the next trading session opens. On Monday-Friday, 08:45-16:30 Jakarta time
# is outside that window (before 16:30 the day's data is not final; after 08:45 the previous day's D+1 open
# may already have printed). Saturday, Sunday and all other hours are allowed (the Friday signal is valid
# until Monday 08:45). Use -Force to override, e.g. for a deliberate manual run. IDX holidays are not modelled.
#
# Test without touching any data:   -Simulate "ingestExit,corporateExit,screenExit,corporateCategories"
#   e.g.  powershell -NoProfile -ExecutionPolicy Bypass -File .\run_daily_v2.ps1 -Simulate "0,0,0,15"
# Test only the guard (runs nothing, writes nothing; exit 0 = allowed, 6 = blocked):
#   e.g.  powershell -NoProfile -ExecutionPolicy Bypass -File .\run_daily_v2.ps1 -SimulateNow "2026-12-07 10:00"

param(
    [string]$Simulate = "",
    [string]$SimulateNow = "",
    [switch]$Force
)

# Design choice (flip to $false to post even when the corporate scrape is degraded):
$SkipScreenIfCorporateDegraded = $true

$ErrorActionPreference = "Continue"
Set-Location -Path $PSScriptRoot

$logDir = Join-Path $PSScriptRoot "logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$logFile = Join-Path $logDir ("run_" + (Get-Date -Format "yyyyMMdd_HHmmss") + ".log")
$statusFile = Join-Path $logDir "last_run_status.txt"
$historyFile = Join-Path $logDir "status_history.csv"

Start-Transcript -Path $logFile | Out-Null

$sim = $null
if ($Simulate -ne "") {
    $sim = $Simulate.Split(",")
    if ($sim.Count -ne 4) {
        Write-Host "ERROR: -Simulate needs 4 comma-separated values, e.g. 0,0,0,15"
        Stop-Transcript | Out-Null
        exit 5
    }
    Write-Host "*** SIMULATION MODE: no commands will be run: $Simulate ***"
}

# ---- run-window guard -----------------------------------------------------------------------
$WindowBlockStart = New-TimeSpan -Hours 8 -Minutes 45     # 08:45 Jakarta, weekdays
$WindowBlockEnd = New-TimeSpan -Hours 16 -Minutes 30      # 16:30 Jakarta, weekdays
$inv = [System.Globalization.CultureInfo]::InvariantCulture

function Get-JakartaNow {
    try {
        $tz = [System.TimeZoneInfo]::FindSystemTimeZoneById("SE Asia Standard Time")
        return [System.TimeZoneInfo]::ConvertTimeFromUtc([DateTime]::UtcNow, $tz)
    }
    catch {
        return (Get-Date)
    }
}

function Test-RunWindowBlocked([datetime]$Now) {
    if ($Now.DayOfWeek -eq [System.DayOfWeek]::Saturday -or $Now.DayOfWeek -eq [System.DayOfWeek]::Sunday) { return $false }
    $t = $Now.TimeOfDay
    if ($t -ge $WindowBlockStart -and $t -lt $WindowBlockEnd) { return $true }
    return $false
}

$guardNow = $null
$guardTest = $false
if ($SimulateNow -ne "") {
    try {
        $guardNow = [datetime]::ParseExact($SimulateNow, "yyyy-MM-dd HH:mm", $inv)
    }
    catch {
        Write-Host "ERROR: -SimulateNow needs 'yyyy-MM-dd HH:mm' (Jakarta time), e.g. 2026-12-07 10:00"
        Stop-Transcript | Out-Null
        exit 5
    }
    $guardTest = $true
}
elseif ($null -eq $sim) {
    $guardNow = Get-JakartaNow
}

if ($null -ne $guardNow) {
    $guardBlocked = Test-RunWindowBlocked $guardNow
    $guardStamp = $guardNow.ToString("yyyy-MM-dd HH:mm", $inv) + " " + $guardNow.DayOfWeek
    if ($guardTest) {
        $verdict = "ALLOWED"
        if ($guardBlocked) { $verdict = "BLOCKED" }
        Write-Host ("GUARD TEST: {0} Jakarta -> {1}. Nothing was run and no status file was written." -f $guardStamp, $verdict)
        Stop-Transcript | Out-Null
        if ($guardBlocked) { exit 6 }
        exit 0
    }
    if ($guardBlocked -and $Force) {
        Write-Host ("*** -Force: run-window guard overridden ({0} Jakarta is inside the weekday 08:45-16:30 block) ***" -f $guardStamp)
    }
    elseif ($guardBlocked) {
        $nowTxt = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
        $detail = "now=$guardStamp Jakarta, blocked window 08:45-16:30 Mon-Fri; no step was run; use -Force to override"
        Write-Host ""
        Write-Host ("RUN OUTCOME: OUTSIDE_RUN_WINDOW (exit 6) -- {0}" -f $detail)
        Set-Content -Path $statusFile -Value @("time:     $nowTxt", "outcome:  OUTSIDE_RUN_WINDOW", "exit:     6", "detail:   $detail", "log:      $logFile") -Encoding ASCII
        if (-not (Test-Path $historyFile)) {
            Add-Content -Path $historyFile -Value "time,outcome,exit,ingest_exit,corporate_exit,corporate_categories,screen_exit,ingest_failed,simulated" -Encoding ASCII
        }
        Add-Content -Path $historyFile -Value ("{0},OUTSIDE_RUN_WINDOW,6,-1,-1,-1,-1,,no" -f $nowTxt) -Encoding ASCII
        Stop-Transcript | Out-Null
        exit 6
    }
}

$script:StepOutput = @()

function Invoke-Step {
    param([string]$Name, [scriptblock]$Cmd, [string]$SimCode)
    Write-Host ("=== {0} : {1} ===" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $Name)
    $script:StepOutput = @()
    $global:LASTEXITCODE = 99          # stays 99 if the command could not be started at all
    if ($SimCode -ne "") {
        Write-Host "(simulated)"
        $null = cmd /c ("exit " + $SimCode)
    }
    else {
        & $Cmd 2>&1 | ForEach-Object {
            $line = $_.ToString()
            $script:StepOutput += $line
            Write-Host $line
        }
    }
    $code = $LASTEXITCODE
    if ($null -eq $code) { $code = 99 }
    Write-Host ("=== {0} exit code: {1} ===" -f $Name, $code)
    return [int]$code
}

function Get-CorporateCategoryCount([string]$Text) {
    $m = [regex]::Matches($Text, "caType='")
    return $m.Count
}

function Test-CorporateDegraded([string]$Text, [int]$Count) {
    if ($Count -ne 15) { return $true }
    if ($Text -match "HTTP 403|cloudflare|Just a moment") { return $true }
    return $false
}

# ---- step 1: ingest -------------------------------------------------------------------------
$sI = ""; $sC = ""; $sS = ""; $sK = -1
if ($null -ne $sim) { $sI = $sim[0]; $sC = $sim[1]; $sS = $sim[2]; $sK = [int]$sim[3] }

$cIngest = Invoke-Step "idx daily (ingest)" { uv run idx daily } $sI
$ingestText = $script:StepOutput -join "`n"
$failedDatasets = ""
if ($ingestText -match "ingestion failed for:\s*([^\r\n]+)") { $failedDatasets = $Matches[1].Trim() }

# ---- step 2: corporate actions (retry while degraded) ---------------------------------------
$cCorp = Invoke-Step "idx corporate" { uv run idx corporate } $sC
$corpText = $script:StepOutput -join "`n"
$corpCount = Get-CorporateCategoryCount $corpText
if ($null -ne $sim) { $corpCount = $sK }
$corpDegraded = Test-CorporateDegraded $corpText $corpCount
$attempt = 1
while ($corpDegraded -and ($null -eq $sim) -and ($attempt -lt 3)) {
    $attempt++
    Write-Host ("corporate scrape looks degraded ({0} categories); waiting 90 s, attempt {1} of 3" -f $corpCount, $attempt)
    Start-Sleep -Seconds 90
    $cCorp = Invoke-Step "idx corporate (retry)" { uv run idx corporate } ""
    $corpText = $script:StepOutput -join "`n"
    $corpCount = Get-CorporateCategoryCount $corpText
    $corpDegraded = Test-CorporateDegraded $corpText $corpCount
}

# ---- step 3: screen + post ------------------------------------------------------------------
$cScreen = 99
$screenRan = $false
if ($corpDegraded -and $SkipScreenIfCorporateDegraded) {
    Write-Host "*** corporate-actions scrape still degraded: screen NOT run (wrong F5 would enter the paper test) ***"
}
else {
    $cScreen = Invoke-Step "daily_screen.py (screen + post)" { uv run python daily_screen.py } $sS
    $screenRan = $true
}

# ---- outcome --------------------------------------------------------------------------------
$outcome = ""
$final = 0
if ($corpDegraded -and (-not $screenRan)) { $outcome = "CORPORATE_DEGRADED_SCREEN_NOT_RUN"; $final = 4 }
elseif ($cScreen -eq 0) {
    $outcome = "OK"
    if ($cIngest -ne 0 -or $cCorp -ne 0 -or $corpDegraded) { $outcome = "OK_WITH_WARNING" }
    $final = 0
}
elseif ($cScreen -eq 1) { $outcome = "LIVE_POST_FAILED"; $final = 1 }
elseif ($cScreen -eq 2) { $outcome = "SKIPPED_NO_NEWER_DATE"; $final = 2 }
elseif ($cScreen -eq 3) { $outcome = "LIVE_OK_PRICES_POST_FAILED"; $final = 3 }
else { $outcome = "SCREEN_NOT_STARTED"; $final = 5 }

$now = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
$detail = "ingest_exit=$cIngest corporate_exit=$cCorp corporate_categories=$corpCount screen_exit=$cScreen"
if ($failedDatasets -ne "") { $detail += " ingest_failed=[$failedDatasets]" }
if ($null -ne $sim) { $detail += " SIMULATED" }

Write-Host ""
Write-Host ("RUN OUTCOME: {0} (exit {1}) -- {2}" -f $outcome, $final, $detail)

$statusLines = @(
    "time:     $now",
    "outcome:  $outcome",
    "exit:     $final",
    "detail:   $detail",
    "log:      $logFile"
)
Set-Content -Path $statusFile -Value $statusLines -Encoding ASCII
if (-not (Test-Path $historyFile)) {
    Add-Content -Path $historyFile -Value "time,outcome,exit,ingest_exit,corporate_exit,corporate_categories,screen_exit,ingest_failed,simulated" -Encoding ASCII
}
$simFlag = "no"; if ($null -ne $sim) { $simFlag = "yes" }
Add-Content -Path $historyFile -Value ("{0},{1},{2},{3},{4},{5},{6},{7},{8}" -f $now, $outcome, $final, $cIngest, $cCorp, $corpCount, $cScreen, ($failedDatasets -replace ",", ";"), $simFlag) -Encoding ASCII

Stop-Transcript | Out-Null
exit $final
