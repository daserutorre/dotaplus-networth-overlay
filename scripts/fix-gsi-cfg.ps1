# Rewrites the GSI cfg with LF line endings and no BOM.
#
# Dota 2's KeyValues parser silently ignores cfg files that use CRLF line
# endings - the game then simply never posts to that endpoint, with no error
# anywhere. Every cfg that works on this machine is LF-only.

[CmdletBinding()]
param(
    [string]$DotaPath
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot

function Find-DotaFolder {
    $steamRoots = @(
        'C:\Program Files (x86)\Steam',
        'C:\Program Files\Steam'
    ) | Where-Object { Test-Path $_ }

    $libraries = New-Object System.Collections.Generic.List[string]

    foreach ($steam in $steamRoots) {
        $libraries.Add($steam)
        $vdf = Join-Path $steam 'steamapps\libraryfolders.vdf'
        if (-not (Test-Path $vdf)) { continue }
        foreach ($line in Get-Content $vdf) {
            if ($line -match '"path"\s+"([^"]+)"') {
                $p = $Matches[1] -replace '\\\\', '\'
                if ((Test-Path $p) -and -not $libraries.Contains($p)) { $libraries.Add($p) }
            }
        }
    }

    foreach ($library in $libraries) {
        $try = Join-Path $library 'steamapps\common\dota 2 beta'
        if (Test-Path $try) { return $try }
    }
    return $null
}

if (-not $DotaPath) {
    $DotaPath = Find-DotaFolder
}

if (-not $DotaPath -or -not (Test-Path $DotaPath)) {
    Write-Error "Could not find Dota 2. Pass -DotaPath explicitly."
}

# LF only. Built as an array so PowerShell cannot insert CRLF.
$lines = @(
    '"DotaPlus Net Worth Overlay"',
    '{',
    '    "uri"       "http://127.0.0.1:31234/"',
    '    "timeout"   "5.0"',
    '    "buffer"    "0.1"',
    '    "throttle"  "0.5"',
    '    "heartbeat" "30.0"',
    '    "data"',
    '    {',
    '        "provider"  "1"',
    '        "map"       "1"',
    '        "player"    "1"',
    '        "hero"      "1"',
    '        "items"     "1"',
    '    }',
    '}'
)

$content = ($lines -join "`n") + "`n"

$cfgDir = Join-Path $DotaPath 'game\dota\cfg\gamestate_integration'
if (-not (Test-Path $cfgDir)) {
    New-Item -ItemType Directory -Path $cfgDir -Force | Out-Null
}

$dest = Join-Path $cfgDir 'gamestate_integration_dotaplus_nw.cfg'

# UTF8 without BOM, written as bytes so nothing rewrites the line endings.
$bytes = [System.Text.Encoding]::UTF8.GetBytes($content)
[System.IO.File]::WriteAllBytes($dest, $bytes)

# Verify what actually landed on disk.
$check = [System.IO.File]::ReadAllBytes($dest)
$crCount = ($check | Where-Object { $_ -eq 13 }).Count
$lfCount = ($check | Where-Object { $_ -eq 10 }).Count

Write-Host ''
Write-Host "Written: $dest" -ForegroundColor Green
Write-Host "  bytes : $($check.Length)"
Write-Host "  CR    : $crCount  (must be 0)"
Write-Host "  LF    : $lfCount"
Write-Host "  BOM   : $(if ($check[0] -eq 239) { 'YES - PROBLEM' } else { 'none' })"

if ($crCount -gt 0) {
    Write-Warning 'CR characters still present - Dota will ignore this file.'
} else {
    Write-Host '  -> LF-only, no BOM. This is what Dota expects.' -ForegroundColor Green
}

Write-Host ''
Write-Host 'RESTART DOTA 2 - the cfg is only read at launch.' -ForegroundColor Yellow
