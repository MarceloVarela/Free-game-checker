# Draws the extension's icons (icons\16.png, 32, 48, 128): a white gift box on
# a blue rounded tile. Uses System.Drawing, so no downloads.
# Run from anywhere:  powershell -ExecutionPolicy Bypass -File tools\make-icons.ps1
Add-Type -AssemblyName System.Drawing

$root = Split-Path -Parent $PSScriptRoot
$out = Join-Path $root 'icons'
New-Item -ItemType Directory -Force $out | Out-Null

function New-RoundedRect([single]$x, [single]$y, [single]$w, [single]$h, [single]$r) {
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = 2 * $r
    $path.AddArc($x, $y, $d, $d, 180, 90)
    $path.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
    $path.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
    $path.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    return $path
}

foreach ($size in 16, 32, 48, 128) {
    $s = [single]$size
    $bmp = New-Object System.Drawing.Bitmap $size, $size
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)

    $blue = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 0, 120, 242))
    $white = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::White)

    $tile = New-RoundedRect 0 0 ($s - 0.5) ($s - 0.5) ([Math]::Max(2.5, $s * 0.22))
    $g.FillPath($blue, $tile)

    # Bow: two loops above the lid.
    $g.FillEllipse($white, $s * 0.27, $s * 0.17, $s * 0.24, $s * 0.20)
    $g.FillEllipse($white, $s * 0.49, $s * 0.17, $s * 0.24, $s * 0.20)
    # Lid and box.
    $g.FillRectangle($white, $s * 0.16, $s * 0.34, $s * 0.68, $s * 0.16)
    $g.FillRectangle($white, $s * 0.22, $s * 0.53, $s * 0.56, $s * 0.30)
    # Ribbon: a blue gap down the middle, and a thin one between lid and box.
    $g.FillRectangle($blue, $s * 0.455, $s * 0.30, $s * 0.09, $s * 0.55)
    if ($size -ge 32) {
        $g.FillEllipse($blue, $s * 0.33, $s * 0.22, $s * 0.10, $s * 0.09)
        $g.FillEllipse($blue, $s * 0.57, $s * 0.22, $s * 0.10, $s * 0.09)
    }

    $file = Join-Path $out "$size.png"
    $bmp.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose()
    $bmp.Dispose()
    Write-Output "wrote $file"
}
