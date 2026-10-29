# Dota+ Net Worth Overlay

A transparent, always-on-top overlay that shows **only your own net worth** in the
top-left corner of the screen while you play Dota 2 — the readout Dota+ gives you,
without the subscription.

No panel. No box. No chrome. Just one line:

```
NET WORTH  18 762
```

- **Transparent** — text only, no background box
- **Click-through** — clicks pass straight to the game
- **Always on top** — stays visible over Dota
- **Zero network impact** — listens on `127.0.0.1`, never touches your connection
- **~0.1% CPU** — measured; Dota itself uses ~25% of a core
- **No anti-cheat risk** — uses Valve's official Game State Integration only

---

## Requirements

| | |
|---|---|
| OS | **Windows 10/11** (the installer and overlay behaviour are Windows-specific) |
| Node.js | 18 or newer — [nodejs.org](https://nodejs.org) |
| Dota 2 | Set to **Borderless Windowed** (see below) |

> **Why Borderless Windowed?** Exclusive fullscreen bypasses the Windows
> compositor, so *no* overlay can draw on top of it. Options → Video → Display
> Mode → **Borderless Windowed**.

---

## Install

```powershell
git clone https://github.com/<your-username>/dotaplus-networth-overlay.git
cd dotaplus-networth-overlay
npm install
```

Then install the GSI config into your Dota 2 folder (finds it automatically
across all Steam libraries):

```powershell
npm run gsi:install
```

If it can't find the game, pass the path explicitly:

```powershell
npm run gsi:install -- -DotaPath "D:\Steam\steamapps\common\dota 2 beta"
```

**Start the overlay:**

```powershell
npm start
```

**Restart Dota 2** — the GSI config is only read at game launch. Then play a
match; the readout appears once the game starts sending data.

---

## Usage

| Action | Shortcut |
|---|---|
| Show / hide | `Ctrl+Alt+N` (falls back to `Ctrl+Shift+Alt+N`) |
| **Move the overlay** | `Ctrl+Alt+M` — drag it, press again to lock |
| Nudge 10px | `Ctrl+Alt+↑ ↓ ← →` |
| Reset position | `Ctrl+Alt+R` |
| Quit | Tray icon |

The overlay is click-through, so you can't drag it during play. Press
`Ctrl+Alt+M` to enter move mode: the number gets a dashed outline and becomes
draggable. Press it again to lock. Position saves automatically.

---

## Settings

Stored at `%APPDATA%\dotaplus-networth-overlay\overlay.config.json`
(tray icon → *Open settings folder*):

```json
{
  "offsetX": 12,
  "offsetY": 154,
  "opacity": 1,
  "scale": 1.4,
  "clickThrough": true,
  "showLabel": true,
  "alwaysShow": false
}
```

| Key | Meaning |
|---|---|
| `offsetX` / `offsetY` | Position from the top-left corner, in pixels (`null` = auto) |
| `opacity` | `0.0` – `1.0` |
| `scale` | Text size multiplier — raise on high-DPI displays |
| `clickThrough` | `true` keeps clicks going to the game |
| `showLabel` | Show the `NET WORTH` label; `false` for the bare number |
| `alwaysShow` | Show outside a live match too (handy for testing) |

Restart after editing.

---

## How it works

```
Dota 2  --HTTP POST-->  127.0.0.1:31234  -->  main.js  -->  transparent window
        (GSI, ~10 Hz)                          (compute)      (one line of text)
```

Dota 2 exposes game state through **Game State Integration**, Valve's documented
mechanism for external tools. Nothing is read from game memory.

### The one non-obvious detail

**GSI does not expose `net worth` while you are playing.** That field only exists
while spectating. A real in-match payload contains only:

```json
"player": { "gold": 1420, "gold_reliable": 1180, "gpm": 674, ... }
```

So the app computes it the way the game does:

```
net worth = gold on hand + gold value of every item owned
```

Item prices live in `data/item-costs.json` (982 items) and are generated from
the public OpenDota item constants:

```powershell
npm run items:build
```

Only `provider`, `map`, `player`, `hero` and `items` are requested in the GSI
config. Nothing else leaves the game.

---

## Troubleshooting

### Nothing appears in game

1. Check the log:
   ```powershell
   Get-Content logs\overlay.log -Tail 20
   ```
2. You should see `Listening for Dota 2 GSI on http://127.0.0.1:31234/`.
   If the overlay never receives data, test it manually:
   ```powershell
   Invoke-WebRequest -Uri "http://127.0.0.1:31234/" -Method POST `
     -Body (Get-Content gsi\sample-payload.json -Raw) -ContentType "application/json"
   ```
   A `Net worth:` line in the log means the app is fine and the problem is the
   config file location.
3. Confirm the config is installed:
   ```powershell
   dir "<Steam>\steamapps\common\dota 2 beta\game\dota\cfg\gamestate_integration"
   ```
4. **Restart Dota 2** — the config is read only at launch.
5. Is Dota in **Borderless Windowed**?

### Nothing is received on any port

The config file may use CRLF line endings, which Dota's parser silently rejects
with no error. This project ships an LF-only file and forces LF via
`.gitattributes`, but if you edited it by hand, repair it:

```powershell
npm run gsi:fix
```

Then restart Dota 2.

### Which port is Dota actually posting to?

```powershell
npm run gsi:probe
```

Listens on every port used by an installed GSI config and reports which ones
receive data.

### Port 31234 already in use

Another GSI tool claimed it. Use a different port — the config **and** the app
must agree on it:

```powershell
npm run gsi:install -- -Port 31300
$env:GSI_PORT=31300
npm start
```

Then restart Dota 2 so it re-reads the config.

### Net worth looks a few hundred gold too low

Expected. Items whose cost isn't in the table are skipped, and gold spent on
consumables is not counted back. It tracks the in-game figure closely during
normal play and drifts slightly right after deaths or big purchases.

---

## Packaging a standalone .exe

Users without Node.js can install a built binary instead of cloning:

```powershell
npm install --save-dev electron-builder
npm run dist
```

Output lands in `dist/` (portable `.exe` and an NSIS installer). The GSI config
still has to be installed — ship `gsi/` alongside, or have users run
`npm run gsi:install` once.

---

## Project layout

```
main.js                          Electron main: GSI listener, window, config
preload.js                       Locked-down IPC bridge
renderer/index.html              Overlay markup (one line)
renderer/overlay.css             Styling: small native-weight text
renderer/overlay.js              Formatting + browser preview mode
data/item-costs.json             Item -> gold cost (generated)
gsi/gamestate_integration_*.cfg  The file that goes into the Dota 2 folder
gsi/sample-payload.json          Fake payload for testing
scripts/install-gsi.ps1          Finds Dota 2, installs the config
scripts/fix-gsi-cfg.ps1          Repairs CRLF/BOM config damage
scripts/gsi-probe.js             Diagnostic: which ports receive GSI data
scripts/build-item-costs.js      Regenerates item prices
scripts/make-tray-icon.ps1       Regenerates the tray icon
```

### Development

Preview the styling without Dota running:

```powershell
npm run preview
```

The renderer falls back to a simulated game when Electron's bridge is absent, so
opening `renderer/index.html` directly in a browser also works.

Debug endpoints (localhost only):

| Endpoint | Returns |
|---|---|
| `GET /status` | window visibility, bounds, payload count, current value |
| `GET /shot` | captures the window to `logs/window.png` |
| `GET /dump` | the last raw GSI payload |
| `GET /show`, `/hide` | force visibility |

---

## FAQ

**Does this get me VAC banned or affect anti-cheat?**
No. GSI is a documented Valve feature, the same one used by tournament
broadcasts and RGB peripherals. The app only reads a local HTTP feed.

**Does it cause lag or packet loss?**
No. It talks to `127.0.0.1` — loopback. No packets touch your network, so it
cannot affect your ping or connection quality. Measured CPU: ~0.1% of a core.

**Why isn't net worth just read from the game?**
Valve doesn't expose it in GSI while playing. See
[The one non-obvious detail](#the-one-non-obvious-detail).

**Can it show the bracket average / Dota+ style comparison?**
Not yet. Dota+ compares you against players *on the same hero, in the same skill
bracket*. Hero and minute are available from GSI, but skill bracket is not
exposed, so any average would span Herald through Immortal and be misleading.

**Does it work on Linux or macOS?**
Untested. The scripts are PowerShell and Windows-specific. The Electron app
itself should run on X11 Linux, but overlay-on-top behaviour is not verified.

---

## Disclaimer

Not affiliated with, endorsed by, or associated with Valve Corporation. Dota 2
and Dota Plus are trademarks of Valve Corporation. Uses only Valve's public Game
State Integration feature. Some tournaments restrict third-party overlays — check
the rules of any event you enter.

## License

[MIT](LICENSE)
