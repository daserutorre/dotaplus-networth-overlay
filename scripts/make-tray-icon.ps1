# Draws the app's coin icon.
#
#   powershell -NoProfile -File scripts/make-tray-icon.ps1                      # assets/tray.png, 64 px
#   powershell -NoProfile -File scripts/make-tray-icon.ps1 -Size 256 -Name icon.png   # installer / exe icon

param(
    [int]$Size = 64,
    [string]$Name = 'tray.png'
)

Add-Type -AssemblyName System.Drawing

# Everything below is laid out on a 64 px grid and scaled to $Size.
$k = $Size / 64.0

$bmp = New-Object System.Drawing.Bitmap($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
$g.Clear([System.Drawing.Color]::Transparent)

# gold coin: outer ring + inner fill
$outer = New-Object System.Drawing.RectangleF((4 * $k), (4 * $k), (56 * $k), (56 * $k))
$fill = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 58, 46, 24))
$g.FillEllipse($fill, $outer)

$ring = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 227, 197, 130), (4 * $k))
$g.DrawEllipse($ring, $outer)

# inner "N" glyph
$font = New-Object System.Drawing.Font('Segoe UI', (26 * $k), [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$brush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 247, 227, 174))
$fmt = New-Object System.Drawing.StringFormat
$fmt.Alignment = [System.Drawing.StringAlignment]::Center
$fmt.LineAlignment = [System.Drawing.StringAlignment]::Center
$g.DrawString('N', $font, $brush, (New-Object System.Drawing.RectangleF(0, (2 * $k), $Size, $Size)), $fmt)

$outDir = Join-Path (Split-Path -Parent $PSScriptRoot) 'assets'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$out = Join-Path $outDir $Name
$bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)

$g.Dispose(); $bmp.Dispose(); $fill.Dispose(); $ring.Dispose(); $brush.Dispose(); $font.Dispose()
"WROTE $out"
