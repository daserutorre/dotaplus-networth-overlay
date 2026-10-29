# Installs the GSI config file into the Dota 2 game folder.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-gsi.ps1
#
# Finds Dota 2 across all Steam libraries, then copies the cfg file into
#   <dota 2 beta>\game\dota\cfg\gamestate_integration\

[CmdletBinding()]
param(
    [string]$DotaPath,
    [int]$Port = 0
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$cfgSource = Join-Path $root 'gsi\gamestate_integration_dotaplus_nw.cfg'

if (-not (Test-Path $cfgSource)) {
    Write-Error "Missing cfg file: $cfgSource"
}

# ---------------------------------------------------------------- locate Dota

function Find-SteamLibraries {
    $candidates = @(
        'C:\Program Files (x86)\Steam',
        'C:\Program Files\Steam',
        "$env:ProgramFiles\Steam",
        "${env:ProgramFiles(x86)}\Steam"
    ) | Where-Object { $_ -and (Test-Path $_) }

    $libraries = New-Object System.Collections.Generic.List[string]

    foreach ($steam in $candidates) {
        $libraries.Add($steam)

        $vdf = Join-Path $steam 'steamapps\libraryfolders.vdf'
        if (-not (Test-Path $vdf)) { continue }

        foreach ($line in Get-Content $vdf) {
            if ($line -match '"path"\s+"([^"]+)"') {
                $p = $Matches[1] -replace '\\\\', '\'
                if ((Test-Path $p) -and -not $libraries.Contains($p)) {
                    $libraries.Add($p)
                }
            }
        }
    }

    return $libraries
}

if (-not $DotaPath) {
    foreach ($library in Find-SteamLibraries) {
        $try = Join-Path $library 'steamapps\common\dota 2 beta'
        if (Test-Path $try) {
            $DotaPath = $try
            break
        }
    }
}

if (-not $DotaPath -or -not (Test-Path $DotaPath)) {
    Write-Error @"
Could not find the Dota 2 install folder.

Re-run with the path explicitly, e.g.:
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install-gsi.ps1 -DotaPath "D:\Steam\steamapps\common\dota 2 beta"
"@
}

# ------------------------------------------------------------------- install

$cfgDir = Join-Path $DotaPath 'game\dota\cfg\gamestate_integration'

if (-not (Test-Path $cfgDir)) {
    New-Item -ItemType Directory -Path $cfgDir -Force | Out-Null
    Write-Host "Created $cfgDir"
}

Copy-Item -Path $cfgSource -Destination $cfgDir -Force

# ------------------------------------------------------------------ normalise
#
# Dota 2's KeyValues parser silently ignores cfg files with CRLF line endings
# or a UTF-8 BOM: the game just never posts to that endpoint and nothing
# reports an error. Force LF-only, BOM-free content so the install is always
# valid no matter how the file was checked out or edited.

$dest = Join-Path $cfgDir 'gamestate_integration_dotaplus_nw.cfg'
$text = [System.IO.File]::ReadAllText($dest)

# strip BOM, normalise every line ending to LF
$text = $text.TrimStart([char]0xFEFF)
$text = $text -replace "`r`n", "`n" -replace "`r", "`n"

# optional custom port, for users already running another GSI tool
if ($Port -gt 0) {
    $text = $text -replace 'http://127\.0\.0\.1:\d+/', "http://127.0.0.1:$Port/"
}

if (-not $text.EndsWith("`n")) { $text += "`n" }

[System.IO.File]::WriteAllBytes($dest, [System.Text.Encoding]::UTF8.GetBytes($text))

$bytes = [System.IO.File]::ReadAllBytes($dest)
$cr = ($bytes | Where-Object { $_ -eq 13 }).Count

if ($cr -gt 0) {
    Write-Warning "CR characters still present in $dest - Dota will ignore it."
} else {
    Write-Host "Normalised to LF-only, no BOM ($($bytes.Length) bytes)" -ForegroundColor Green
}

Write-Host ""
Write-Host "Installed to:" -ForegroundColor Green
Write-Host "  $dest"
Write-Host ""
Write-Host "Next steps:" -ForegroundColor Cyan
Write-Host "  1. Start Dota 2 with -console (optional, for diagnostics)"
Write-Host "  2. Launch the overlay:  npm start"
Write-Host "  3. Enter a match - the net worth appears in the top-left corner"
Write-Host ""
Write-Host "Note: the game must be in Borderless Windowed mode for the overlay"
Write-Host "to draw on top of it." -ForegroundColor Yellow
