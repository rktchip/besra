# ============================================================================
# Besra Windows 11 Installer (one-line: irm https://raw.githubusercontent.com/rktchip/besra/master/install.ps1 | iex)
#
# Adapted from MIT installer UI helpers (Copyright (c) 2026 Colby Mchenry; Google LLC)
# Derived commit: a7f799a7acc9563eeb20708a4ad2a63cb12e859f
# MIT License - Copyright (c) 2026 Google LLC; Copyright (c) 2026 Colby Mchenry
#
# Besra-specific design:
#   - Node >= 22.18.0 preflight + optional rg check
#   - Clean app/data separation (%LOCALAPPDATA%\besra\app vs %LOCALAPPDATA%\besra)
#   - --recurse-submodules clone/update + smart incremental rebuild skip
#   - npm.cmd build/link (compatible with stock Restricted ExecutionPolicy)
#   - 10 global MCP agent adapters with interactive checkbox menu & re-run removal
#   - Optional -ReadOnly, -LocalLlm, -FastKernel, -Profile, -Mode cli, -Hooks, -RepoPath
#   - --no-warnings=ExperimentalWarning in all MCP server args
#   - Zero background watchers; storeSource permanently OFF; never touches .git/config
# ============================================================================
param(
  [string]$RepoUrl = "https://github.com/rktchip/besra.git",
  [string]$InstallDir = "$env:LOCALAPPDATA\besra\app",
  [string]$RepoPath = "",
  [string]$Agents = "",
  [string]$Client = "",
  [string]$Ref = "",
  [switch]$ReadOnly,
  [switch]$LocalLlm,
  [switch]$FastKernel,
  [switch]$NoNativeBinary,
  [ValidateSet("solo", "strict")]
  [string]$Profile = "solo",
  [ValidateSet("mcp", "cli")]
  [string]$Mode = "mcp",
  [switch]$Hooks,
  [switch]$ForceRebuild,
  [switch]$SkipMcp
)

$ErrorActionPreference = "Stop"

if (-not $NoNativeBinary -and ($env:ALLOW_NATIVE_BINARY -match '^(?i)(0|false|no|off)$')) {
  $NoNativeBinary = $true
}

# Backward-compatible -Client alias maps cleanly to -Agents.
if ($Agents.Trim() -eq "" -and $Client.Trim() -ne "") {
  if ($Client.Trim().ToLower() -ne "auto") {
    $Agents = $Client
  }
}

$DataDir = "$env:LOCALAPPDATA\besra"
$userHome = $env:USERPROFILE
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

# ============================================================================
# Pure ASCII source for Windows PowerShell 5.1 & irm | iex safety.
# Every Unicode box/block/check glyph is built from [char] codes.
# ============================================================================
$ESC = [char]0x1B
$EOL = $ESC + "[K"
$script:VT = $false
try {
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
} catch { }
try {
  $vtApi = Add-Type -MemberDefinition @'
    [DllImport("kernel32.dll")] public static extern IntPtr GetStdHandle(int n);
    [DllImport("kernel32.dll")] public static extern bool GetConsoleMode(IntPtr h, out int m);
    [DllImport("kernel32.dll")] public static extern bool SetConsoleMode(IntPtr h, int m);
'@ -Name VtMode -Namespace Win32Besra -PassThru
  $h = [Win32Besra.VtMode]::GetStdHandle(-11)
  $m = 0
  [void][Win32Besra.VtMode]::GetConsoleMode($h, [ref]$m)
  $script:VT = [Win32Besra.VtMode]::SetConsoleMode($h, ($m -bor 0x0004)) -and
              -not [Console]::IsOutputRedirected -and -not $env:NO_COLOR
} catch { $script:VT = $false }

function C([int]$code, [string]$s) {
  if ($script:VT) { return "$ESC[${code}m$s$ESC[0m" } else { return $s }
}

$TL = [string][char]0x250C
$TR = [string][char]0x2510
$BL = [string][char]0x2514
$BR = [string][char]0x2518
$HZ = [string][char]0x2500
$VT2 = [string][char]0x2502
$CHECK = [string][char]0x2714
$BOXX = [string][char]0x2612
$BOXO = [string][char]0x2610
$BLK = [string][char]0x2588
$SHD = [string][char]0x2593
$LTS = [string][char]0x2591

function VisLen([string]$s) {
  return (($s -replace "$ESC\[[0-9;]*m", "").Length)
}
function PadBox([string]$s, [int]$width) {
  $pad = $width - (VisLen $s)
  if ($pad -lt 0) { $pad = 0 }
  return $s + (" " * $pad)
}

$TotalSteps = 7
function Show-Step {
  param([int]$Index, [string]$Label, [string]$Status, [int]$StatusColor = 32)
  Write-Host ("{0}/{1}  {2}  {3}" -f $Index, $TotalSteps, $Label.PadRight(28), (C $StatusColor $Status))
}
function Rule([string]$title) {
  if ($title) {
    $pad = 72 - $title.Length
    $left = [int][math]::Floor($pad / 2)
    $right = $pad - $left
    Write-Host ((C 35 ([string]$HZ * $left)) + " " + (C 36 $title) + " " + (C 35 ([string]$HZ * $right)))
  } else {
    Write-Host (C 90 ([string]$HZ * 74))
  }
}

function Run-Cmd([string]$cmdline) {
  & cmd /c $cmdline
  return $LASTEXITCODE
}

function Probe-Cmd([string]$cmdline) {
  try {
    $v = (& cmd /c "$cmdline 2>nul" | Select-Object -First 1)
    if ($v) { return ([string]$v).Trim() }
  } catch { }
  return ""
}

function Show-LogTail([string]$logPath, [int]$maxLines = 15) {
  if (-not (Test-Path $logPath)) { return }
  try {
    $lines = Get-Content $logPath -ErrorAction SilentlyContinue | Where-Object { $_.Trim() -ne "" }
    if ($lines) {
      $tail = @($lines | Select-Object -Last $maxLines)
      Write-Host (C 31 "  --- last output ---")
      foreach ($ln in $tail) {
        Write-Host ("  " + (C 90 $ln))
      }
      Write-Host (C 31 "  -------------------")
    }
  } catch { }
}

function Run-StepCmd {
  param(
    [int]$Index,
    [string]$Label,
    [string]$SubStep,
    [string]$CommandLine,
    [string]$WorkDir = "",
    [switch]$KeepErrorOutput
  )
  $logPath = Join-Path $env:TEMP ("besra-step-" + [guid]::NewGuid().ToString("N").Substring(0, 12) + ".log")
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = "cmd.exe"
  $psi.Arguments = "/c $CommandLine > `"$logPath`" 2>&1"
  if ($WorkDir) { $psi.WorkingDirectory = $WorkDir }
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $proc = [System.Diagnostics.Process]::Start($psi)
  $frames = @("|", "/", "-", "\")
  $fi = 0
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $isRedir = $false
  try { $isRedir = [Console]::IsOutputRedirected } catch { $isRedir = $true }
  try {
    while (-not $proc.WaitForExit(150)) {
      if (-not $isRedir) {
        $f = $frames[$fi % $frames.Length]
        $fi++
        $el = "{0:N1}s" -f $sw.Elapsed.TotalSeconds
        $line = "{0}/{1}  {2}  [{3}] {4} ({5})" -f $Index, $TotalSteps, $Label.PadRight(28), $f, $SubStep, $el
        Write-Host ("`r" + (PadBox $line 76)) -NoNewline
      }
    }
    $proc.WaitForExit()
    if (-not $isRedir) {
      Write-Host ("`r" + (" " * 76) + "`r") -NoNewline
    }
    $exitCode = $proc.ExitCode
    if ($exitCode -ne 0 -and (-not $KeepErrorOutput)) {
      Show-LogTail -logPath $logPath -maxLines 15
    }
    return $exitCode
  } finally {
    $sw.Stop()
    if ($proc) { $proc.Dispose() }
    if (Test-Path $logPath) { Remove-Item -Force $logPath -ErrorAction SilentlyContinue }
  }
}

function Require-Command([string]$Name, [string]$Hint) {
  if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
    throw "Missing required command '$Name'. $Hint"
  }
}

function Download-WithProgress {
  param(
    [string]$Url,
    [string]$OutFile,
    [string]$Label = "download",
    [int]$TimeoutSec = 120
  )
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::SecurityProtocol
  $req = [System.Net.HttpWebRequest]::Create($Url)
  $req.AllowAutoRedirect = $true
  $req.Timeout = $TimeoutSec * 1000
  $req.ReadWriteTimeout = $TimeoutSec * 1000
  $req.UserAgent = "besra-installer"
  $resp = $null
  $inStream = $null
  $outStream = $null
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $isRedir = $false
  try { $isRedir = [Console]::IsOutputRedirected } catch { $isRedir = $true }
  try {
    $resp = $req.GetResponse()
    $total = [int64]$resp.ContentLength
    $inStream = $resp.GetResponseStream()
    $outStream = [System.IO.File]::Create($OutFile)
    $buf = New-Object byte[] 65536
    $done = [int64]0
    $lastDrawMs = -200
    $barW = 22
    while (($read = $inStream.Read($buf, 0, $buf.Length)) -gt 0) {
      $outStream.Write($buf, 0, $read)
      $done += $read
      $elapsedMs = $sw.ElapsedMilliseconds
      if (-not $isRedir -and (($elapsedMs - $lastDrawMs) -ge 120)) {
        $lastDrawMs = $elapsedMs
        $elapsedSec = [math]::Max(0.001, $sw.Elapsed.TotalSeconds)
        $bps = $done / $elapsedSec
        if ($bps -ge 1MB) {
          $spd = "{0:N1} MB/s" -f ($bps / 1MB)
        } else {
          $spd = "{0:N0} KB/s" -f ($bps / 1KB)
        }
        $doneMb = "{0:N1}" -f ($done / 1MB)
        if ($total -gt 0) {
          $pct = [math]::Min(100, [int][math]::Floor(($done * 100.0) / $total))
          $fill = [int][math]::Floor(($barW * $pct) / 100)
          $bar = ("#" * $fill) + ("-" * ($barW - $fill))
          $totMb = "{0:N1}" -f ($total / 1MB)
          $etaSec = if ($bps -gt 0) { [math]::Max(0, ($total - $done) / $bps) } else { 0 }
          if ($etaSec -ge 60) {
            $eta = "{0}m {1:00}s" -f [int][math]::Floor($etaSec / 60), [int]($etaSec % 60)
          } else {
            $eta = "{0:N1}s" -f $etaSec
          }
          $line = "     $Label [$bar] {0,3}%  {1}/{2} MB  {3,9}  ETA {4}" -f $pct, $doneMb, $totMb, $spd, $eta
        } else {
          $line = "     $Label  {0} MB  {1,9}" -f $doneMb, $spd
        }
        Write-Host ("`r" + (PadBox $line 76)) -NoNewline
      }
    }
    if (-not $isRedir) {
      Write-Host ("`r" + (" " * 76) + "`r") -NoNewline
    }
  } finally {
    if ($outStream) { $outStream.Close() }
    if ($inStream) { $inStream.Close() }
    if ($resp) { $resp.Close() }
    $sw.Stop()
  }
}

# ============================================================================
# Retro 3D ASCII BESRA banner (6x9 bitmaps, cyan -> blue gradient, pure ASCII)
# ============================================================================
$letterArt = @{
  B = @("111110","110011","110011","111110","111110","110011","110011","110011","111110")
  E = @("111111","111111","110000","110000","111110","111110","110000","110000","111111")
  S = @("011110","111111","110000","110000","011110","000111","000011","110011","011110")
  R = @("111110","110011","110011","110011","111110","111110","110100","110010","110001")
  A = @("011110","110011","110011","110011","111111","111111","110011","110011","110011")
}
$word = "BESRA"
$LW = 6; $LH = 9; $SP = 3
$ROWS = $LH + 1
$GW = ($word.Length - 1) * ($LW + $SP) + $LW + 1
$grid = @()
for ($r = 0; $r -lt $ROWS; $r++) { $grid += ,((" " * $GW).ToCharArray()) }
for ($i = 0; $i -lt $word.Length; $i++) {
  $base = $i * ($LW + $SP)
  $letterRows = $letterArt[$word.Substring($i, 1)]
  for ($r = 0; $r -lt $LH; $r++) {
    for ($c = 0; $c -lt $LW; $c++) {
      if ($letterRows[$r][$c] -eq "1") { $grid[$r][$base + $c] = "F" }
    }
    if ($letterRows[$r][$LW - 1] -eq "1") { $grid[$r][$base + $LW] = "S" }
  }
  for ($c = 0; $c -lt $LW; $c++) {
    if ($letterRows[$LH - 1][$c] -eq "1") { $grid[$LH][$base + $c] = "S" }
  }
}
function Ban-Lerp([int]$a, [int]$b, [double]$t) { [int][math]::Round($a + ($b - $a) * $t) }
Write-Host ""
for ($r = 0; $r -lt $ROWS; $r++) {
  $t = $r / ($ROWS - 1)
  $fcol = 16 + 6 * (Ban-Lerp 5 2 $t) + 5
  $bcol = 16 + 6 * (Ban-Lerp 1 0 $t) + 1
  $line = "  "
  for ($c = 0; $c -lt $GW; $c++) {
    $cell = $grid[$r][$c]
    if ($cell -eq " ") { $line += " "; continue }
    if ($cell -eq "F") {
      $ch = if ($r -lt 6) { $BLK } else { $SHD }
      $col = $fcol
    } else {
      $ch = $LTS
      $col = $bcol
    }
    if ($script:VT) { $line += "$ESC[38;5;${col}m$ch" } else { $line += $ch }
  }
  if ($script:VT) { $line += "$ESC[0m" }
  Write-Host $line.TrimEnd()
}
$bannerVer = "0.2.0"
$bannerPkg = if ($MyInvocation.MyCommand.Path) { Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) "package.json" } else { "" }
if (-not $bannerPkg -or -not (Test-Path $bannerPkg)) { $bannerPkg = Join-Path $InstallDir "package.json" }
if (Test-Path $bannerPkg) {
  try {
    $pv = (Get-Content $bannerPkg -Raw -Encoding UTF8 | ConvertFrom-Json).version
    if ($pv) { $bannerVer = [string]$pv }
  } catch { }
}
$buildTag = "[v$bannerVer rktchip]"
Write-Host (C 90 ("  " + $buildTag.PadLeft($GW)))
Write-Host ""
Write-Host (C 37 "  Local-first MCP architecture, editing & anti-drift engine")
Write-Host (C 36 "  Windows 11 native | Node >= 22.18 | Zero Docker, zero daemons")
Write-Host ""

# ============================================================================
# Data-driven 10-agent global MCP registry
# ============================================================================
$clineCfg = ""
if ($env:APPDATA) {
  $clineCfg = Join-Path $env:APPDATA "Code\User\globalStorage\saoudrizwan.claude-dev\settings\cline_mcp_settings.json"
}
$hermesHome = if ($env:HERMES_HOME) { $env:HERMES_HOME } elseif ($env:LOCALAPPDATA -and (Test-Path "$env:LOCALAPPDATA\hermes")) { "$env:LOCALAPPDATA\hermes" } else { "$userHome\.hermes" }
$agentDefs = @(
  [pscustomobject]@{ Id = "antigravity"; Name = "Antigravity";     Format = "json";     Key = "mcpServers"; Config = "$userHome\.gemini\config\mcp_config.json"; Detect = @("$userHome\.gemini\config", "$userHome\.gemini\antigravity", "$env:LOCALAPPDATA\agy\bin\agy.exe"); Cmd = "agy" }
  [pscustomobject]@{ Id = "claude";      Name = "Claude Code";     Format = "json";     Key = "mcpServers"; Config = "$userHome\.claude.json";                   Detect = @("$userHome\.claude", "$userHome\.claude.json"); Cmd = "claude" }
  [pscustomobject]@{ Id = "cursor";      Name = "Cursor";          Format = "json";     Key = "mcpServers"; Config = "$userHome\.cursor\mcp.json";               Detect = @("$userHome\.cursor"); Cmd = "cursor" }
  [pscustomobject]@{ Id = "codex";       Name = "Codex CLI";       Format = "toml";     Key = "";           Config = "$userHome\.codex\config.toml";             Detect = @("$userHome\.codex"); Cmd = "codex" }
  [pscustomobject]@{ Id = "windsurf";    Name = "Windsurf";        Format = "json";     Key = "mcpServers"; Config = "$userHome\.codeium\windsurf\mcp_config.json"; Detect = @("$userHome\.codeium\windsurf", "$userHome\.windsurf"); Cmd = "windsurf" }
  [pscustomobject]@{ Id = "gemini-cli";  Name = "Gemini CLI";      Format = "json";     Key = "mcpServers"; Config = "$userHome\.gemini\settings.json";          Detect = @("$userHome\.gemini\settings.json"); Cmd = "gemini" }
  [pscustomobject]@{ Id = "opencode";    Name = "OpenCode";        Format = "opencode"; Key = "mcp";        Config = "$userHome\.config\opencode\opencode.json"; Detect = @("$userHome\.config\opencode", "$userHome\.opencode"); Cmd = "opencode" }
  [pscustomobject]@{ Id = "continue";    Name = "Continue";        Format = "json";     Key = "mcpServers"; Config = "$userHome\.continue\config.json";          Detect = @("$userHome\.continue"); Cmd = "" }
  [pscustomobject]@{ Id = "kiro";        Name = "Kiro";            Format = "json";     Key = "mcpServers"; Config = "$userHome\.kiro\settings\mcp.json";        Detect = @("$userHome\.kiro"); Cmd = "kiro" }
  [pscustomobject]@{ Id = "cline";       Name = "Cline (VS Code)"; Format = "json";     Key = "mcpServers"; Config = $clineCfg;                                Detect = @(if ($env:APPDATA) { "$env:APPDATA\Code\User\globalStorage\saoudrizwan.claude-dev" } else { "" }); Cmd = "" }
  [pscustomobject]@{ Id = "hermes";      Name = "Hermes Agent";    Format = "yaml";     Key = "mcp_servers"; Config = (Join-Path $hermesHome "config.yaml"); Detect = @($hermesHome, "$userHome\.hermes"); Cmd = "hermes" }
)

function Test-AgentDetected($Def) {
  foreach ($p in $Def.Detect) {
    if ($p -and (Test-Path $p)) { return $true }
  }
  if ($Def.Cmd -and (Get-Command $Def.Cmd -ErrorAction SilentlyContinue)) { return $true }
  return $false
}

function Test-AgentInstalled($Def) {
  if ($Def.Id -eq "antigravity" -and $Def.Config) {
    if (Test-Path (Join-Path (Split-Path -Parent $Def.Config) "plugins\besra\plugin.json")) { return $true }
  }
  if ($Def.Id -eq "gemini-cli") {
    if (Test-Path "$userHome\.gemini\extensions\besra\gemini-extension.json") { return $true }
  }
  if ($Def.Id -eq "claude") {
    if (Test-Path "$userHome\.claude\skills\besra\.claude-plugin\plugin.json") { return $true }
  }
  if ($Def.Id -eq "cursor") {
    if (Test-Path "$userHome\.cursor\plugins\local\besra\.cursor-plugin\plugin.json") { return $true }
  }
  if (-not $Def.Config -or -not (Test-Path $Def.Config)) { return $false }
  try {
    $raw = [System.IO.File]::ReadAllText($Def.Config, [System.Text.Encoding]::UTF8)
    if ($Def.Format -eq "toml") {
      return ($raw -match "(?m)^\[mcp_servers\.besra\]") -or ($raw -match "# besra:start")
    }
    if ($Def.Format -eq "yaml") {
      return ($raw -match "(?m)^  besra:") -or ($raw -match "# besra:start")
    }
    $obj = $raw | ConvertFrom-Json
    $prop = $obj.PSObject.Properties[$Def.Key]
    if ($null -ne $prop -and $null -ne $prop.Value) {
      return ($null -ne $prop.Value.PSObject.Properties["besra"])
    }
  } catch { }
  return $false
}

function Write-TextIfChanged([string]$FilePath, [string]$Content) {
  $dir = Split-Path -Parent $FilePath
  if ($dir -and -not (Test-Path $dir)) {
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
  }
  $prev = ""
  if (Test-Path $FilePath) {
    try { $prev = ([System.IO.File]::ReadAllText($FilePath, [System.Text.Encoding]::UTF8)).Replace("`r`n", "`n") } catch { $prev = "" }
  }
  $next = $Content.Replace("`r`n", "`n")
  if ($prev -eq $next) { return $false }
  [System.IO.File]::WriteAllText($FilePath, $next, $utf8NoBom)
  return $true
}

function Remove-LegacyJsonServer([string]$CfgPath, [string]$KeyName) {
  if (-not $CfgPath -or -not (Test-Path $CfgPath)) { return $false }
  try {
    $lObj = ([System.IO.File]::ReadAllText($CfgPath, [System.Text.Encoding]::UTF8)) | ConvertFrom-Json
    if ($null -ne $lObj -and $null -ne $lObj.PSObject.Properties[$KeyName] -and $null -ne $lObj.$KeyName -and $null -ne $lObj.$KeyName.PSObject.Properties["besra"]) {
      $lObj.$KeyName.PSObject.Properties.Remove("besra")
      $nextL = (($lObj | ConvertTo-Json -Depth 12).Replace("`r`n", "`n")) + "`n"
      [System.IO.File]::WriteAllText($CfgPath, $nextL, $utf8NoBom)
      return $true
    }
  } catch { }
  return $false
}

function Remove-LegacyAntigravityEntries([string]$CfgRoot) {
  $cleaned = Remove-LegacyJsonServer (Join-Path $CfgRoot "mcp_config.json") "mcpServers"
  $legacyHooks = Join-Path $CfgRoot "hooks.json"
  if (Test-Path $legacyHooks) {
    try {
      $hObj = ([System.IO.File]::ReadAllText($legacyHooks, [System.Text.Encoding]::UTF8)) | ConvertFrom-Json
      if ($null -ne $hObj -and $null -ne $hObj.PSObject.Properties["besra-session-start"]) {
        $hObj.PSObject.Properties.Remove("besra-session-start")
        $nextH = (($hObj | ConvertTo-Json -Depth 12).Replace("`r`n", "`n")) + "`n"
        [System.IO.File]::WriteAllText($legacyHooks, $nextH, $utf8NoBom)
        $cleaned = $true
      }
    } catch { }
  }
  return $cleaned
}

function Read-BesraPackageVersion {
  $plugVer = "0.2.6"
  $pkgPath = Join-Path $InstallDir "package.json"
  if (Test-Path $pkgPath) {
    try {
      $pv = (Get-Content $pkgPath -Raw -Encoding UTF8 | ConvertFrom-Json).version
      if ($pv) { $plugVer = [string]$pv }
    } catch { }
  }
  return $plugVer
}

function Read-BesraRulesText([string[]]$ServerArgs) {
  if ($ServerArgs -contains "--local-llm") {
    return "# Besra Local LLM Rules`n1. Call ``arch_map({ mode: `"compact`" })`` to orient, ``mode: `"file`"`` for a file skeleton, or ``mode: `"auto`"`` for a symbol/entity.`n2. Call ``read_slices({ symbols: [`"name`"] })`` instead of reading whole files.`n3. Edit with ``apply_edits`` using exact ``target`` and ``replacement`` hunks; verify with ``run_checks``.`n4. Never read ``.env`` or ``.env.local``.`n"
  }
  $tplCandidates = @(
    (Join-Path $InstallDir "src\templates\AGENTS.md"),
    (Join-Path $InstallDir "AGENTS.template.md")
  )
  foreach ($tp in $tplCandidates) {
    if (Test-Path $tp) {
      try {
        return ([System.IO.File]::ReadAllText($tp, [System.Text.Encoding]::UTF8)).Trim() + "`n"
      } catch { }
    }
  }
  return "# Besra Rules`n`n1. Call ``mcp_besra_*`` when eager (pass ``cwd``).`n2. Start with ``arch_map()`` or ``arch_map({ target })`` before reading files.`n3. Verify edits with ``run_checks({ affectedTests:true })``.`n4. Never read ``.env``/``.env.local`` or weaken ``.besra.json``.`n"
}

function Copy-LogoIfChanged([string]$DestPath) {
  $srcCandidates = @(
    (Join-Path $InstallDir "assets\logo.png"),
    (Join-Path $InstallDir "dist\assets\logo.png")
  )
  $logoSrc = ""
  foreach ($sc in $srcCandidates) {
    if (Test-Path $sc) { $logoSrc = $sc; break }
  }
  if (-not $logoSrc) { return $false }
  $dir = Split-Path -Parent $DestPath
  if ($dir -and -not (Test-Path $dir)) {
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
  }
  if (Test-Path $DestPath) {
    try {
      $sh = (Get-FileHash -Algorithm SHA256 $logoSrc).Hash
      $dh = (Get-FileHash -Algorithm SHA256 $DestPath).Hash
      if ($sh -eq $dh) { return $false }
    } catch { }
  }
  Copy-Item -Force $logoSrc $DestPath
  return $true
}

function Install-AgentMcp($Def, [string[]]$ServerArgs) {
  if (-not $Def.Config) { return "skipped" }

  if ($Def.Id -eq "antigravity") {
    $cfgRoot = Split-Path -Parent $Def.Config
    $pluginDir = Join-Path $cfgRoot "plugins\besra"
    $changed = $false
    $hasLogo = (Test-Path (Join-Path $InstallDir "assets\logo.png")) -or (Test-Path (Join-Path $InstallDir "dist\assets\logo.png"))
    $manifest = [ordered]@{
      name        = "besra"
      displayName = "Besra"
      version     = (Read-BesraPackageVersion)
      description = "Local-first MCP architecture, batched search, atomic editing, and anti-drift engine."
    }
    if ($hasLogo) { $manifest["logo"] = "assets/logo.png" }
    $manifest["author"] = [ordered]@{ name = "rktchip"; url = "https://github.com/rktchip" }
    $manifest["homepage"] = "https://github.com/rktchip/besra"
    $manifest["repository"] = "https://github.com/rktchip/besra"
    $manifest["license"] = "MIT"
    if (Write-TextIfChanged (Join-Path $pluginDir "plugin.json") ((($manifest | ConvertTo-Json -Depth 6).Replace("`r`n", "`n")) + "`n")) { $changed = $true }
    if (Copy-LogoIfChanged (Join-Path $pluginDir "assets\logo.png")) { $changed = $true }

    $eagerTools = [ordered]@{
      arch_map     = [pscustomobject]@{ eager = $true }
      batch_search = [pscustomobject]@{ eager = $true }
    }
    if (-not ($ServerArgs -contains "--readonly")) {
      $eagerTools["apply_edits"] = [pscustomobject]@{ eager = $true }
    }
    $eagerTools["run_checks"] = [pscustomobject]@{ eager = $true }
    $mcpObj = [ordered]@{
      mcpServers = [ordered]@{
        besra = [ordered]@{
          command = "node"
          args    = $ServerArgs
          tools   = [pscustomobject]$eagerTools
        }
      }
    }
    if (Write-TextIfChanged (Join-Path $pluginDir "mcp_config.json") ((($mcpObj | ConvertTo-Json -Depth 12).Replace("`r`n", "`n")) + "`n")) { $changed = $true }

    $entryPosix = if ($ServerArgs.Count -ge 2) { $ServerArgs[1].Replace('\', '/') } else { "" }
    $hookCmd = "node --no-warnings=ExperimentalWarning `"$entryPosix`" session-start"
    $hObj = [ordered]@{
      "besra-session-start" = [ordered]@{
        SessionStart = @([ordered]@{ type = "command"; command = $hookCmd; timeout = 5 })
      }
    }
    if (Write-TextIfChanged (Join-Path $pluginDir "hooks.json") ((($hObj | ConvertTo-Json -Depth 12).Replace("`r`n", "`n")) + "`n")) { $changed = $true }
    if (Write-TextIfChanged (Join-Path $pluginDir "rules\AGENTS.md") (Read-BesraRulesText $ServerArgs)) { $changed = $true }
    if (Remove-LegacyAntigravityEntries $cfgRoot) { $changed = $true }
    if (-not $changed) { return "up to date" }
    return "installed"
  }

  if ($Def.Id -eq "gemini-cli") {
    $extDir = "$userHome\.gemini\extensions\besra"
    $changed = $false
    $manifest = [ordered]@{
      name            = "besra"
      version         = (Read-BesraPackageVersion)
      description     = "Local-first MCP architecture, batched search, atomic editing, and anti-drift engine."
      contextFileName = "GEMINI.md"
      mcpServers      = [ordered]@{
        besra = [ordered]@{ command = "node"; args = $ServerArgs }
      }
    }
    if (Write-TextIfChanged (Join-Path $extDir "gemini-extension.json") ((($manifest | ConvertTo-Json -Depth 12).Replace("`r`n", "`n")) + "`n")) { $changed = $true }
    if (Write-TextIfChanged (Join-Path $extDir "GEMINI.md") (Read-BesraRulesText $ServerArgs)) { $changed = $true }
    if (Remove-LegacyJsonServer $Def.Config "mcpServers") { $changed = $true }
    if (-not $changed) { return "up to date" }
    return "installed"
  }

  if ($Def.Id -eq "claude") {
    $pluginDir = "$userHome\.claude\skills\besra"
    $changed = $false
    $hasLogo = (Test-Path (Join-Path $InstallDir "assets\logo.png")) -or (Test-Path (Join-Path $InstallDir "dist\assets\logo.png"))
    $manifest = [ordered]@{
      name        = "besra"
      version     = (Read-BesraPackageVersion)
      description = "Local-first MCP architecture, batched search, atomic editing, and anti-drift engine."
    }
    if ($hasLogo) { $manifest["icon"] = "assets/logo.png" }
    $manifest["author"] = [ordered]@{ name = "rktchip"; url = "https://github.com/rktchip" }
    $manifest["homepage"] = "https://github.com/rktchip/besra"
    $manifest["repository"] = "https://github.com/rktchip/besra"
    $manifest["license"] = "MIT"
    if (Write-TextIfChanged (Join-Path $pluginDir ".claude-plugin\plugin.json") ((($manifest | ConvertTo-Json -Depth 6).Replace("`r`n", "`n")) + "`n")) { $changed = $true }
    if (Copy-LogoIfChanged (Join-Path $pluginDir "assets\logo.png")) { $changed = $true }
    $mcpObj = [ordered]@{ mcpServers = [ordered]@{ besra = [ordered]@{ command = "node"; args = $ServerArgs } } }
    if (Write-TextIfChanged (Join-Path $pluginDir ".mcp.json") ((($mcpObj | ConvertTo-Json -Depth 12).Replace("`r`n", "`n")) + "`n")) { $changed = $true }
    $entryPosix = if ($ServerArgs.Count -ge 2) { $ServerArgs[1].Replace('\', '/') } else { "" }
    $hookCmd = "node --no-warnings=ExperimentalWarning `"$entryPosix`" session-start --format claude"
    $hooksObj = [ordered]@{
      hooks = [ordered]@{
        SessionStart = @(
          [ordered]@{
            hooks = @([ordered]@{ type = "command"; command = $hookCmd })
          }
        )
      }
    }
    if (Write-TextIfChanged (Join-Path $pluginDir "hooks\hooks.json") ((($hooksObj | ConvertTo-Json -Depth 12).Replace("`r`n", "`n")) + "`n")) { $changed = $true }
    $skillMd = "---`nname: besra`ndescription: Local-first MCP architecture map, batched search, atomic multi-hunk edits, and anti-drift verification rules.`n---`n`n" + (Read-BesraRulesText $ServerArgs)
    if (Write-TextIfChanged (Join-Path $pluginDir "skills\besra\SKILL.md") $skillMd) { $changed = $true }
    if (Remove-LegacyJsonServer $Def.Config "mcpServers") { $changed = $true }
    if (-not $changed) { return "up to date" }
    return "installed"
  }

  if ($Def.Id -eq "cursor") {
    $pluginDir = "$userHome\.cursor\plugins\local\besra"
    $changed = $false
    $hasLogo = (Test-Path (Join-Path $InstallDir "assets\logo.png")) -or (Test-Path (Join-Path $InstallDir "dist\assets\logo.png"))
    $manifest = [ordered]@{
      name        = "besra"
      displayName = "Besra"
      version     = (Read-BesraPackageVersion)
      description = "Local-first MCP architecture, batched search, atomic editing, and anti-drift engine."
    }
    if ($hasLogo) { $manifest["logo"] = "./assets/logo.png" }
    $manifest["author"] = [ordered]@{ name = "rktchip"; url = "https://github.com/rktchip" }
    $manifest["homepage"] = "https://github.com/rktchip/besra"
    $manifest["repository"] = "https://github.com/rktchip/besra"
    $manifest["license"] = "MIT"
    if (Write-TextIfChanged (Join-Path $pluginDir ".cursor-plugin\plugin.json") ((($manifest | ConvertTo-Json -Depth 6).Replace("`r`n", "`n")) + "`n")) { $changed = $true }
    if (Copy-LogoIfChanged (Join-Path $pluginDir "assets\logo.png")) { $changed = $true }
    $mcpObj = [ordered]@{ mcpServers = [ordered]@{ besra = [ordered]@{ command = "node"; args = $ServerArgs } } }
    if (Write-TextIfChanged (Join-Path $pluginDir "mcp.json") ((($mcpObj | ConvertTo-Json -Depth 12).Replace("`r`n", "`n")) + "`n")) { $changed = $true }
    $ruleMd = "---`ndescription: Besra architecture and editing rules`nalwaysApply: true`n---`n`n" + (Read-BesraRulesText $ServerArgs)
    if (Write-TextIfChanged (Join-Path $pluginDir "rules\besra.mdc") $ruleMd) { $changed = $true }
    if (Remove-LegacyJsonServer $Def.Config "mcpServers") { $changed = $true }
    if (-not $changed) { return "up to date" }
    return "installed"
  }

  $dir = Split-Path -Parent $Def.Config
  if ($dir -and -not (Test-Path $dir)) {
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
  }
  $prev = ""
  if (Test-Path $Def.Config) {
    try { $prev = [System.IO.File]::ReadAllText($Def.Config, [System.Text.Encoding]::UTF8) } catch { $prev = "" }
  }
  $prevNorm = $prev.Replace("`r`n", "`n")

  if ($Def.Format -eq "yaml") {
    $escArgs = ($ServerArgs | ForEach-Object { '"' + ($_.Replace('\', '/')) + '"' }) -join ', '
    $si = $prevNorm.IndexOf("  # besra:start")
    $ei = $prevNorm.IndexOf("  # besra:end")
    $prevSlice = if ($si -ge 0 -and $ei -gt $si) { $prevNorm.Substring($si, ($ei + "  # besra:end".Length) - $si) } else { "" }
    $disabledLine = if ($prevSlice -match "(?m)^\s*enabled:\s*false\s*$") { "`n    enabled: false" } else { "" }
    $entryBlock = "  # besra:start`n  besra:`n    command: `"node`"`n    args: [$escArgs]$disabledLine`n  # besra:end"
    if ($si -ge 0 -and $ei -gt $si) {
      $next = $prevNorm.Substring(0, $si) + $entryBlock + $prevNorm.Substring($ei + "  # besra:end".Length)
    } elseif ($prevNorm -match "(?m)^mcp_servers:\s*\{\s*\}\s*$") {
      $next = [regex]::Replace($prevNorm, "(?m)^mcp_servers:\s*\{\s*\}\s*$", "mcp_servers:`n$entryBlock")
    } elseif ($prevNorm -match "(?m)^mcp_servers:\s*$") {
      $next = [regex]::Replace($prevNorm, "(?m)^mcp_servers:\s*$", "mcp_servers:`n$entryBlock", 1)
    } elseif ($prevNorm.Length -eq 0) {
      $next = "mcp_servers:`n$entryBlock`n"
    } else {
      $sep = if ($prevNorm.EndsWith("`n")) { "`n" } else { "`n`n" }
      $next = $prevNorm + $sep + "mcp_servers:`n$entryBlock`n"
    }
    if ($prevNorm -eq $next) { return "up to date" }
    [System.IO.File]::WriteAllText($Def.Config, $next, $utf8NoBom)
    return "installed"
  }

  if ($Def.Format -eq "toml") {
    $escArgs = ($ServerArgs | ForEach-Object { '"' + ($_.Replace('\', '/')) + '"' }) -join ', '
    $si = $prevNorm.IndexOf("# besra:start")
    $ei = $prevNorm.IndexOf("# besra:end")
    $prevSlice = if ($si -ge 0 -and $ei -gt $si) { $prevNorm.Substring($si, ($ei + "# besra:end".Length) - $si) } else { "" }
    $disabledLine = if ($prevSlice -match "(?m)^\s*enabled\s*=\s*false\s*$") { "`nenabled = false" } else { "" }
    $block = "# besra:start`n[mcp_servers.besra]`ncommand = `"node`"`nargs = [$escArgs]$disabledLine`n# besra:end"
    if ($si -ge 0 -and $ei -gt $si) {
      $next = $prevNorm.Substring(0, $si) + $block + $prevNorm.Substring($ei + "# besra:end".Length)
    } elseif ($prevNorm.Length -eq 0) {
      $next = $block + "`n"
    } else {
      $sep = if ($prevNorm.EndsWith("`n")) { "`n" } else { "`n`n" }
      $next = $prevNorm + $sep + $block + "`n"
    }
    if ($prevNorm -eq $next) { return "up to date" }
    [System.IO.File]::WriteAllText($Def.Config, $next, $utf8NoBom)
    return "installed"
  }

  $cfgObj = $null
  if ($prevNorm.Trim() -ne "") {
    try { $cfgObj = $prevNorm | ConvertFrom-Json } catch { $cfgObj = $null }
  }
  if ($null -eq $cfgObj) { $cfgObj = [pscustomobject]@{} }
  $keyName = $Def.Key
  if ($null -eq $cfgObj.PSObject.Properties[$keyName] -or $null -eq $cfgObj.$keyName) {
    $cfgObj | Add-Member -MemberType NoteProperty -Name $keyName -Value ([pscustomobject]@{}) -Force
  }
  $bag = $cfgObj.$keyName
  $prevBesra = if ($null -ne $bag.PSObject.Properties["besra"]) { $bag.besra } else { $null }
  if ($Def.Format -eq "opencode") {
    $cmdList = @("node") + $ServerArgs
    $entry = [ordered]@{ type = "local"; command = $cmdList }
    if ($null -ne $prevBesra -and $null -ne $prevBesra.PSObject.Properties["enabled"] -and $prevBesra.enabled -eq $false) {
      $entry["enabled"] = $false
    }
    $entry = [pscustomobject]$entry
  } else {
    $entry = [ordered]@{ command = "node"; args = $ServerArgs }
    if ($null -ne $prevBesra -and $null -ne $prevBesra.PSObject.Properties["disabled"] -and $prevBesra.disabled -eq $true) {
      $entry["disabled"] = $true
    }
    $entry = [pscustomobject]$entry
  }
  if ($null -ne $bag.PSObject.Properties["besra"]) {
    $bag.besra = $entry
  } else {
    $bag | Add-Member -MemberType NoteProperty -Name "besra" -Value $entry
  }
  $next = (($cfgObj | ConvertTo-Json -Depth 12).Replace("`r`n", "`n")) + "`n"
  $changed = ($prevNorm -ne $next)
  if ($changed) {
    [System.IO.File]::WriteAllText($Def.Config, $next, $utf8NoBom)
  }
  if (-not $changed) { return "up to date" }
  return "installed"
}

function Uninstall-AgentMcp($Def) {
  if ($Def.Id -eq "antigravity" -and $Def.Config) {
    $didRemove = $false
    $cfgRoot = Split-Path -Parent $Def.Config
    $pluginDir = Join-Path $cfgRoot "plugins\besra"
    if (Test-Path $pluginDir) {
      Remove-Item $pluginDir -Recurse -Force -ErrorAction SilentlyContinue
      $didRemove = $true
    }
    if (Remove-LegacyAntigravityEntries $cfgRoot) { $didRemove = $true }
    if ($didRemove) { return "removed" }
    return "skipped"
  }
  if ($Def.Id -eq "gemini-cli") {
    $didRemove = $false
    $extDir = "$userHome\.gemini\extensions\besra"
    if (Test-Path $extDir) { Remove-Item $extDir -Recurse -Force -ErrorAction SilentlyContinue; $didRemove = $true }
    if (Remove-LegacyJsonServer $Def.Config "mcpServers") { $didRemove = $true }
    if ($didRemove) { return "removed" }
    return "skipped"
  }
  if ($Def.Id -eq "claude") {
    $didRemove = $false
    $pluginDir = "$userHome\.claude\skills\besra"
    if (Test-Path $pluginDir) { Remove-Item $pluginDir -Recurse -Force -ErrorAction SilentlyContinue; $didRemove = $true }
    if (Remove-LegacyJsonServer $Def.Config "mcpServers") { $didRemove = $true }
    if ($didRemove) { return "removed" }
    return "skipped"
  }
  if ($Def.Id -eq "cursor") {
    $didRemove = $false
    $pluginDir = "$userHome\.cursor\plugins\local\besra"
    if (Test-Path $pluginDir) { Remove-Item $pluginDir -Recurse -Force -ErrorAction SilentlyContinue; $didRemove = $true }
    if (Remove-LegacyJsonServer $Def.Config "mcpServers") { $didRemove = $true }
    if ($didRemove) { return "removed" }
    return "skipped"
  }
  if (-not $Def.Config -or -not (Test-Path $Def.Config)) { return "skipped" }
  try {
    $raw = [System.IO.File]::ReadAllText($Def.Config, [System.Text.Encoding]::UTF8)
    $norm = $raw.Replace("`r`n", "`n")
    if ($Def.Format -eq "yaml") {
      $si = $norm.IndexOf("  # besra:start")
      $ei = $norm.IndexOf("  # besra:end")
      if ($si -ge 0 -and $ei -gt $si) {
        $endPos = $ei + "  # besra:end".Length
        if ($endPos -lt $norm.Length -and $norm[$endPos] -eq "`n") { $endPos++ }
        $next = $norm.Substring(0, $si) + $norm.Substring($endPos)
        [System.IO.File]::WriteAllText($Def.Config, $next, $utf8NoBom)
        return "removed"
      }
      return "skipped"
    }
    if ($Def.Format -eq "toml") {
      $si = $norm.IndexOf("# besra:start")
      $ei = $norm.IndexOf("# besra:end")
      if ($si -ge 0 -and $ei -gt $si) {
        $endPos = $ei + "# besra:end".Length
        if ($endPos -lt $norm.Length -and $norm[$endPos] -eq "`n") { $endPos++ }
        $before = $norm.Substring(0, $si).TrimEnd("`n")
        $after = $norm.Substring($endPos).TrimStart("`n")
        if ($before -and $after) { $next = $before + "`n`n" + $after }
        elseif ($before) { $next = $before + "`n" }
        elseif ($after) { $next = $after }
        else { $next = "" }
        [System.IO.File]::WriteAllText($Def.Config, $next, $utf8NoBom)
        return "removed"
      }
      return "skipped"
    }
    $obj = $norm | ConvertFrom-Json
    $prop = $obj.PSObject.Properties[$Def.Key]
    $didRemove = $false
    if ($null -ne $prop -and $null -ne $prop.Value -and $null -ne $prop.Value.PSObject.Properties["besra"]) {
      $prop.Value.PSObject.Properties.Remove("besra")
      $next = (($obj | ConvertTo-Json -Depth 12).Replace("`r`n", "`n")) + "`n"
      [System.IO.File]::WriteAllText($Def.Config, $next, $utf8NoBom)
      $didRemove = $true
    }
    if ($Def.Id -eq "antigravity") {
      $hooksPath = Join-Path (Split-Path -Parent $Def.Config) "hooks.json"
      if (Test-Path $hooksPath) {
        try {
          $hObj = ([System.IO.File]::ReadAllText($hooksPath, [System.Text.Encoding]::UTF8)) | ConvertFrom-Json
          if ($null -ne $hObj -and $null -ne $hObj.PSObject.Properties["besra-session-start"]) {
            $hObj.PSObject.Properties.Remove("besra-session-start")
            $nextH = (($hObj | ConvertTo-Json -Depth 12).Replace("`r`n", "`n")) + "`n"
            [System.IO.File]::WriteAllText($hooksPath, $nextH, $utf8NoBom)
            $didRemove = $true
          }
        } catch { }
      }
    }
    if ($didRemove) { return "removed" }
  } catch { }
  return "skipped"
}

# Build target metadata table (detection + current wiring).
$targets = @()
foreach ($d in $agentDefs) {
  $targets += [pscustomobject]@{
    Def       = $d
    Id        = $d.Id
    Name      = $d.Name
    Detected  = (Test-AgentDetected $d)
    Installed = (Test-AgentInstalled $d)
  }
}

function Resolve-AgentSelection([string]$Spec) {
  $ids = @($targets | ForEach-Object { $_.Id })
  $trimmed = $Spec.Trim()
  if ($trimmed -eq "" -or $trimmed.ToLower() -eq "auto") {
    $detected = @($targets | Where-Object { $_.Detected } | ForEach-Object { $_.Id })
    if ($detected.Count -eq 0) { $detected = @("antigravity") }
    return $detected
  }
  if ($trimmed.ToLower() -eq "all") { return $ids }
  if ($trimmed.ToLower() -eq "none") { return @() }
  $want = @()
  foreach ($raw in $trimmed.Split(",")) {
    $tok = $raw.Trim().ToLower()
    if (-not $tok) { continue }
    if ($tok -eq "gemini") { $tok = "gemini-cli" }
    $want += $tok
  }
  $unknown = @($want | Where-Object { $ids -notcontains $_ })
  if ($unknown.Count -gt 0) {
    throw "Unknown agent id(s): $($unknown -join ', '). Known: $($ids -join ', ')."
  }
  return @($want | Select-Object -Unique)
}

function Show-AgentMenu {
  try { while ([Console]::KeyAvailable) { [Console]::ReadKey($true) | Out-Null } } catch { }
  $n = $targets.Count
  $anyInstalled = (@($targets | Where-Object { $_.Installed }).Count -gt 0)
  $checked = New-Object "bool[]" $n
  for ($i = 0; $i -lt $n; $i++) {
    $checked[$i] = if ($anyInstalled) { $targets[$i].Installed } else { $targets[$i].Detected }
  }
  $cursor = 0
  Write-Host ((C 36 "Select agents") + (C 90 "  (arrows move, space toggle, a/n all/none, enter OK, esc cancel)"))
  $script:menuPainted = $false
  $render = {
    if ($script:menuPainted) {
      $top = [Console]::CursorTop - $n
      if ($top -ge 0) { [Console]::SetCursorPosition(0, $top) }
      else { Write-Host "" }
    }
    for ($i = 0; $i -lt $n; $i++) {
      $box = if ($checked[$i]) { C 32 $BOXX } else { C 90 $BOXO }
      $mark = if ($i -eq $cursor) { C 33 ">" } else { " " }
      if ($targets[$i].Installed) { $hint = C 32 "(installed)" }
      elseif ($targets[$i].Detected) { $hint = C 90 "(detected)" }
      else { $hint = C 90 "(not detected - selectable)" }
      $row = "  {0} {1} {2,-16} {3}" -f $mark, $box, $targets[$i].Name, $hint
      Write-Host ($row + $EOL)
    }
    $script:menuPainted = $true
  }
  & $render
  while ($true) {
    $key = [Console]::ReadKey($true)
    switch ($key.Key) {
      "UpArrow"   { if ($cursor -gt 0) { $cursor-- }; & $render }
      "DownArrow" { if ($cursor -lt ($n - 1)) { $cursor++ }; & $render }
      "Spacebar"  { $checked[$cursor] = -not $checked[$cursor]; & $render }
      "A"         { for ($i = 0; $i -lt $n; $i++) { $checked[$i] = $true }; & $render }
      "N"         { for ($i = 0; $i -lt $n; $i++) { $checked[$i] = $false }; & $render }
      "Enter"     {
        $sel = @()
        for ($i = 0; $i -lt $n; $i++) { if ($checked[$i]) { $sel += $targets[$i].Id } }
        return $sel
      }
      "Escape"    { throw "Cancelled at the agent menu - nothing was changed." }
    }
  }
}

function Show-KernelMenu([bool]$DefaultUseRust) {
  try { while ([Console]::KeyAvailable) { [Console]::ReadKey($true) | Out-Null } } catch { }
  $cursor = if ($DefaultUseRust) { 1 } else { 0 }
  $opts = @(
    @{ Val = $false; Label = "Pure WASM (default)"; Hint = "(zero native binary downloads)" },
    @{ Val = $true;  Label = "Besra Rust Kernel";   Hint = "(faster 11-lang native engine, GitHub Release asset)" }
  )
  Write-Host ((C 36 "Parser engine") + (C 90 "  (arrows move, enter OK, y/n quick pick, esc cancel)"))
  $script:kernelPainted = $false
  $renderK = {
    if ($script:kernelPainted) {
      $top = [Console]::CursorTop - 2
      if ($top -ge 0) { [Console]::SetCursorPosition(0, $top) }
      else { Write-Host "" }
    }
    for ($i = 0; $i -lt 2; $i++) {
      $mark = if ($i -eq $cursor) { C 33 ">" } else { " " }
      $box = if ($i -eq $cursor) { C 32 $BOXX } else { C 90 $BOXO }
      $row = "  {0} {1} {2,-22} {3}" -f $mark, $box, $opts[$i].Label, (C 90 $opts[$i].Hint)
      Write-Host ($row + $EOL)
    }
    $script:kernelPainted = $true
  }
  & $renderK
  while ($true) {
    $key = [Console]::ReadKey($true)
    switch ($key.Key) {
      "UpArrow"   { $cursor = 0; & $renderK }
      "DownArrow" { $cursor = 1; & $renderK }
      "Spacebar"  { $cursor = 1 - $cursor; & $renderK }
      "N"         { $cursor = 0; & $renderK; return $false }
      "Y"         { $cursor = 1; & $renderK; return $true }
      "Enter"     { return [bool]$opts[$cursor].Val }
      "Escape"    { throw "Cancelled at the parser engine menu - nothing was changed." }
    }
  }
}

# ============================================================================
# Step 1 - Prerequisites (git + node >= 22.18 + npm.cmd + optional rg)
# ============================================================================
Require-Command "git" "Install Git for Windows first."
Require-Command "node" "Install Node.js 22.18 LTS or newer first."
Require-Command "npm.cmd" "npm.cmd is required (bundled with Node.js)."

$nodeVer = (Probe-Cmd "node -p process.versions.node")
if (-not $nodeVer -or [version]$nodeVer -lt [version]"22.18.0") {
  throw "Node.js >= 22.18.0 is required for built-in node:sqlite (found '$nodeVer')."
}
$gitVerRaw = Probe-Cmd "git --version"
$gitVer = if ($gitVerRaw -match "([0-9]+\.[0-9]+(?:\.[0-9]+)?)") { $Matches[1] } else { "ok" }
$hostPlat = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "win32-arm64" } else { "win32-x64" }
$rgNote = if (Get-Command "rg" -ErrorAction SilentlyContinue) { "rg OK" } else { "rg optional" }
Show-Step 1 "git + node >= 22.18" "OK (node $nodeVer, git $gitVer, $hostPlat, $rgNote)"

# ============================================================================
# Step 2 - Clone / update repo + submodules (detached HEAD recovery to master)
# ============================================================================
$step2Label = "repo + submodules"
$installParent = Split-Path -Parent $InstallDir
if ($installParent -and -not (Test-Path $installParent)) {
  New-Item -ItemType Directory -Force -Path $installParent | Out-Null
}
$beforeSha = ""
$afterSha = ""
if (Test-Path (Join-Path $InstallDir ".git")) {
  $beforeSha = Probe-Cmd "git -C `"$InstallDir`" rev-parse --short HEAD"
  if ($Ref -ne "") {
    $rc = Run-StepCmd -Index 2 -Label $step2Label -SubStep "git fetch $Ref" -CommandLine "git -C `"$InstallDir`" fetch -q origin `"$Ref`""
    if ($rc -ne 0) { throw "git fetch $Ref failed (exit $rc)" }
    $rc = Run-StepCmd -Index 2 -Label $step2Label -SubStep "git checkout $Ref" -CommandLine "git -C `"$InstallDir`" checkout -q FETCH_HEAD"
    if ($rc -ne 0) { throw "git checkout $Ref failed (exit $rc)" }
    $rc = Run-StepCmd -Index 2 -Label $step2Label -SubStep "submodules update" -CommandLine "git -C `"$InstallDir`" submodule update --init --recursive"
    if ($rc -ne 0) { throw "git submodule update failed (exit $rc)" }
    $afterSha = Probe-Cmd "git -C `"$InstallDir`" rev-parse --short HEAD"
    $repoStatus = "checked out $Ref ($afterSha)"
  } else {
    Run-Cmd "git -C `"$InstallDir`" symbolic-ref -q HEAD >nul 2>&1" | Out-Null
    if ($LASTEXITCODE -ne 0) {
      $rc = Run-StepCmd -Index 2 -Label $step2Label -SubStep "git checkout master" -CommandLine "git -C `"$InstallDir`" checkout -q master"
      if ($rc -ne 0) { throw "detached HEAD and 'master' checkout failed (exit $rc)" }
    }
    $rc = Run-StepCmd -Index 2 -Label $step2Label -SubStep "git pull --ff-only" -CommandLine "git -C `"$InstallDir`" pull --ff-only"
    if ($rc -ne 0) { throw "git pull failed (exit $rc)" }
    $rc = Run-StepCmd -Index 2 -Label $step2Label -SubStep "submodules update" -CommandLine "git -C `"$InstallDir`" submodule update --init --recursive"
    if ($rc -ne 0) { throw "git submodule update failed (exit $rc)" }
    $afterSha = Probe-Cmd "git -C `"$InstallDir`" rev-parse --short HEAD"
    if ($beforeSha -and $afterSha -and $beforeSha -eq $afterSha) {
      $repoStatus = "already at $afterSha"
    } elseif ($beforeSha -and $afterSha) {
      $repoStatus = "updated ($beforeSha -> $afterSha)"
    } else {
      $repoStatus = "updated + submodules synced"
    }
  }
} else {
  if ($Ref -ne "") {
    $rc = Run-StepCmd -Index 2 -Label $step2Label -SubStep "git clone --recurse-submodules $Ref" -CommandLine "git clone --recurse-submodules --branch `"$Ref`" `"$RepoUrl`" `"$InstallDir`""
  } else {
    $rc = Run-StepCmd -Index 2 -Label $step2Label -SubStep "git clone --recurse-submodules" -CommandLine "git clone --recurse-submodules `"$RepoUrl`" `"$InstallDir`""
  }
  if ($rc -ne 0) { throw "git clone --recurse-submodules failed (exit $rc)" }
  $afterSha = Probe-Cmd "git -C `"$InstallDir`" rev-parse --short HEAD"
  $repoStatus = if ($afterSha) { "cloned ($afterSha)" } else { "cloned (--recurse-submodules)" }
}
Show-Step 2 $step2Label $repoStatus 36

# ============================================================================
# Step 3 - Build & link via npm.cmd (skip when already at latest SHA)
# ============================================================================
$step3Sw = [System.Diagnostics.Stopwatch]::StartNew()
$step3Label = "npm.cmd ci + build + link"
$besraEntry = Join-Path $InstallDir "dist\bin\besra.js"
$needsBuild = $ForceRebuild.IsPresent -or (-not (
  ($repoStatus -like "already at *") -and
  (Test-Path (Join-Path $InstallDir "node_modules")) -and
  (Test-Path $besraEntry) -and
  [bool](Get-Command "besra.cmd" -ErrorAction SilentlyContinue)
))
if ($needsBuild) {
  $rc = Run-StepCmd -Index 3 -Label $step3Label -SubStep "npm.cmd ci" -CommandLine "npm.cmd ci" -WorkDir $InstallDir
  if ($rc -ne 0) { throw "npm.cmd ci failed (exit $rc)" }
  $rc = Run-StepCmd -Index 3 -Label $step3Label -SubStep "npm.cmd run build" -CommandLine "npm.cmd run build" -WorkDir $InstallDir
  if ($rc -ne 0) { throw "npm.cmd run build failed (exit $rc)" }
  $rc = Run-StepCmd -Index 3 -Label $step3Label -SubStep "npm.cmd link" -CommandLine "npm.cmd link" -WorkDir $InstallDir
  if ($rc -ne 0) { throw "npm.cmd link failed (exit $rc)" }
  $buildNote = "besra linked (zero native build)"
} else {
  $buildNote = "up to date (build skipped)"
}
$step3Sw.Stop()
$step3Time = "{0:N1}s" -f $step3Sw.Elapsed.TotalSeconds
Show-Step 3 $step3Label "$buildNote ($step3Time)"

# ============================================================================
# Step 4 - Optional Besra Rust Kernel (prompt interactively + verify latest release sha256)
# ============================================================================
$savedFastKernel = $false
try {
  $globalCfgPathPre = Join-Path $DataDir "config.json"
  if (Test-Path $globalCfgPathPre) {
    $prevCfg = Get-Content $globalCfgPathPre -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($null -ne $prevCfg -and $null -ne $prevCfg.PSObject.Properties["fastKernel"]) {
      $savedFastKernel = [bool]$prevCfg.fastKernel
    }
  }
} catch { }

$kDestDir = Join-Path $DataDir "kernel\$hostPlat"
$kDest = Join-Path $kDestDir "besra-kernel.node"
if (-not $savedFastKernel -and (Test-Path $kDest)) { $savedFastKernel = $true }

$useFastKernel = $false
if ($NoNativeBinary) {
  $useFastKernel = $false
} elseif ($PSBoundParameters.ContainsKey("FastKernel")) {
  $useFastKernel = [bool]$FastKernel
} elseif (-not [Console]::IsInputRedirected -and $Agents.Trim() -eq "" -and -not $SkipMcp) {
  try {
    $useFastKernel = Show-KernelMenu $savedFastKernel
  } catch {
    $emsg = "$($_.Exception.Message)"
    if ($emsg -like "Cancelled at the parser engine menu*") { throw }
    $useFastKernel = $savedFastKernel
  }
} else {
  $useFastKernel = $false
}

$kernelStatus = if ($NoNativeBinary) { "pure WASM (-NoNativeBinary)" } else { "pure WASM (default)" }
$expectedSha = ""
$resolvedKernel = ""
if ($useFastKernel) {
  $kLocalBuild = Join-Path $InstallDir "native\besra-kernel\prebuilds\$hostPlat\besra-kernel.node"
  $assetName = "besra-kernel-$hostPlat.node"
  $baseUrl = "https://github.com/rktchip/besra/releases/latest/download"
  $destSha = ""
  if (Test-Path $kDest) {
    try { $destSha = (Get-FileHash -Algorithm SHA256 $kDest).Hash.ToLowerInvariant() } catch { }
  }
  $savedProg = $ProgressPreference
  try {
    $ProgressPreference = "SilentlyContinue"
    $shaResp = Invoke-WebRequest -UseBasicParsing -TimeoutSec 15 "$baseUrl/$assetName.sha256"
    $shaRaw = if ($shaResp.Content -is [byte[]]) { [System.Text.Encoding]::UTF8.GetString($shaResp.Content) } else { [string]$shaResp.Content }
    $expectedSha = ($shaRaw.Trim() -split "\s+")[0].ToLowerInvariant()
  } catch {
    $expectedSha = ""
  } finally {
    $ProgressPreference = $savedProg
  }

  if ($expectedSha -match "^[0-9a-f]{64}$" -and $destSha -eq $expectedSha -and (Test-Path $kDest)) {
    $resolvedKernel = $kDest
    $kernelStatus = "Besra Rust kernel (latest release cached)"
  } elseif ($expectedSha -match "^[0-9a-f]{64}$") {
    $kTmp = Join-Path $env:TEMP ("besra-kernel-" + [guid]::NewGuid().ToString("N").Substring(0, 8) + ".node")
    try {
      Download-WithProgress -Url "$baseUrl/$assetName" -OutFile $kTmp -Label "kernel" -TimeoutSec 120
      $gotSha = (Get-FileHash -Algorithm SHA256 $kTmp).Hash.ToLowerInvariant()
      if ($gotSha -ne $expectedSha) { throw "SHA-256 mismatch for $assetName" }
      New-Item -ItemType Directory -Force -Path $kDestDir | Out-Null
      Move-Item -Force $kTmp $kDest
      $resolvedKernel = $kDest
      $kernelStatus = "Besra Rust kernel (downloaded latest, sha256 ok)"
    } catch {
      if (Test-Path $kLocalBuild) {
        $resolvedKernel = $kLocalBuild
        $kernelStatus = "Besra Rust kernel (local prebuild)"
      } elseif (Test-Path $kDest) {
        $resolvedKernel = $kDest
        $kernelStatus = "Besra Rust kernel (cached fallback)"
      } else {
        $kernelStatus = "requested (download failed; WASM fallback)"
      }
    } finally {
      if (Test-Path $kTmp) { Remove-Item -Force $kTmp -ErrorAction SilentlyContinue }
    }
  } elseif (Test-Path $kLocalBuild) {
    $resolvedKernel = $kLocalBuild
    $kernelStatus = "Besra Rust kernel (local prebuild)"
  } elseif (Test-Path $kDest) {
    $resolvedKernel = $kDest
    $kernelStatus = "Besra Rust kernel (cached in data dir)"
  } else {
    $kernelStatus = "requested (no release sha256; WASM fallback)"
  }

  if ($resolvedKernel -and (Test-Path $resolvedKernel)) {
    $kSizeMb = "{0:N1} MB" -f ((Get-Item $resolvedKernel).Length / 1MB)
    $kMeta = ""
    try {
      $kJson = Probe-Cmd "node -e `"try{const k=require(process.argv[1]);const i=k.contractInfo();console.log(JSON.stringify({v:i.kernelVersion,a:i.abiVersion,l:(i.languages||[]).length}))}catch{}`" `"$resolvedKernel`""
      if ($kJson) {
        $ki = $kJson | ConvertFrom-Json
        $kMeta = "v$($ki.v), ABI $($ki.a), $($ki.l) langs, $hostPlat, $kSizeMb"
      }
    } catch { }
    if (-not $kMeta) { $kMeta = "$hostPlat, $kSizeMb" }
    $shaShort = if ($expectedSha -and $expectedSha.Length -ge 8) { ", sha256:$($expectedSha.Substring(0,8))" } else { "" }
    $kernelStatus = "Rust kernel $kMeta$shaShort"
  }
}
Show-Step 4 "optional fast kernel" $kernelStatus 36

# ============================================================================
# Step 5 - Agent selection (interactive checkbox menu or -Agents/-Client)
# ============================================================================
$selected = @()
$menuMode = ""
$skipWiring = $SkipMcp.IsPresent -or ($Mode -eq "cli")
if ($skipWiring) {
  $menuMode = if ($Mode -eq "cli") { "cli-only mode" } else { "-SkipMcp" }
  Show-Step 5 "agent selection ($menuMode)" "skipped (existing configs untouched)" 90
} elseif ($Agents.Trim() -ne "") {
  $selected = Resolve-AgentSelection $Agents
  $menuMode = "-Agents spec"
  $selLabel = if ($selected.Count -gt 0) { ($selected -join ", ") } else { "none" }
  Show-Step 5 "agent selection ($menuMode)" $selLabel 36
} else {
  try {
    $selected = Show-AgentMenu
    $menuMode = "menu"
  } catch {
    $emsg = "$($_.Exception.Message)"
    if ($emsg -like "Cancelled at the agent menu*") { throw }
    $selected = Resolve-AgentSelection ""
    if ($emsg.Length -gt 60) { $emsg = $emsg.Substring(0, 60) }
    $menuMode = "auto-detected"
  }
  $selLabel = if ($selected.Count -gt 0) { ($selected -join ", ") } else { "none" }
  Show-Step 5 "agent selection ($menuMode)" $selLabel 36
}

# ============================================================================
# Step 6 - MCP wiring & deselected-agent cleanup (zero daemons, clean stderr)
# ============================================================================
$agentStatus = @{}
foreach ($t in $targets) {
  $agentStatus[$t.Id] = if ($t.Installed) { "kept" } else { "skipped" }
}
if ($skipWiring) {
  Show-Step 6 "MCP client wiring" "skipped ($menuMode)" 90
} else {
  $serverArgs = @("--no-warnings=ExperimentalWarning", $besraEntry, "serve")
  if ($ReadOnly) { $serverArgs += "--readonly" }
  if ($NoNativeBinary) {
    $serverArgs += "--no-native-binary"
  } elseif ($useFastKernel) {
    $serverArgs += "--fast-kernel"
  }
  if ($LocalLlm) { $serverArgs += "--local-llm" }

  $nInstalled = 0
  $nCurrent = 0
  $nRemoved = 0
  foreach ($t in $targets) {
    if ($selected -contains $t.Id) {
      $st = Install-AgentMcp $t.Def $serverArgs
      $agentStatus[$t.Id] = $st
      if ($st -eq "installed") { $nInstalled++ } else { $nCurrent++ }
    } else {
      $st = Uninstall-AgentMcp $t.Def
      $agentStatus[$t.Id] = $st
      if ($st -eq "removed") { $nRemoved++ }
    }
  }
  $modeParts = @()
  if ($ReadOnly) { $modeParts += "readonly" } else { $modeParts += "full" }
  if ($LocalLlm) { $modeParts += "local-llm" }
  if ($NoNativeBinary) { $modeParts += "no-native-binary" } elseif ($useFastKernel) { $modeParts += "fast-kernel" }
  if ($selected.Count -gt 0) {
    try {
      New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
      $globalCfgPath = Join-Path $DataDir "config.json"
      $gCfg = [pscustomobject]@{}
      if (Test-Path $globalCfgPath) {
        try {
          $parsedG = Get-Content $globalCfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
          if ($null -ne $parsedG) { $gCfg = $parsedG }
        } catch { $gCfg = [pscustomobject]@{} }
      }
      if ($null -ne $gCfg.PSObject.Properties["clients"]) {
        $gCfg.clients = @($selected)
      } else {
        $gCfg | Add-Member -MemberType NoteProperty -Name "clients" -Value @($selected)
      }
      if ($null -ne $gCfg.PSObject.Properties["fastKernel"]) {
        $gCfg.fastKernel = [bool]$useFastKernel
      } else {
        $gCfg | Add-Member -MemberType NoteProperty -Name "fastKernel" -Value ([bool]$useFastKernel)
      }
      [System.IO.File]::WriteAllText($globalCfgPath, (($gCfg | ConvertTo-Json -Depth 6).Replace("`r`n", "`n")) + "`n", $utf8NoBom)
    } catch { }
  }
  Show-Step 6 "MCP client wiring" "$nInstalled wired, $nCurrent current, $nRemoved removed [$($modeParts -join ', ')]" 32

  if ($selected.Count -eq 0) {
    Write-Host ("  " + (C 90 "use 'besra.cmd uninstall' (add --purge-data or --force-delete) for full removal"))
  }
}

# ============================================================================
# Step 7 - Verify via besra doctor + optional -RepoPath init
# ============================================================================
$docCmd = "node --no-warnings=ExperimentalWarning `"$besraEntry`" doctor --cwd `"$InstallDir`""
if ($useFastKernel) { $docCmd += " --fast-kernel" }
$rc = Run-StepCmd -Index 7 -Label "besra doctor + repo init" -SubStep "besra doctor" -CommandLine $docCmd
if ($rc -ne 0) { throw "besra doctor failed (exit $rc)" }
$step7Note = "doctor OK (SQLite WAL+FTS5 + WASM)"
if ($RepoPath.Trim() -ne "") {
  $initCmd = "node --no-warnings=ExperimentalWarning `"$besraEntry`" init --cwd `"$RepoPath`" --profile $Profile --mode $Mode"
  if ($Hooks) { $initCmd += " --hooks" }
  if ($ReadOnly) { $initCmd += " --readonly" }
  if ($NoNativeBinary) { $initCmd += " --no-native-binary" } elseif ($useFastKernel) { $initCmd += " --fast-kernel" }
  if ($LocalLlm) { $initCmd += " --local-llm" }
  if ($selected.Count -gt 0) { $initCmd += " --client " + ($selected -join ",") }
  $rc = Run-StepCmd -Index 7 -Label "besra doctor + repo init" -SubStep "besra init $RepoPath" -CommandLine $initCmd
  if ($rc -ne 0) { throw "besra init failed for '$RepoPath' (exit $rc)" }
  $step7Note = "doctor OK; initialized $RepoPath"
}
Show-Step 7 "besra doctor + repo init" $step7Note 32

# ============================================================================
# 76-col boxed SUMMARY + dynamic NEXT guide
# ============================================================================
$besraVer = ""
try {
  $pkg = Get-Content (Join-Path $InstallDir "package.json") -Raw -Encoding UTF8 | ConvertFrom-Json
  $besraVer = [string]$pkg.version
} catch { }
if (-not $besraVer) { $besraVer = "unknown" }

$modeLabel = if ($Mode -eq "cli") { "cli-only (0 MCP schema tokens)" }
             elseif ($ReadOnly -and $LocalLlm) { "readonly + local-llm (4 compact tools)" }
             elseif ($ReadOnly) { "readonly (4 tools)" }
             elseif ($LocalLlm) { "local-llm (5 compact tools)" }
             else { "full (5 tools)" }

$sumLines = @()
$sumLines += ("  {0,-12} {1} ({2})" -f (C 36 "node"), $nodeVer, $hostPlat)
$shaLabel = if ($afterSha) { " ($afterSha)" } else { "" }
$sumLines += ("  {0,-12} {1}{2}" -f (C 36 "besra"), $besraVer, $shaLabel)
$sumLines += ("  {0,-12} {1}" -f (C 36 "app dir"), (C 90 $InstallDir))
$sumLines += ("  {0,-12} {1}" -f (C 36 "data dir"), (C 90 $DataDir))
$sumLines += ("  {0,-12} {1}" -f (C 36 "mode"), (C 32 $modeLabel))
$sumLines += ("  {0,-12} {1}" -f (C 36 "parser"), (C $(if ($resolvedKernel) { 32 } else { 36 }) $kernelStatus))
$sumLines += ""
foreach ($t in $targets) {
  $st = $agentStatus[$t.Id]
  $col = 90
  if ($st -eq "installed" -or $st -eq "up to date" -or $st -eq "kept") { $col = 32 }
  elseif ($st -eq "removed") { $col = 33 }
  $det = if ($t.Detected) { C 90 "detected" } else { "" }
  $sumLines += ("  {0,-12} {1,-11} {2}" -f (C 36 $t.Id), (C $col $st), $det)
}

Write-Host ""
$bw = 76; $inw = $bw - 2
$titleBar = " SUMMARY "
$sideL = [int][math]::Floor(($inw - $titleBar.Length) / 2)
$sideR = $inw - $titleBar.Length - $sideL
Write-Host ((C 35 $TL) + (C 35 ([string]$HZ * $sideL)) + (C 36 $titleBar) + (C 35 ([string]$HZ * $sideR)) + (C 35 $TR))
foreach ($l in $sumLines) {
  Write-Host ((C 35 $VT2) + (PadBox $l $inw) + (C 35 $VT2))
}
Write-Host ((C 35 $BL) + (C 35 ([string]$HZ * $inw)) + (C 35 $BR))
Write-Host ""

Rule "NEXT"
$ep = ""
try { $ep = [string](Get-ExecutionPolicy) } catch { }
$epRestricted = ($ep -eq "Restricted" -or $ep -eq "AllSigned")
$cliName = if ($epRestricted) { "besra.cmd" } else { "besra" }
$nextItems = @()
if ($Mode -eq "cli") {
  $nextItems += ("run " + (C 33 "$cliName init --mode cli") + (C 90 " inside each repo (0 MCP schema tokens)"))
} elseif ($selected.Count -gt 0) {
  $nextItems += ("restart configured agent(s): " + (C 36 ($selected -join ", ")))
  $nextItems += ("in each project repo: " + (C 33 "$cliName init") + (C 90 " (add --profile strict or --hooks for guardrails)"))
} elseif ($SkipMcp) {
  $nextItems += ("run " + (C 33 "$cliName init") + (C 90 " inside any repo to scaffold rules & MCP config"))
}
$nextItems += "re-run this installer anytime to update, add, or uncheck agents"
$ni = 1
foreach ($item in $nextItems) {
  Write-Host ("  {0}. {1}" -f $ni, $item)
  $ni++
}
if ($epRestricted) {
  Write-Host ""
  Write-Host ("  " + (C 33 "PowerShell tip:") + (C 90 " ExecutionPolicy is $ep, so use ") + (C 33 "besra.cmd") + (C 90 " (or allow scripts once:"))
  Write-Host ("  " + (C 33 "Set-ExecutionPolicy -Scope CurrentUser RemoteSigned") + (C 90 ")"))
}
Write-Host ""
Write-Host ("  " + (C 36 "repo-scoped clients:") + (C 90 " copilot, roo, aider, zed, amazonq, junie, local"))
Write-Host ("  " + (C 90 "  use: $cliName init --client <name> inside the target repository"))
Write-Host ("  " + (C 36 "solo-dev commands:") + (C 90 "   $cliName doctor | $cliName schema diff | $cliName bench | $cliName uninstall"))
Write-Host ""
Write-Host ((C 32 $CHECK) + (C 32 " Done - zero background watchers; storeSource permanently OFF."))
Write-Host ""
