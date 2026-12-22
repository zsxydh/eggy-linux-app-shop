Add-Type -AssemblyName System.Drawing

$src = Join-Path $PSScriptRoot '..\icons'
$dst = Join-Path $PSScriptRoot '..\src\renderer\ui-icons'
if (-not (Test-Path $dst)) { New-Item -ItemType Directory -Path $dst | Out-Null }

$code = @'
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

public class IconTrim {
  public static void Process(string src, string dst, int size) {
    using (var bmp = new Bitmap(src)) {
      int w = bmp.Width, h = bmp.Height;
      var rect = new Rectangle(0, 0, w, h);
      var data = bmp.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
      byte[] buf = new byte[data.Stride * h];
      Marshal.Copy(data.Scan0, buf, 0, buf.Length);
      bmp.UnlockBits(data);

      int minX = w, minY = h, maxX = -1, maxY = -1;
      for (int y = 0; y < h; y++) {
        int row = y * data.Stride;
        for (int x = 0; x < w; x++) {
          if (buf[row + x * 4 + 3] > 32) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      if (maxX < 0) { minX = 0; minY = 0; maxX = w - 1; maxY = h - 1; }

      int cw = maxX - minX + 1;
      int ch = maxY - minY + 1;

      // 玻璃圆盘最外圈是白色高光，缩小后就是那圈扎眼的白边。
      // the glass disc has a white rim; pull in 8% to cut it and the outer glow
      int ix = (int)(cw * 0.08);
      int iy = (int)(ch * 0.08);
      minX += ix; minY += iy;
      cw -= ix * 2; ch -= iy * 2;
      if (cw < 8 || ch < 8) { cw = maxX - minX + 1; ch = maxY - minY + 1; }

      using (var outBmp = new Bitmap(size, size, PixelFormat.Format32bppArgb))
      using (var g = Graphics.FromImage(outBmp)) {
        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
        g.PixelOffsetMode = PixelOffsetMode.HighQuality;
        g.SmoothingMode = SmoothingMode.HighQuality;
        g.Clear(Color.Transparent);
        g.DrawImage(bmp, new Rectangle(0, 0, size, size), new Rectangle(minX, minY, cw, ch), GraphicsUnit.Pixel);

        var od = outBmp.LockBits(new Rectangle(0, 0, size, size), ImageLockMode.ReadWrite, PixelFormat.Format32bppArgb);
        byte[] ob = new byte[od.Stride * size];
        Marshal.Copy(od.Scan0, ob, 0, ob.Length);

        for (int y = 0; y < size; y++) {
          int row = y * od.Stride;
          for (int x = 0; x < size; x++) {
            int i = row + x * 4;
            int a = ob[i + 3];
            if (a == 0) continue;
            if (a < 105) { ob[i + 3] = 0; ob[i] = 0; ob[i + 1] = 0; ob[i + 2] = 0; continue; }
            if (a < 195) {
              int lum = (ob[i] + ob[i + 1] + ob[i + 2]) / 3;
              if (lum > 150) {
                ob[i + 3] = (byte)((a - 105) * 120 / 90);
              }
            }
          }
        }

        Marshal.Copy(ob, 0, od.Scan0, ob.Length);
        outBmp.UnlockBits(od);
        outBmp.Save(dst, ImageFormat.Png);
      }
    }
  }
}
'@

Add-Type -TypeDefinition $code -ReferencedAssemblies System.Drawing

$lookup = @{
  0 = 'menu'; 2 = 'all'; 3 = 'dev'; 5 = 'maximize'; 6 = 'design'; 16 = 'gear'
  19 = 'search'; 26 = 'retry'; 30 = 'essential'; 31 = 'game'; 34 = 'minimize'
  36 = 'trash'; 47 = 'office'; 52 = 'network'; 55 = 'system'; 58 = 'media'
  61 = 'close'; 63 = 'flathub'; 64 = 'copy'; 71 = 'star'
}

$files = @(Get-ChildItem -LiteralPath $src -Filter *.png | Sort-Object Name)
Write-Output "source icons: $($files.Count)"

for ($i = 0; $i -lt $files.Count; $i++) {
  if (-not $lookup.ContainsKey($i)) { continue }
  $name = $lookup[$i]
  $out = Join-Path $dst ($name + '.png')
  [IconTrim]::Process($files[$i].FullName, $out, 64)
}

Write-Output "wrote $($lookup.Count) icons (64x64, white halo trimmed)"
