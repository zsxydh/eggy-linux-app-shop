# 把项目根目录的图标加工成圆角 512x512，输出 build/icon.png 供 electron-builder 打包使用
# 用法：powershell -ExecutionPolicy Bypass -File scripts/make-icon.ps1
#       powershell ... -File scripts/make-icon.ps1 -Source my-logo.png -RadiusRatio 0.25

param(
  [string]$Source = "",
  [string]$Out = "build\icon.png",
  [int]$Size = 512,
  [double]$RadiusRatio = 0.22
)

Add-Type -AssemblyName System.Drawing

$root = Split-Path -Parent $PSScriptRoot
if (-not $Source) {
  $candidate = Get-ChildItem -Path @($root, (Split-Path -Parent $root)) -Filter *.png -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -notmatch '^preview' -and $_.Name -notmatch '^icon\.png$' } |
    Select-Object -First 1
  if (-not $candidate) {
    $candidate = Get-ChildItem -Path @($root, (Split-Path -Parent $root)) -Filter *.png -File -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -notmatch '^preview' } |
      Select-Object -First 1
  }
  if (-not $candidate) {
    Write-Error "没找到 png 图标，把图标放到项目根目录（或 appdock 目录）再跑。"
    exit 1
  }
  $Source = $candidate.FullName
} elseif (-not [System.IO.Path]::IsPathRooted($Source)) {
  $Source = Join-Path $root $Source
}

if (-not (Test-Path $Source)) {
  Write-Error "找不到源图标：$Source"
  exit 1
}

$outPath = if ([System.IO.Path]::IsPathRooted($Out)) { $Out } else { Join-Path $root $Out }
$outDir = Split-Path -Parent $outPath
if (-not (Test-Path $outDir)) { New-Item -ItemType Directory -Force -Path $outDir | Out-Null }

$src = [System.Drawing.Image]::FromFile($Source)
$canvas = New-Object System.Drawing.Bitmap($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($canvas)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
$g.Clear([System.Drawing.Color]::Transparent)

$radius = [int]($Size * $RadiusRatio)
$d = $radius * 2
$path = New-Object System.Drawing.Drawing2D.GraphicsPath
$path.AddArc(0, 0, $d, $d, 180, 90)
$path.AddArc($Size - $d - 1, 0, $d, $d, 270, 90)
$path.AddArc($Size - $d - 1, $Size - $d - 1, $d, $d, 0, 90)
$path.AddArc(0, $Size - $d - 1, $d, $d, 90, 90)
$path.CloseFigure()

$g.SetClip($path)
$g.DrawImage($src, 0, 0, $Size, $Size)
$g.ResetClip()
$g.Dispose()

$src.Dispose()
$canvas.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
$canvas.Dispose()

$info = Get-Item $outPath
Write-Output ("已生成圆角图标: {0}  {1}x{2}  {3} KB" -f $info.FullName, $Size, $Size, [Math]::Round($info.Length / 1KB))
