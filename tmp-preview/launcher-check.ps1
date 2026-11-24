$bat = 'C:\RecRoom2023\REC-BLUE-Launcher.bat'
$out = 'C:\Users\zanin\.freebuff\worktrees\52e34c03\b058eb64db5735d243b769e61850887dde545b8e75766809\recflare-serveur\tmp-preview\launcher.jpg'

$before = @{}
Get-Process | Where-Object { $_.MainWindowTitle -ne '' } | ForEach-Object { $before[$_.Id] = $_.MainWindowTitle }

Start-Process -FilePath $bat -WorkingDirectory 'C:\RecRoom2023'
Start-Sleep -Seconds 15

$new = Get-Process | Where-Object { $_.MainWindowTitle -ne '' -and -not $before.ContainsKey($_.Id) }
if (-not $new) { "AUCUNE NOUVELLE FENETRE"; exit 1 }

foreach ($p in $new) { "fenetre: " + $p.ProcessName + " | " + $p.MainWindowTitle + " | pid " + $p.Id }

Add-Type -AssemblyName System.Windows.Forms,System.Drawing
Add-Type @"
using System;using System.Runtime.InteropServices;
public class Win32Rect { [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
[StructLayout(LayoutKind.Sequential)] public struct RECT { public int L,T,R,B; } }
"@
$p = $new | Select-Object -First 1
[Win32Rect]::SetForegroundWindow($p.MainWindowHandle) | Out-Null
Start-Sleep -Milliseconds 900
$r = New-Object Win32Rect+RECT
[Win32Rect]::GetWindowRect($p.MainWindowHandle, [ref]$r) | Out-Null
$w = $r.R - $r.L; $h = $r.B - $r.T
"taille: $w x $h"
if ($w -gt 0 -and $h -gt 0) {
  $bmp = New-Object System.Drawing.Bitmap $w, $h
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($r.L, $r.T, 0, 0, $bmp.Size)
  $enc = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
  $ps = New-Object System.Drawing.Imaging.EncoderParameters 1
  $ps.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), 75
  $bmp.Save($out, $enc, $ps)
  "capture: " + (Get-Item $out).Length + " octets"
}
