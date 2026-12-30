# Danger Dungeon ⚔️🛡️

A one-minute first-person dungeon gauntlet for [Minit Games](https://minit.studio),
built with the [PlayCanvas](https://playcanvas.com) engine, Vite and the official
[`@minit-games/sdk`](https://www.npmjs.com/package/@minit-games/sdk).

Stand in a torch-lit fantasy corridor with a shield floating at your left
(seen from behind: plain back plate, leather grip and arm strap) and a sword at
your right. Three monsters come at you one after another, drawn from
seven with the post's **seed**. Each monster decides between two moves with
the seeded RNG — 50% an attack, 50% a distraction, never the same more than
three times in a row:

- **Blue shield button pulses + monster leans back + lunges** → tap the blue
  **shield** button to block. A blocked lunge empowers your next sword hit
  (+50% damage).
- **Red sword button pulses + monster looks around, distracted** → tap the red
  **sword** button for an opening strike (+50% damage). Stacked with the block
  bonus that is **double damage** (10 → 15 → 20 per hit).

The monster itself is never tinted during an attack or an opening — the blue /
red hint lives on the buttons (plus their sound cues).
- Sword hits always land, even in idle or while the monster is attacking — they
  just deal less than a well-timed opening strike.
- If a lunge gets through, you are knocked back, the screen flashes red and you
  lose **3 seconds**. Each monster has 120 health; after each falls a
  "Level Up!" flashes and the next enters. The third wears a golden crown.

The only feedback messages are a green "Hit", a green "Block", a red "Ouch!"
and the green "Level Up!" (which takes priority — nothing else shows while it
is up). No score and no timer are shown while playing.

The run ends when all three monsters fall or at the 90 second hard stop. The
final score depends only on the clear time: **100 points at 90 s**, rising
geometrically (×10 per 20 s saved) to **100,000 at 30 s**, clamped. The tuning
keeps a clean run around 55–70 s (a perfect reactions-only run is ~56–72 s,
an all-out blocking speedrun ~39–40 s), so nothing can finish under 35 s and
the 30 s ceiling stays out of reach.

```bash
npm install
npm run dev        # local dev server
npm run gen:music  # re-synthesise src/assets/music.js
npm run package    # build, verify offline + audio, write dist/danger-dungeon.zip
```

Upload `dist/danger-dungeon.zip` at [minit.studio](https://minit.studio).
Everything in `tools/` needs Node 22+ and a Chromium-based browser (Chrome or
Edge; set `CHROME` to override). On Windows use `cmd` or `node tools/package.mjs`
directly if PowerShell blocks `npm.ps1`.

## Config (per post)

Declared in `public/meta.json`, read with `getConfigValue` (always strings):

| Key | Type | Default | Effect |
| --- | --- | --- | --- |
| `seed` | number, 0–999999 | `1` | Picks which three of the seven monsters appear (and cosmetic scene randomness) |
| `sound` | boolean | `true` | Synthesised sound effects |
| `music` | boolean | `true` | Background music loop |

```
http://localhost:5173/?seed=7&sound=false
```

`?tutorial=1` / `?tutorial=0` force the first-time tutorial overlay on or off
(`?hasPlayedGame=true` simulates a returning player).

## Layout

```
index.html                 page shell, HUD markup + CSS, Minit audio repair
src/main.js                SDK lifecycle, fight logic, scoring, tutorial, input
src/scene.js               PlayCanvas scene: corridor, monsters, viewmodels, FX
src/audio.js               AudioContext, inlined music loop, synthesised SFX
src/hud.js                 monster health bar, buttons, damage flash
src/models.js              unpack the Blender-exported meshes into PlayCanvas
src/assets/models.js       generated low-poly vertex-painted mesh data
src/assets/music.js        generated music loop (mu-law base64)
blender/build_models.py    Blender generator: geometry, vertex paint, export
blender/render_preview.py  quick unlit contact sheets of the generated models
blender/danger-dungeon.blend  saved result of running build_models.py
tools/gen-music.mjs        composes "Corridor of Bones" and writes music.js
tools/                     build, validation, offline + audio gates
public/meta.json           title, controls, logic, description, config
```

## Models & rendering

Every model — the seven monsters, the shield and sword, the crown, the
corridor, props and torches — is generated in **Blender** by
`blender/build_models.py` out of low-poly primitives (PS1/N64 flavoured) and
**painted with vertex colours**: light shades on top, dark shades on the bottom
and a smooth gradient in between, with a per-face shading term. The script
saves `blender/danger-dungeon.blend` and writes `src/assets/models.js`
(base64-packed int16 positions + RGB corner colours).

The game renders every mesh **unlit** (`useLighting = false`, vertex colours
drive `emissive`). There are no lights and no shadows anywhere — the paint is
the lighting. Torch glow is painted into the wall and floor vertex colours; the
only runtime tint on a monster is a brief neutral white flash when a sword hit
lands (and while it falls). Attack / opening cues are not painted on monsters:
they are the pulsing blue / red rings on the HUD buttons plus sound cues.

Music and all sound effects are original and synthesised in code — nothing is
downloaded or fetched at runtime; assets are bundled.

## The three SDK calls that matter

| Call | When | Where |
| --- | --- | --- |
| `initializeSDK()` | once, at startup | `src/main.js` |
| `loadingDone()` | first interactive frame is on screen | update handler in `src/main.js` |
| `reportResult(score, { flavorText, userData })` | once, when the run ends | `finish()` in `src/main.js` |

The first-time tutorial uses the SDK overlay (`shouldShowTutorial()` +
`createTutorialOverlay`) with a pointing finger and highlight ring on the
shield button the first time it pulses blue, and on the sword button the first
time it pulses red — no dialog or text box. Returning players never see it.

## Platform notes

The template's rules still hold: pinned viewport meta (`maximum-scale=1,
user-scalable=no`), no `metaTags: true`, relative asset paths, no network, no
`crossorigin`, touch-only input via pointer events, and the inline audio repair
at the top of `index.html`. `npm run package` runs the pre-flight metadata
check, the offline request check and the audio-gate check before zipping.
