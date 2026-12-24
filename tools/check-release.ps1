# 盯 Release 产物：按版本号拼 URL，HEAD 探测，两个文件都在就算构建成功。
# 用法：powershell -File tools\check-release.ps1 -Version 0.4.7
param(
  [Parameter(Mandatory = $true)][string]$Version,
  [int]$IntervalSec = 1,
  [int]$MaxMinutes = 20
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$v = $Version.TrimStart('v')
$deb = "AppDock-$v-amd64.deb"
$zip = "eggy-downloader-$v.zip"
$base = "https://github.com/zsxydh/eggy-linux-app-shop/releases/download/v$v"

function Get-Code([string]$url) {
  try {
    $req = [System.Net.WebRequest]::Create($url)
    $req.Method = 'HEAD'
    $req.Timeout = 15000
    $req.AllowAutoRedirect = $true
    $res = $req.GetResponse()
    $code = [int]$res.StatusCode
    $res.Close()
    return $code
  } catch [System.Net.WebException] {
    if ($_.Exception.Response) { return [int]$_.Exception.Response.StatusCode }
    return 0
  } catch {
    return 0
  }
}

$deadline = (Get-Date).AddMinutes($MaxMinutes)
$state = @{}
$state[$deb] = 0
$state[$zip] = 0
$i = 0

while ((Get-Date) -lt $deadline) {
  $i++
  foreach ($f in @($deb, $zip)) {
    if ($state[$f] -ne 200) {
      $code = Get-Code "$base/$f"
      if ($code -ne 0) { $state[$f] = $code }
    }
  }
  if ($state[$deb] -eq 200 -and $state[$zip] -eq 200) {
    Write-Output "READY v$v  deb=200  zip=200  (第 $i 次探测)"
    exit 0
  }
  if ($i % 10 -eq 0) {
    Write-Output "[$((Get-Date).ToString('HH:mm:ss'))] 第 $i 次  deb=$($state[$deb])  zip=$($state[$zip])"
  }
  Start-Sleep -Seconds $IntervalSec
}

Write-Output "TIMEOUT v$v  deb=$($state[$deb])  zip=$($state[$zip])"
exit 1
