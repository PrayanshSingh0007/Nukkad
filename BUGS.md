# Nukkad — BUGS

Running bug log. Fix order: **crash → wrong behaviour → performance → cosmetic**.

Template:

```
### B-000 short title
- Type: crash | wrong behaviour | performance | cosmetic
- Status: open | fixing | fixed (commit) | won't fix in v1
- Found: date, device/browser
- Steps to reproduce:
  1.
- Expected / actual:
- Notes:
```

## Open

### B-031 Two 502 errors in the console on each load (dev only)
- Type: noise (dev only)
- Status: open, harmless
- Notes: the Vite proxy logs `ECONNREFUSED 127.0.0.1:8787` for old `/api/rooms/<id>` requests while the dev server restarts after file edits. The game itself loads fine.

### B-001 Towers, domes and other special roofs are drawn as plain blocks
- Type: cosmetic
- Status: open (known v1 limit: flat roofs only)
- Found: 2026-11-10, laptop, built-in browser
- Steps to reproduce:
  1. Open `/debug.html?lat=48.8584&lng=2.2945`
  2. Look at the tall landmark in the middle.
- Expected / actual: a tapering lattice tower / a stack of big boxes with windows.
- Notes: the map describes such shapes with roof types we do not build yet. Normal buildings are fine.

### B-002 Faint lighter patches on lakes
- Type: cosmetic
- Status: open
- Found: 2026-11-10, laptop
- Steps to reproduce:
  1. Open `/debug.html` (test area) and fly to the lake at the east edge.
- Expected / actual: one even water colour / slightly lighter bands near the shore and near the path.
- Notes: the ground is not lowered close to roads, so it touches the water sheet there. Reads as ripples. Fix idea: match the painted ground colour to the lit water colour, or cut the water mesh along the ground grid.

### B-003 Edges of parks and pitches are soft when seen from very close
- Type: cosmetic
- Status: open
- Found: 2026-11-10, laptop
- Steps to reproduce:
  1. Fly down to ground level at the edge of a park.
- Expected / actual: a crisp edge / a blurry edge about 1 m wide.
- Notes: ground colours live in one 1024 × 1024 picture for the whole area (1.2 m per pixel). Cheap and fast; to be judged again in third-person view (Phase 2) and in Phase 5.

### B-004 The game download is bigger than the budget (physics engine)
- Type: performance
- Status: partly fixed in Phase 3 (1.75 MB → 1.44 MB zipped by loading the WASM as its own file). Still 0.24 MB over: the physics WASM alone is 1.17 MB. Options later: Brotli on the host (≈ 1.0 MB for the WASM), or a lighter physics setup.
- Found: 2026-11-11, production build
- Steps to reproduce:
  1. `npm run build` and read the size of `main-*.js`.
- Expected / actual: ≤ 1,200 KB zipped for all code / 1,745 KB, of which ≈ 1,650 KB is the Rapier physics engine.
- Notes: my plan estimated Rapier at ≈ 700 KB; the real WASM is 3.1 MB (1,170 KB zipped) and the "compat" package embeds it as text, which adds another ≈ 480 KB. Fix: load the WASM as its own file and in its own chunk. Even then the total will be ≈ 1.4 MB — still above the budget, to be re-judged with real loading times on the phone.

### B-005 Rooms disappear when the server restarts
- Type: wrong behaviour
- Status: FIXED 2026-11-13 — rooms (id + place + times only) are saved to `.cache/rooms/rooms.json` in development and to MongoDB collection `rooms` when MONGODB_URI is set (TTL 24 h after the room empties), and restored at start. Verified: room created, server killed and restarted, `GET /api/rooms/:id` still answers. The MongoDB version is written but untested (no MongoDB locally).
- Found: 2026-11-12, dev server restarted by a code change
- Steps to reproduce:
  1. Start a Nukkad, copy the link. 2. Restart the server. 3. Open the link.
- Expected / actual: you join the room / "This invite link has expired or is wrong."
- Notes: live positions are fine to lose; the room id + place must survive restarts.

### B-033 Two dev servers in one folder crash each other's room saves
- Type: crash (development only)
- Status: OPEN
- Found: 2026-11-24, running a second dev copy on ports 5174/8788 while another session used 5173/8787
- Steps to reproduce:
  1. Start `npm run dev:http`. 2. In the same folder start a second server with `PORT=8788 npm run dev -w @nukkad/server`. 3. Join rooms on both.
- Expected / actual: both keep running / one dies with `ENOENT … rename '.cache/rooms/rooms.json.tmp'` (both write the same temp file, and one renames it away first).
- Notes: fix by giving each save its own temp name (e.g. add the process id), or a `NUKKAD_CACHE_DIR` per server. Until then, run only one dev server per folder.

### B-034 Buildings on a slope look too short from the uphill side
- Type: cosmetic
- Status: fixed (2026-12-03)
- Found: 2026-11-25, laptop, built-in browser
- Steps to reproduce:
  1. Go to GEAR Innovative International School and look at it from the road (north).
- Expected / actual: a 4-floor school / about 2 floors show; the rest is under the ground.
- Notes: `appendBuilding` stands every building on the lowest ground under its outline and buries the uphill side (6.5 m at GEAR). Fixed: `addFloorsForSlope` (worldgen `buildings/slope.ts`, run in `prepareWorld` before the mesh, doors and props) adds the storeys a slope uncovers to homes, flats, offices, schools and other civic buildings (at most half as many again); factories, sheds, malls and temples are left cut into the slope. Doors now count only the floors above their own ground (`Door.floors`) and carry the storey height (`Door.storey`), so walk-in insides fit under the roof on any slope. Checked in game: GEAR (4 floors from the road), a 4-floor block on a 15 % slope from its street and inside it (lift, stairs to the roof).

## Fixed

### B-035 The player's arm stretched up into the sky after rain stopped
- Type: wrong behaviour (visual)
- Status: fixed (2026-12-04)
- Found: 2026-12-04, laptop, built-in browser
- Steps to reproduce:
  1. Open with `?rain=1` so the umbrella opens. 2. From the console set `nukkad.rainOverride = 0; nukkad.rain = 0` (rain off at once).
- Expected / actual: the umbrella closes and the arm drops / the right arm stays reaching up, stretched metres long.
- Notes: the standing and walking clips don't move the forearm, so the bend the umbrella hold put in it by IK was never undone, and the arm stayed bent and twisted after the umbrella closed (the same could happen after a basketball shot or getting off a vehicle). Fix: every person's arm and leg bones go back to their rest pose each frame before the clip plays (`RocketboxPerson.restPose`), so IK always starts fresh. Checked in game: hand at the umbrella handle in rain, back by the side when the rain stopped.

### B-032 Realistic people glided forward and snapped back every step
- Type: looks wrong
- Status: fixed 2026-11-22
- Notes: the Rocketbox walk, jog and sprint clips carry the root bone forward (1.2, 2.1 and 3.5 m per cycle), and the looping clip snapped it back. So walkers and your own character drifted up to 1.2 m ahead of where they stood and jumped back every cycle. `walkInPlace` in `rocketbox.ts` now takes the straight-line travel out of `Bip01.position` at load (keeping the bob and sway), and uses the measured travel ÷ cycle length as each clip's real speed for matching the feet. Found because an umbrella hand-hold landed behind a walker. Checked: hips stay within 3 cm of the walker's position over a whole cycle.

### B-030 Water tanks floating in the air
- Type: looks wrong
- Status: fixed 2026-11-20
- Notes: roof tanks (street-life props) were drawn within 140 m whether or not their buildings had streamed in, so after a teleport or a fast drive they hung in the air. Tanks are now shown only over chunks that are on screen (`Streamer.hasChunkAt` → `StreetLifeView.roofReady`), and street life refreshes when chunks arrive, at most twice a second. Checked: 2 tanks right after a 420 m teleport (none floating), 36 once the buildings arrived.


### B-F03 After "Start a Nukkad" the invite screen covered the running game
- Type: wrong behaviour
- Status: fixed 2026-11-12 (Phase 5)
- Notes: the page re-read the new /r/<id> address and re-opened the invite screen; clicking Join there would have started a second game. Now the address is read once.

### B-F04 Stress bots reported false "too fast" rejections
- Type: wrong behaviour (test tool + server)
- Status: fixed 2026-11-12 (Phase 4)
- Notes: Node timers reordered the bots' messages (real TCP never does); also the server measured speed from the last *rejected* update. Bots now send in order, the server measures from the last accepted update, and the state burst allowance is 60 (catch-up after stalls).

### B-F01 A browser could reuse a cached pack of an old format after an update
- Type: wrong behaviour
- Status: fixed 2026-11-10 (Phase 1)
- Notes: found while changing the pack format; the page showed "saved by a different version". The pack version is now part of the request address (`&v=2`) and errors are sent with `no-store`. Test: `app.test.ts`.

### B-F02 `npm run dev` started the server on the web page's port in some tools
- Type: crash (dev only)
- Status: fixed 2026-11-10 (Phase 1)
- Notes: a tool had set `PORT=5173` for the whole command. The dev script now always gives the server port 8787 (or `NUKKAD_SERVER_PORT`), and the server exits loudly if it cannot listen.
