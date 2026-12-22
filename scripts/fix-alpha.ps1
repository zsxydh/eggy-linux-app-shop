param(
  [string]$IconsDir = 'D:\Users\zhangky\Doubao\chats\2026-12-20\new-chat-1\appdock\icons',
  [string]$OutDir   = 'D:\Users\zhangky\Doubao\chats\2026-12-20\new-chat-1\appdock\src\renderer\icons96',
  [int]$Size = 96
)

Add-Type -AssemblyName System.Drawing

$code = @"
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Collections.Generic;

public static class EggyIcon {
  public static void Process(string src, string dst, int size) {
    using (var srcBmp = new Bitmap(src)) {
      int w = srcBmp.Width, h = srcBmp.Height;
      using (var flat = new Bitmap(w, h, PixelFormat.Format32bppArgb)) {
        using (var gg = Graphics.FromImage(flat)) { gg.DrawImage(srcBmp, 0, 0, w, h); }

        var rect = new Rectangle(0, 0, w, h);
        var data = flat.LockBits(rect, ImageLockMode.ReadWrite, PixelFormat.Format32bppArgb);
        int stride = data.Stride;
        byte[] buf = new byte[stride * h];
        System.Runtime.InteropServices.Marshal.Copy(data.Scan0, buf, 0, buf.Length);

        bool[] seen = new bool[w * h];
        var q = new Queue<int>();
        Func<int, bool> isBg = (i) => {
          int o = (i / w) * stride + (i % w) * 4;
          int b = buf[o], g2 = buf[o + 1], r = buf[o + 2];
          int mx = Math.Max(r, Math.Max(g2, b));
          int mn = Math.Min(r, Math.Min(g2, b));
          return (mx - mn) <= 14 && mx >= 200;
        };
        for (int x = 0; x < w; x++) {
          int top = x, bot = (h - 1) * w + x;
          if (!seen[top] && isBg(top)) { seen[top] = true; q.Enqueue(top); }
          if (!seen[bot] && isBg(bot)) { seen[bot] = true; q.Enqueue(bot); }
        }
        for (int y = 0; y < h; y++) {
          int l = y * w, r2 = y * w + w - 1;
          if (!seen[l] && isBg(l)) { seen[l] = true; q.Enqueue(l); }
          if (!seen[r2] && isBg(r2)) { seen[r2] = true; q.Enqueue(r2); }
        }
        while (q.Count > 0) {
          int i = q.Dequeue();
          int px = i % w, py = i / w;
          if (px > 0) { int n = i - 1; if (!seen[n] && isBg(n)) { seen[n] = true; q.Enqueue(n); } }
          if (px < w - 1) { int n = i + 1; if (!seen[n] && isBg(n)) { seen[n] = true; q.Enqueue(n); } }
          if (py > 0) { int n = i - w; if (!seen[n] && isBg(n)) { seen[n] = true; q.Enqueue(n); } }
          if (py < h - 1) { int n = i + w; if (!seen[n] && isBg(n)) { seen[n] = true; q.Enqueue(n); } }
        }
        for (int i = 0; i < w * h; i++) {
          if (seen[i]) {
            int o = (i / w) * stride + (i % w) * 4;
            buf[o] = 0; buf[o + 1] = 0; buf[o + 2] = 0; buf[o + 3] = 0;
          }
        }
        System.Runtime.InteropServices.Marshal.Copy(buf, 0, data.Scan0, buf.Length);
        flat.UnlockBits(data);

        using (var outBmp = new Bitmap(size, size, PixelFormat.Format32bppArgb)) {
          using (var og = Graphics.FromImage(outBmp)) {
            og.Clear(Color.Transparent);
            og.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
            og.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.HighQuality;
            og.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.HighQuality;
            og.CompositingMode = System.Drawing.Drawing2D.CompositingMode.SourceCopy;
            og.DrawImage(flat, new Rectangle(0, 0, size, size), new Rectangle(0, 0, w, h), GraphicsUnit.Pixel);
          }
          outBmp.Save(dst, ImageFormat.Png);
        }
      }
    }
  }
}
"@
Add-Type -TypeDefinition $code -ReferencedAssemblies 'System.Drawing'

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$ok = 0
Get-ChildItem -LiteralPath $IconsDir -File -Filter *.png | ForEach-Object {
  $nm = [IO.Path]::GetFileNameWithoutExtension($_.Name)
  if ($nm -match '\((\d+)\)') { $outName = $Matches[1] + '.png' }
  elseif ($nm -match '^[01]-') { $outName = $nm + '.png' }
  else { return }
  try {
    [EggyIcon]::Process($_.FullName, (Join-Path $OutDir $outName), $Size)
    $ok++
  } catch { "FAIL {0}: {1}" -f $nm, $_.Exception.Message }
}
"keyed {0} icons -> {1}" -f $ok, $OutDir
