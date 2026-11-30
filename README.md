# Dota+ Net Worth Overlay

A transparent, always-on-top overlay that adds the Dota+ stat panel to the
top-left corner of the screen while you play Dota 2: your **net worth**, plus a
**Goal** column with **green ▲ / red ▼ triangles** showing whether you are ahead
of or behind the average player on your hero at this minute. No subscription needed.

```
                        Goal
K / D / A   2 / 3 / 5   3 / 2 / 3
LH / DN  ▲  154 / 13    154 / 11
NW       ▼  8,978       9,881
```

The game already draws the `K / D / A` and `LH / DN` rows without Dota+. The
overlay adds only the rest: the Goal column, the triangles and the NW row, lined
up with the game's own rows. Your own panel stays visible underneath.

- **Goals from real games**: average K/D/A, last hits, denies and net worth of
  players on the same hero at the same minute, from public matches
  (see [Goals](#goals))
- **Looks native**: plain HUD text straight on the game view with no box, like
  the game's own rows and the real Dota+ panel. Russian or English labels
  (Цель / ЦЕН) to match your client
- **Net worth like the scoreboard's**: items on the courier count, a dropped
  item counts until it is destroyed; consumables, other players' items and a
  dropped Divine Rapier don't
- **Click-through** — clicks pass straight to the game
- **Only over the game** — shows only during a match, stays on top of Dota,
  and hides as soon as you alt-tab to another app, leave or disconnect to
  the main menu, or open the scoreboard or the in-game dashboard
- **Zero network impact** — listens on `127.0.0.1`, never touches your connection
- **Light** — about 0.6% of one CPU core in a match (measured: ~0.1% for the
  overlay, ~0.5% for the scoreboard check); Dota itself uses ~25%
- **No anti-cheat risk** — game data comes only from Valve's official Game
  State Integration; nothing touches the game process

---

## Requirements

| | |
|---|---|
| OS | **Windows 10/11** (the installer and overlay behaviour are Windows-specific) |
| Dota 2 | Set to **Borderless Windowed** (see below) |
| Node.js | Only to run or build from source: 18 or newer, [nodejs.org](https://nodejs.org) |

> **Why Borderless Windowed?** Exclusive fullscreen bypasses the Windows
> compositor, so *no* overlay can draw on top of it. Options → Video → Display
> Mode → **Borderless Windowed**.

---

## Install

### With the installer (no Node.js needed)

1. Get `DotaPlus-NetWorth-Overlay-Setup-<version>.exe` from
   [Releases](../../releases/latest), or from whoever shared it with you.
2. Run it. The installer isn't code-signed, so Windows SmartScreen says
   *"Windows protected your PC"*: click **More info → Run anyway**.
3. It installs for your Windows user only (no admin prompt), adds Desktop and
   Start Menu shortcuts and starts the overlay. A gold coin icon appears in
   the tray, possibly under the `^` arrow.
4. On every start the overlay looks for Dota 2 in all your Steam libraries and
   puts the GSI config into its folder if it's missing or out of date. A
   notification says when it did. **If Dota 2 was open, restart it once**: the
   game reads the config only at launch.
5. Set Dota 2 to Borderless Windowed and play a match. The panel appears when
   the match starts and sizes itself to your screen.

The overlay has to be running while you play. Either start it from the
shortcut before playing, or right-click the tray icon → **Start with Windows**
once, and it starts by itself from then on. Outside a match it stays in the
tray and draws nothing.

If Dota 2 isn't found (unusual Steam setup), right-click the tray icon →
**Set up Dota 2...** and pick the `dota 2 beta` folder.

**Updating:** run the newer installer; settings are kept. **Uninstalling:**
untick *Start with Windows* first, then remove *DotaPlus Net Worth Overlay* in
Windows Settings → Apps. Settings stay in
`%APPDATA%\dotaplus-networth-overlay`. The GSI config stays in Dota's
`game\dota\cfg\gamestate_integration` folder; it does nothing without the
overlay, delete `gamestate_integration_dotaplus_nw.cfg` there to remove it.

### From source

```powershell
git clone https://github.com/<your-username>/dotaplus-networth-overlay.git
cd dotaplus-networth-overlay
npm install
npm start
```

Like the installed app, it installs the GSI config itself on start, so
**restart Dota 2** once if it was open. To do that by hand instead (for
example with Dota in a place Steam doesn't list):

```powershell
npm run gsi:install -- -DotaPath "D:\Steam\steamapps\common\dota 2 beta"
```

The installed app and `npm start` share one settings folder, and only one of
them runs at a time. To build the installer yourself, see
[Packaging](#packaging-the-installer).

---

## Usage

| Action | Shortcut |
|---|---|
| Show / hide | `Ctrl+Alt+N` (falls back to `Ctrl+Shift+Alt+N`) |
| **Move the overlay** | `Ctrl+Alt+M` — drag it, press again to lock |
| Nudge 10px | `Ctrl+Alt+↑ ↓ ← →` |
| Reset position | `Ctrl+Alt+R` |
| Relearn the scoreboard check | Tray icon → *Relearn scoreboard check* |
| Start with Windows on / off | Tray icon → *Start with Windows* |
| Install the GSI config again, or pick the Dota 2 folder | Tray icon → *Set up Dota 2...* |
| Open the settings and log folder | Tray icon → *Open settings folder* |
| Quit | Tray icon → *Quit* |

The overlay is click-through, so you can't drag it during play. Press
`Ctrl+Alt+M` to enter move mode: the panel gets a dashed outline and becomes
draggable. Line up the Goal column and NW row with the game's own rows, then
press it again to lock. Position saves automatically.

This is rarely needed: the panel places itself on the game's rows and sizes
itself from the screen height, and follows changes to the resolution or
Windows scaling. Once you move it by hand, it keeps that position;
`Ctrl+Alt+R` goes back to the automatic one.

---

## Settings

Stored at `%APPDATA%\dotaplus-networth-overlay\overlay.config.json`
(tray icon → *Open settings folder*):

```json
{
  "offsetX": null,
  "offsetY": null,
  "opacity": 1,
  "scale": "auto",
  "dotaPath": null,
  "clickThrough": true,
  "showLabel": true,
  "alwaysShow": false,
  "hideWhenDotaInactive": true,
  "hideWhenHudCovered": true,
  "droppedItemSeconds": 30,
  "language": "auto",
  "showGoals": true,
  "layout": {
    "rowY": [9.6, 25.6, 41.6, 57.6],
    "labelX": 7.3,
    "triangleX": 55,
    "currentX": 60.7,
    "goalX": 136,
    "width": 230,
    "fontSize": 12
  }
}
```

| Key | Meaning |
|---|---|
| `offsetX` / `offsetY` | Top-left corner of the panel, in pixels. `null` = placed on the game's rows automatically; set when you move the panel |
| `opacity` | `0.0` – `1.0` |
| `scale` | Size of the whole panel. `"auto"` matches the game's rows on this screen (1.40 at 2560×1440 with 125% Windows scaling, 1.31 at 1920×1080 with 100%). A number forces that size |
| `dotaPath` | The `dota 2 beta` folder picked with *Set up Dota 2...*. `null` = found in the Steam libraries |
| `clickThrough` | `true` keeps clicks going to the game |
| `showLabel` | Show the `NW` label |
| `alwaysShow` | Show outside a live match too (handy for testing) |
| `hideWhenDotaInactive` | `true` hides the panel while another app is in front (alt-tab). Move mode always shows it |
| `hideWhenHudCovered` | `true` hides the panel while the scoreboard or the in-game dashboard is open, see [below](#scoreboard-and-dashboard). `false` turns the check off |
| `droppedItemSeconds` | A dropped item stops counting after this many seconds, as if destroyed (GSI can't see the ground). `0` keeps dropped items counted. Needs the courier data, see [the ledger](#the-one-non-obvious-detail) |
| `language` | `"en"` (Goal / NW, `8,978`), `"ru"` (Цель / ЦЕН, `8 978`) or `"auto"` (from the Windows language). Match your game client |
| `showGoals` | `false` hides the Goal column and triangles and keeps only the NW row |

### Lining up with the game's panel: `layout`

Positions inside the panel, in pixels **before** `scale` is applied, measured
from the panel's top-left corner:

| Key | Meaning |
|---|---|
| `rowY` | Vertical centre of each row: Goal header, K/D/A, LH/DN, NW |
| `labelX` | Left edge of the label column (`NW`) |
| `triangleX` | Centre of the triangles (in the gap between label and value) |
| `currentX` | Left edge of the game's value column (the NW value goes here) |
| `goalX` | Left edge of the Goal column |
| `width` | Right edge of the panel |
| `fontSize` | Text size; the triangles scale with it |

The defaults are measured from the game's own rows at 2560×1440 with 125%
Windows scaling (`scale` 1.4); the automatic size and position carry them over
to other screens. Usually `Ctrl+Alt+M` (move the whole panel) and `scale` are
all you need. Touch `layout` only if a column sits off on your resolution.

Restart after editing. Configs from older versions (the single net worth line
and the boxed panel) are upgraded automatically: position, layout and language
are reset once, so the panel re-anchors itself to the game's rows.

---

## How it works

```
Dota 2  --HTTP POST-->  127.0.0.1:31234  -->  main.js  -->  transparent window
        (GSI, ~10 Hz)                     (net worth + goal)  (Goal column, NW row)
                                                   ^
                                    data/hero-benchmarks.json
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
net worth = gold on hand + gold value of every item you own
```

with the game's own rules for what counts:

- **Consumables don't count** (tango, clarity, salve, mango, faerie fire,
  wards, smoke, dust, TP, ...). Buying one lowers net worth by its cost.
  Iron Branches, Moon Shard, Aghanim's Shard and Blessing do count, the last
  three also once consumed.
- **Only your own items count.** Every GSI item carries its `purchaser`
  (player ID: 0-4 Radiant, 5-9 Dire), so an ally's or an enemy's item you
  pick up adds nothing. The one exception is an enemy's **Divine Rapier**,
  taken after killing its owner.
- **A Divine Rapier counts only while you hold it.** Dropped or lost on death,
  it stops counting at once; picked up again, it counts again.

GSI lists items on the hero and in the stash, and, with `"couriers" "1"` in
the GSI config, on your courier. Items on the ground never show. So
`networth.js` compares each payload with the previous one and keeps a small
ledger of items that are out of view:

| What happened | Net worth |
|---|---|
| Item moved to or from the courier, or bought into it | unchanged |
| Item dropped | unchanged for 30 s, then it drops by the item's cost (taken as destroyed); back up when picked up |
| Divine Rapier dropped or lost on death | drops by 5600 at once; back up when picked up |
| Items combined, upgraded or disassembled, also on the courier | unchanged |
| Consumable bought (also onto a stack) | drops by its cost |
| Consumable used | unchanged (it was not counted) |
| Item sold | loses half its cost (nothing within 10 s of buying); a consumable gains its refund |
| Death / buyback | loses the gold, like in game; also the Gem, which drops |
| Moon Shard, Aghanim's Shard or Blessing consumed | unchanged, the game keeps counting them |
| Another player's item picked up | unchanged (an enemy's Rapier: gains 5600) |

**Why 30 seconds?** A dropped item that someone destroys (right-click attack)
should stop counting, but GSI can't tell destroyed from still lying there.
After `droppedItemSeconds` (30 by default) it is taken as destroyed. It only
works when GSI sends the courier's contents. Without them an item put on the
courier would look dropped, so dropped items then keep counting, as before. The
`NW:` log says `courier contents in view` once that data arrives.

The ledger starts over with each match. If the overlay is restarted mid-match,
items on the courier at that moment count again as soon as they are delivered
or seen on the courier.

Item prices (`data/item-costs.json`) and which items are consumables or built
from recipes (`data/item-meta.json`) are generated from the public OpenDota item
constants:

```powershell
npm run items:build
```

Only `provider`, `map`, `player`, `hero`, `items` and `couriers` are requested
in the GSI config. Nothing else leaves the game.

### Goals

The Goal column is the **average player on your hero at the current minute**,
from recent public matches parsed by [OpenDota](https://www.opendota.com). It
is precomputed and shipped as `data/hero-benchmarks.json`, so the overlay makes
no network requests during a match.

```powershell
npm run bench:build                     # fetch up to 1500 matches, then rebuild
npm run bench:build -- --max 300        # smaller run
npm run bench:build -- --aggregate-only # rebuild from what is already cached
```

How it is built:

- Only real matchmaking modes (All Pick, Ranked, Captains, Single/Random Draft).
  **Turbo is excluded**, because its gold would make every goal unreachable.
  Games shorter than 15 minutes and players who abandoned are dropped.
- For each hero and minute: a 10% trimmed mean (the top and bottom 10% are cut
  so a few stomps and feeders don't skew it) of net worth, last hits, denies,
  kills, deaths and assists.
- Kills and deaths are counted from the kill and death logs up to that minute.
  The API doesn't time assists, so they are spread evenly over the game.
- Net worth comes from OpenDota's per-minute gold timeline, corrected for
  starting gold and for gold spent on consumables or lost on death.
- Only the last 60 days count, so old patches drop out. A minute needs at least
  15 games on the hero; past that point the Goal shows `-`.
- OpenDota's free tier allows about 2000 requests a day. Raw samples are cached
  in `data/cache/`, so running the build on several days keeps growing the
  sample. Set `OPENDOTA_API_KEY` to use a key.

Triangles follow the Dota+ panel:

| Row | ▲ green | ▼ red |
|---|---|---|
| LH / DN | more last hits than the goal (same last hits: more denies) | fewer |
| NW | at or above the goal | below |
| K / D / A | no triangle (Dota+ shows none either) | |

No triangles appear in the first minute, when every goal is close to zero.

### Scoreboard and dashboard

The panel hides while the scoreboard or the in-game dashboard (the Dota button
at the top left, with the match still running) is open, and comes back as soon
as you close it.

GSI can't tell: with either one open, the game still reports you as playing
and keeps sending data. The screen does tell. Both cover the game's own stat
labels (`У / С / П`, `ДК / НО`, or `K / D / A`, `LH / DN`) right next to
the panel, so the overlay checks that small strip a few times a second:

- **Learning.** In the first ~20 s of play it learns which pixels of the strip
  are the labels: bright in every frame, while the game behind them changes.
  The template is saved in `%APPDATA%\dotaplus-networth-overlay\hud-template.json`,
  so later matches use it straight away.
- **Checking.** While the labels are there, the panel shows. When most of them
  are gone (measured: 1.0 of the label pixels in normal play, 0.1 with the
  scoreboard, 0.0 with the dashboard), it hides. Two samples in a row are
  needed either way, so it reacts within about 0.3 s and a single odd frame
  changes nothing.
- **Privacy.** Only that strip, about 80×55 pixels, is read, only while Dota
  is in front, and it never leaves the PC.
- **Fail-safe.** Until the labels are learned, or if the screen can't be read,
  the panel just shows as before. If the labels stop matching for a few
  minutes (you moved the panel, changed the HUD size or language), it learns
  them again. *Relearn scoreboard check* in the tray does that on demand.

The panel can't go *under* the scoreboard instead: Dota draws the scoreboard
inside its own window, so there is no window to place the panel behind. Hiding
is the only option.

---

## Troubleshooting

### Nothing appears in game

1. Is the overlay running? Look for the gold coin in the tray.
2. Right-click it → *Set up Dota 2...*. The notification says where the
   config is, or asks for the Dota 2 folder if it can't find it.
3. **Restart Dota 2**: the config is read only at launch.
4. Is Dota in **Borderless Windowed**?
5. Check the log. The installed app writes it to
   `%APPDATA%\dotaplus-networth-overlay\logs\overlay.log`, `npm start` to
   `logs\overlay.log` in the project folder:
   ```powershell
   Get-Content "$env:APPDATA\dotaplus-networth-overlay\logs\overlay.log" -Tail 20
   ```
   You should see `Listening for Dota 2 GSI on http://127.0.0.1:31234/` and
   `GSI config up to date: ...`. If the overlay never receives data, test it
   from the project folder:
   ```powershell
   Invoke-WebRequest -Uri "http://127.0.0.1:31234/" -Method POST `
     -Body (Get-Content gsi\sample-payload.json -Raw) -ContentType "application/json"
   ```
   A `Net worth:` line in the log means the app is fine and Dota isn't
   reading the config.

### The panel hides during normal play, or not under the scoreboard

The scoreboard check learned the wrong pixels, for example with the scoreboard
held open while it was learning. Use tray → *Relearn scoreboard check* and play
normally for ~20 s. `GET /status` → `hud` shows the state: `template`
(`learning n/40` or `ready`), `lastMatch` (about 1 while the labels are
visible) and `covered`. To turn the check off, set `"hideWhenHudCovered": false`.

### Nothing is received on any port

The config file may use CRLF line endings, which Dota's parser silently rejects
with no error. The overlay writes it LF-only and rewrites a damaged copy on
start, and this project forces LF via `.gitattributes`. If you edited the file
in Dota's folder by hand, restart the overlay (or run `npm run gsi:fix`), then
restart Dota 2.

### Which port is Dota actually posting to?

```powershell
npm run gsi:probe
```

Listens on every port used by an installed GSI config and reports which ones
receive data.

### Port 31234 already in use

Another GSI tool claimed it. Start the overlay on a different port; it rewrites
the config in Dota's folder to match:

```powershell
$env:GSI_PORT=31300
npm start
```

Then restart Dota 2 so it re-reads the config. Start it the same way every
time, or the next normal start switches the config back to 31234.

### Net worth differs from the scoreboard

Compare with the net worth on the in-game scoreboard. Each change the ledger
makes is logged with an `NW:` prefix (`... dropped, counted for 30 s`,
`... on the ground 30 s, taken as destroyed`, `... sold`,
`credit +706 (bought out of view)`). `GET /status` lists what is off-screen
right now (with seconds left for dropped items), whether courier data arrives
(`courierData`) and your player ID (`selfId`). Known gaps:

- A dropped item counts for the full 30 s even if it is destroyed sooner, and
  stops counting after 30 s even if it is still lying there.
- Without courier data (old GSI config, or Dota not restarted since
  installing it) dropped items keep counting until picked up.
- A dropped item picked up by an ally or enemy keeps counting for those 30 s.
- Items new in a patch need `npm run items:build`; until then they are worth 0.

---

## Packaging the installer

```powershell
npm install
npm run dist
```

This builds `dist\DotaPlus-NetWorth-Overlay-Setup-<version>.exe` (about
85 MB, most of it Electron), a one-click installer for the current user, plus
the unpacked app in `dist\win-unpacked` to try without installing. Players
need nothing else: the app carries the GSI config and installs it into Dota's
folder itself. Raise `version` in `package.json` before building a new
release, so the installer replaces the old version cleanly.

The installer isn't code-signed, so SmartScreen warns on first run until
enough people have run it. Signing needs a paid code-signing certificate.

---

## Project layout

```
main.js                          Electron main: GSI listener, window, config, tray
gsi-install.js                   Finds Dota 2 in the Steam libraries, installs the GSI config
networth.js                      Net worth ledger (courier, ground, sells, consumables, Rapier)
foreground.js                    Detects the app in front; samples the HUD strip
hudcheck.js                      Is the game's HUD covered (scoreboard, dashboard)?
benchmarks.js                    Goal lookup per hero/minute + triangle rules
preload.js                       Locked-down IPC bridge
renderer/index.html              Overlay markup (Goal column, NW row)
renderer/overlay.css             Styling and layout variables
renderer/overlay.js              Rendering + simulated preview mode
data/item-costs.json             Item -> gold cost (generated)
data/item-meta.json              Consumables and recipes (generated)
data/hero-benchmarks.json        Hero/minute averages for the Goal column (generated)
gsi/gamestate_integration_*.cfg  The file that goes into the Dota 2 folder
gsi/sample-payload.json          Fake payload for testing
assets/tray.png, assets/icon.png Tray icon and app/installer icon
scripts/install-gsi.ps1          Installs the config by hand (the app does it on start)
scripts/fix-gsi-cfg.ps1          Repairs CRLF/BOM config damage
scripts/gsi-probe.js             Diagnostic: which ports receive GSI data
scripts/build-item-costs.js      Regenerates item prices and metadata
scripts/test-networth.js         Scenario tests for the net worth ledger
scripts/test-hudcheck.js         Tests for the scoreboard check
scripts/test-gsi-install.js      Tests for finding Dota and installing the config
scripts/build-hero-benchmarks.js Collects matches from OpenDota, builds the goals
scripts/make-tray-icon.ps1       Draws the coin icon (-Size 256 -Name icon.png for the app icon)
```

### Development

Preview the styling without Dota running:

```powershell
npm run preview
```

This plays a simulated match at 20× speed against a made-up goal curve, with a
stand-in for the game's own panel, so both triangle colours and the `-`
fallback show up. Opening `renderer/index.html` directly in a browser does the
same.

Test the net worth ledger (drops, courier, sells, combines, consumables,
Rapier, other players' items, deaths...):

```powershell
npm run test:nw
```

Test the scoreboard check on synthetic frames, finding Dota and installing the
config on a fake Steam folder, or run all three suites:

```powershell
npm run test:hud
npm run test:gsi
npm test
```

Debug endpoints (localhost only):

| Endpoint | Returns |
|---|---|
| `GET /status` | window visibility, bounds, scale, payload count, current value, which app is in front, items counted off-screen, scoreboard check (`hud`), GSI config and Start with Windows (`setup`) |
| `GET /shot` | captures the window to `window.png` in the log folder |
| `GET /dump` | the last raw GSI payload |
| `GET /show`, `/hide` | force visibility |

---

## FAQ

**Does this get me VAC banned or affect anti-cheat?**
No. GSI is a documented Valve feature, the same one used by tournament
broadcasts and RGB peripherals. The app reads a local HTTP feed, plus a small
strip of the screen for the [scoreboard check](#scoreboard-and-dashboard), the
same way a screen recorder does. It never opens or touches the game process.

**Does it cause lag or packet loss?**
No. It talks to `127.0.0.1` — loopback. No packets touch your network, so it
cannot affect your ping or connection quality. Measured CPU: about 0.6% of one
core in a match, most of it the scoreboard check.

**Why isn't net worth just read from the game?**
Valve doesn't expose it in GSI while playing. See
[The one non-obvious detail](#the-one-non-obvious-detail).

**Is the Goal the same as the real Dota+ goal?**
Close, but not identical. Dota+ compares you with players on the same hero *in
your skill bracket*. GSI doesn't expose your rank, so the goal here is the
average across all public parsed matches on that hero, which is roughly the
mid-ranked player. Matches that get parsed lean slightly towards engaged
players. Late minutes come only from long games, so treat goals past about 40
minutes loosely.

**Does it work on Linux or macOS?**
Untested. The scripts are PowerShell and Windows-specific. The Electron app
itself should run on X11 Linux, but overlay-on-top behaviour is not verified.

---

## Disclaimer

Not affiliated with, endorsed by, or associated with Valve Corporation. Dota 2
and Dota Plus are trademarks of Valve Corporation. Game data comes only from
Valve's public Game State Integration feature. Some tournaments restrict third-party overlays — check
the rules of any event you enter.

## License

[MIT](LICENSE)
