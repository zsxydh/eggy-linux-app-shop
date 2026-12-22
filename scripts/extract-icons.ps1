# Slice the icon pack in ./icons into small PNGs for the UI.
# Usage: powershell -ExecutionPolicy Bypass -File scripts\extract-icons.ps1
# Maps icon-sheet indexes to semantic names, writes 64px files to src/renderer/ui-icons

param(
  [string]$Source = "icons",
  [string]$Out = "src\renderer\ui-icons",
  [int]$Size = 64
)

Add-Type -AssemblyName System.Drawing

$root = Split-Path -Parent $PSScriptRoot
$srcDir = if ([System.IO.Path]::IsPathRooted($Source)) { $Source } else { Join-Path $root $Source }
$outDir = if ([System.IO.Path]::IsPathRooted($Out)) { $Out } else { Join-Path $root $Out }

if (-not (Test-Path -LiteralPath $srcDir)) {
  Write-Error "icon dir not found: $srcDir"
  exit 1
}
if (-not (Test-Path -LiteralPath $outDir)) { New-Item -ItemType Directory -Force -Path $outDir | Out-Null }

$files = @(Get-ChildItem -LiteralPath $srcDir -Filter *.png -File | Sort-Object Name)
Write-Output "source icons: $($files.Count)"

# index -> output name (verified against sheet-numbered.png)
$lookup = @{
  0  = 'menu'
  2  = 'all'
  3  = 'dev'
  5  = 'maximize'
  6  = 'design'
  16 = 'gear'
  19 = 'search'
  26 = 'retry'
  30 = 'essential'
  31 = 'game'
  34 = 'minimize'
  36 = 'trash'
  47 = 'office'
  52 = 'network'
  55 = 'system'
  58 = 'media'
  61 = 'close'
  63 = 'flathub'
  64 = 'copy'
  71 = 'star'
}

$done = 0
foreach ($key in ($lookup.Keys | Sort-Object)) {
  $i = [int]$key
  if ($i -lt 0 -or $i -ge $files.Count) { continue }
  $f = $files[$i]
  $img = [System.Drawing.Image]::FromFile($f.FullName)
  $bmp = New-Object System.Drawing.Bitmap($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)
  $g.DrawImage($img, 0, 0, $Size, $Size)
  $g.Dispose()
  $target = Join-Path $outDir ($lookup[$key] + '.png')
  $bmp.Save($target, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  $img.Dispose()
  $done++
}

Write-Output ("wrote $done icons to $outDir  ($Size x $Size)")
