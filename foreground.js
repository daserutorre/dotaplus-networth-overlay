'use strict';

/* ==================================================================
 * Which app is in front, plus a small screen sample of Dota's own HUD.
 *
 *  - Foreground: so the panel can hide when you alt-tab away from Dota,
 *    the way the game's own HUD does. Prints "<pid> <process name>"
 *    whenever the foreground app changes.
 *  - HUD sample: so the panel can hide under the scoreboard and the
 *    in-game dashboard (hudcheck.js). While a region is set and Dota is in
 *    front, prints "cap <w> <h> <base64 grayscale>" a few times a second.
 *    Only that small strip of screen is read, and only into this process.
 *
 * Electron can't see other apps' windows or read the screen cheaply, so
 * this runs one small, hidden PowerShell process with an inline C# helper
 * (user32 + System.Drawing). No native module or extra dependency.
 *
 * The script is passed inline (-EncodedCommand) because PowerShell can't
 * read a file out of the packaged app.asar. Commands go in on stdin:
 *     region <x> <y> <w> <h>    sample this rect (physical pixels)
 *     off                       stop sampling
 * It exits when stdin closes or the overlay process is gone, so it never
 * lingers.
 *
 * Windows only; elsewhere (or if PowerShell won't start) the watcher
 * reports `failed` and the overlay behaves as before.
 * ================================================================== */

const { spawn } = require('node:child_process');

/* String.raw: the C# below has its own escapes. */
const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

public static class OverlayForeground {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

  static readonly object Gate = new object();
  static int[] region;
  static volatile bool inputClosed;

  static void ReadInput() {
    try {
      string line;
      while ((line = Console.In.ReadLine()) != null) {
        string[] p = line.Trim().Split(' ');
        int x, y, w, h;
        if (p.Length == 5 && p[0] == "region"
            && int.TryParse(p[1], out x) && int.TryParse(p[2], out y)
            && int.TryParse(p[3], out w) && int.TryParse(p[4], out h)
            && w > 0 && h > 0 && w * h <= 200000) {
          lock (Gate) region = new int[] { x, y, w, h };
        } else if (p[0] == "off") {
          lock (Gate) region = null;
        }
      }
    } catch { }
    inputClosed = true;
  }

  // Luma (0-255) of a screen rect in physical pixels, one byte per pixel.
  static byte[] Gray(int x, int y, int w, int h) {
    using (Bitmap bmp = new Bitmap(w, h, PixelFormat.Format24bppRgb)) {
      using (Graphics g = Graphics.FromImage(bmp)) {
        g.CopyFromScreen(x, y, 0, 0, new Size(w, h));
      }
      BitmapData d = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
      byte[] raw = new byte[d.Stride * h];
      Marshal.Copy(d.Scan0, raw, 0, raw.Length);
      bmp.UnlockBits(d);
      byte[] gray = new byte[w * h];
      for (int j = 0; j < h; j++) {
        for (int i = 0; i < w; i++) {
          int o = j * d.Stride + i * 3;
          gray[j * w + i] = (byte)((raw[o] * 29 + raw[o + 1] * 150 + raw[o + 2] * 77) >> 8);
        }
      }
      return gray;
    }
  }

  public static void Run(int parentPid, int foregroundMs, int captureMs, string captureName) {
    // Physical pixels, so the region lines up on scaled (125%, 150%) displays.
    try { SetProcessDPIAware(); } catch { }

    Process parent;
    try { parent = Process.GetProcessById(parentPid); } catch { return; }

    Thread reader = new Thread(ReadInput);
    reader.IsBackground = true;
    reader.Start();

    TextWriter output = Console.Out;
    long lastId = -1;
    string lastName = "";
    string lastError = null;
    DateTime nextForeground = DateTime.MinValue;
    DateTime nextCapture = DateTime.MinValue;

    while (!inputClosed) {
      if (parent.HasExited) return;
      DateTime now = DateTime.UtcNow;

      if (now >= nextForeground) {
        nextForeground = now.AddMilliseconds(foregroundMs);
        uint procId;
        GetWindowThreadProcessId(GetForegroundWindow(), out procId);
        if (procId != lastId) {
          lastId = procId;
          lastName = "";
          try { lastName = Process.GetProcessById((int)procId).ProcessName; } catch { }
          output.WriteLine(procId + " " + lastName);
          output.Flush();
        }
      }

      int[] r;
      lock (Gate) r = region;
      if (r != null && now >= nextCapture
          && string.Equals(lastName, captureName, StringComparison.OrdinalIgnoreCase)) {
        nextCapture = now.AddMilliseconds(captureMs);
        try {
          byte[] gray = Gray(r[0], r[1], r[2], r[3]);
          output.WriteLine("cap " + r[2] + " " + r[3] + " " + Convert.ToBase64String(gray));
          output.Flush();
          lastError = null;
        } catch (Exception e) {
          string message = e.Message.Replace('\r', ' ').Replace('\n', ' ');
          if (message != lastError) {
            lastError = message;
            output.WriteLine("caperr " + message);
            output.Flush();
          }
        }
      }

      Thread.Sleep(25);
    }
  }
}
'@
[OverlayForeground]::Run(__PARENT_PID__, __INTERVAL__, __CAPTURE_INTERVAL__, '__CAPTURE_PROCESS__')
`;

const MAX_RESTARTS = 3;

/**
 * Calls onChange({ pid, name }) on every foreground change, or
 * onChange({ failed: true }) once the watcher can't run.
 *
 * With setRegion({ x, y, width, height }) (physical pixels), also calls
 * onCapture(gray, width, height) a few times a second while
 * `captureProcess` is in front, and onCaptureError(message) when the
 * screen can't be read. setRegion(null) stops sampling.
 *
 * Returns { stop(), setRegion(rect) }.
 */
function startForegroundWatch(
  onChange,
  {
    intervalMs = 200,
    captureMs = 150,
    captureProcess = 'dota2',
    onCapture = () => {},
    onCaptureError = () => {},
    log = console.log,
  } = {}
) {
  if (process.platform !== 'win32') {
    onChange({ failed: true });
    return { stop() {}, setRegion() {} };
  }

  const script = SCRIPT.replace('__PARENT_PID__', String(process.pid))
    .replace('__INTERVAL__', String(Math.max(50, Math.round(intervalMs))))
    .replace('__CAPTURE_INTERVAL__', String(Math.max(50, Math.round(captureMs))))
    .replace('__CAPTURE_PROCESS__', String(captureProcess).replace(/[^\w.-]/g, ''));
  const encoded = Buffer.from(script, 'utf16le').toString('base64');

  let child = null;
  let stopped = false;
  let restarts = 0;
  /* "x y w h" while sampling, else null; re-sent after a restart. */
  let region = null;

  const send = (line) => {
    if (child && child.stdin && child.stdin.writable) child.stdin.write(`${line}\n`);
  };

  const onLine = (line) => {
    if (line.startsWith('cap ')) {
      const match = /^cap (\d+) (\d+) (\S+)$/.exec(line);
      if (!match) return;
      const width = Number(match[1]);
      const height = Number(match[2]);
      const gray = Buffer.from(match[3], 'base64');
      if (gray.length === width * height) onCapture(gray, width, height);
      return;
    }
    if (line.startsWith('caperr ')) {
      onCaptureError(line.slice(7));
      return;
    }
    const match = /^(\d+)\s*(.*)$/.exec(line);
    if (match) onChange({ pid: Number(match[1]), name: match[2] });
  };

  const launch = () => {
    let buffer = '';
    let stderr = '';

    child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
    );

    // Writes after the helper died must not crash the overlay.
    child.stdin.on('error', () => {});
    if (region) send(`region ${region}`);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) onLine(line);
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    child.on('error', (err) => log(`Foreground watch: ${err.message}`));

    child.on('exit', (code) => {
      child = null;
      if (stopped) return;
      const detail = stderr.trim().split(/\r?\n/)[0] || `exit code ${code}`;
      if (restarts < MAX_RESTARTS) {
        restarts++;
        log(`Foreground watch stopped (${detail}), restarting (${restarts}/${MAX_RESTARTS})`);
        setTimeout(() => !stopped && launch(), 3000);
      } else {
        log(`Foreground watch gave up (${detail}) - overlay will not hide on alt-tab`);
        onChange({ failed: true });
      }
    });
  };

  launch();

  return {
    stop() {
      stopped = true;
      if (child) {
        child.stdin.end();
        child.kill();
      }
    },
    setRegion(rect) {
      const next = rect
        ? [rect.x, rect.y, rect.width, rect.height].map((n) => Math.round(n)).join(' ')
        : null;
      if (next === region) return;
      region = next;
      send(next ? `region ${next}` : 'off');
    },
  };
}

module.exports = { startForegroundWatch };
