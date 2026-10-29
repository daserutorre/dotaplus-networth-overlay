Add-Type -AssemblyName System.Drawing

$size = 64
$bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.Clear([System.Drawing.Color]::Transparent)

# gold coin: outer ring + inner fill
$outer = New-Object System.Drawing.Rectangle(4, 4, 56, 56)
$fill = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 58, 46, 24))
$g.FillEllipse($fill, $outer)

$ring = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 227, 197, 130), 4)
$g.DrawEllipse($ring, $outer)

# inner "N" glyph
$font = New-Object System.Drawing.Font('Segoe UI', 26, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$brush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 247, 227, 174))
$fmt = New-Object System.Drawing.StringFormat
$fmt.Alignment = [System.Drawing.StringAlignment]::Center
$fmt.LineAlignment = [System.Drawing.StringAlignment]::Center
$g.DrawString('N', $font, $brush, (New-Object System.Drawing.RectangleF(0, 2, $size, $size)), $fmt)

$outDir = Join-Path (Split-Path -Parent $PSScriptRoot) 'assets'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$out = Join-Path $outDir 'tray.png'
$bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)

$g.Dispose(); $bmp.Dispose(); $fill.Dispose(); $ring.Dispose(); $brush.Dispose(); $font.Dispose()
"WROTE $out"
