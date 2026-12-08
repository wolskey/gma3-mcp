/**
 * gma3_screenshot: the onPC window (with its 3D view) as a PNG, returned as an MCP image so an agent can judge a look
 * itself, and written to a file.
 *
 * Windows only, on the computer that runs onPC: PowerShell finds the process's main window (default process
 * app_gma3; GMA3_SCREENSHOT_PROCESS), renders it with PrintWindow (PW_RENDERFULLCONTENT, works when other windows
 * cover it) and falls back to a copy of the screen area when that comes back black (some GPU surfaces). max_width
 * scales the image down (default 1600 px) to keep the result small.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { RegisterTools } from "./context.js";

export const SCREENSHOT_PS1 = String.raw`
param([string]$Process, [string]$Out, [int]$MaxWidth)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System; using System.Runtime.InteropServices;
public class W { [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out R r);
 [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr dc, uint f);
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
 [StructLayout(LayoutKind.Sequential)] public struct R { public int L, T, Rt, B; } }
"@
$p = Get-Process -Name $Process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $p) { Write-Output '{"error":"no window of process ' + $Process + '"}'; exit 2 }
$h = $p.MainWindowHandle
if ([W]::IsIconic($h)) { Write-Output '{"error":"the window is minimized"}'; exit 3 }
$r = New-Object W+R; [void][W]::GetWindowRect($h, [ref]$r)
$w = $r.Rt - $r.L; $hh = $r.B - $r.T
$bmp = New-Object System.Drawing.Bitmap $w, $hh
$g = [System.Drawing.Graphics]::FromImage($bmp); $dc = $g.GetHdc(); $ok = [W]::PrintWindow($h, $dc, 2); $g.ReleaseHdc($dc); $g.Dispose()
$method = 'PrintWindow'
$dark = $true
for ($i = 1; $i -lt 20 -and $dark; $i++) { $px = $bmp.GetPixel([int]($w * $i / 20), [int]($hh * $i / 20)); if ($px.R + $px.G + $px.B -gt 30) { $dark = $false } }
if (-not $ok -or $dark) {
  $g = [System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($r.L, $r.T, 0, 0, $bmp.Size); $g.Dispose(); $method = 'CopyFromScreen'
}
if ($MaxWidth -gt 0 -and $w -gt $MaxWidth) {
  $nh = [int]($hh * $MaxWidth / $w); $s = New-Object System.Drawing.Bitmap $MaxWidth, $nh
  $g = [System.Drawing.Graphics]::FromImage($s); $g.InterpolationMode = 'HighQualityBicubic'; $g.DrawImage($bmp, 0, 0, $MaxWidth, $nh); $g.Dispose(); $bmp.Dispose(); $bmp = $s
}
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
Write-Output ('{"file":"' + $Out.Replace('\','\\') + '","width":' + $bmp.Width + ',"height":' + $bmp.Height + ',"method":"' + $method + '","title":"' + ($p.MainWindowTitle -replace '"','') + '"}')
`;

export async function captureWindow(o: { process?: string; out?: string; maxWidth?: number } = {}): Promise<{ file: string; width: number; height: number; method: string; title?: string }> {
  if (process.platform !== "win32") throw new Error("gma3_screenshot works on Windows only (onPC's window via PowerShell)");
  const out = o.out ?? path.join(os.tmpdir(), `gma3-screenshot-${Date.now()}.png`);
  const script = path.join(os.tmpdir(), "gma3-screenshot.ps1");
  fs.writeFileSync(script, SCREENSHOT_PS1, "utf8");
  const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-Process", o.process ?? process.env.GMA3_SCREENSHOT_PROCESS ?? "app_gma3", "-Out", out, "-MaxWidth", String(o.maxWidth ?? 1600)];
  const text = await new Promise<string>((resolve, reject) => {
    const p = spawn("powershell.exe", args, { windowsHide: true });
    let so = "";
    let se = "";
    p.stdout.on("data", (d) => (so += String(d)));
    p.stderr.on("data", (d) => (se += String(d)));
    p.on("error", reject);
    p.on("close", () => resolve(so.trim() || se.trim()));
  });
  let res: { error?: string; file?: string; width?: number; height?: number; method?: string; title?: string };
  try {
    res = JSON.parse(text.split(/\r?\n/).pop() ?? "{}");
  } catch {
    throw new Error(`the screenshot failed: ${text.slice(0, 400)}`);
  }
  if (res.error || !res.file) throw new Error(res.error ?? "no file");
  return { file: res.file, width: res.width ?? 0, height: res.height ?? 0, method: res.method ?? "?", title: res.title };
}

export const registerScreenshotTools: RegisterTools = (server) => {
  server.registerTool(
    "gma3_screenshot",
    {
      title: "Screenshot of the onPC window",
      description:
        "Read-only. The onPC window (its 3D view, timecode window, ...) as a PNG image in the result, to judge a look or a layout visually, also written to file (default a temp file). " +
        "Windows only, on the computer that runs onPC (process app_gma3, or GMA3_SCREENSHOT_PROCESS); the window must not be minimized. max_width (default 1600) scales it down. Set the view you want first (e.g. a view from gma3_store_view on a view button).",
      inputSchema: {
        file: z.string().optional(),
        max_width: z.number().int().min(200).max(7680).optional(),
        process: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const r = await captureWindow({ out: args.file, maxWidth: args.max_width, process: args.process });
        const data = fs.readFileSync(r.file).toString("base64");
        return { content: [{ type: "image" as const, data, mimeType: "image/png" }, { type: "text" as const, text: JSON.stringify(r) }] };
      } catch (err) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ error: (err as Error).message }) }], isError: true };
      }
    },
  );
};
