# build clean small category icons from the aero glass pack
# center-crop 62% kills the white rim highlight, then downscale to 72px
Add-Type -AssemblyName System.Drawing

$src = 'D:\Users\zhangky\Doubao\chats\2026-12-20\new-chat-1\appdock\icons'
$out = 'D:\Users\zhangky\Doubao\chats\2026-12-20\new-chat-1\appdock\src\renderer\cat-icons'
New-Item -ItemType Directory -Force -Path $out | Out-Null

$map = [ordered]@{
  'all' = 22; 'essential' = 63; 'dev' = 3; 'design' = 28; 'media' = 23;
  'office' = 64; 'network' = 52; 'system' = 55; 'game' = 31;
  'flathub' = 39; 'fav' = 30; 'search' = 19; 'settings' = 24; 'theme' = 52
}

foreach ($key in $map.Keys) {
  $n = $map[$key] + 22
  $file = Join-Path $src ('new_icons_aero_ios27_pidanui ({0}).png' -f $n)
  if (-not (Test-Path -LiteralPath $file)) { Write-Output "MISSING $key $n"; continue }
  $img = [System.Drawing.Image]::FromFile($file)
  $side = $img.Width
  $sx = [int](($img.Width - $side) / 2)
  $sy = [int](($img.Height - $side) / 2)
  $size = 56
  $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)
  $dstRect = New-Object System.Drawing.Rectangle(0, 0, $size, $size)
  $srcRect = New-Object System.Drawing.Rectangle($sx, $sy, $side, $side)
  $g.DrawImage($img, $dstRect, $srcRect, [System.Drawing.GraphicsUnit]::Pixel)

  # suppress leftover pale-white haze on the outer ring only (keep the white glyph)
  $c = [int]($size / 2)
  for ($y = 0; $y -lt $size; $y++) {
    for ($x = 0; $x -lt $size; $x++) {
      $p = $bmp.GetPixel($x, $y)
      if ($p.A -eq 0) { continue }
      $d = [math]::Sqrt([math]::Pow($x - $c + 0.5, 2) + [math]::Pow($y - $c + 0.5, 2)) / $c
      if ($d -gt 2.0) {
        $max = [math]::Max($p.R, [math]::Max($p.G, $p.B))
        $min = [math]::Min($p.R, [math]::Min($p.G, $p.B))
        if ($max -gt 205 -and ($max - $min) -lt 40) {
          $na = [int]($p.A * 0.15)
          $bmp.SetPixel($x, $y, [System.Drawing.Color]::FromArgb($na, $p.R, $p.G, $p.B))
        }
      }
    }
  }

  $g.Dispose()
  $target = Join-Path $out ($key + '.png')
  $bmp.Save($target, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  $img.Dispose()
  Write-Output ("{0} <- {1}" -f $key, $n)
}
Write-Output "done"
