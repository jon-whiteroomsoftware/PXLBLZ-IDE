# Pixelblaze device behaviour notes

Firmware behaviours proven on hardware that shape how PXLBLZ talks to a
Controller. Each is here because it produced a long debugging detour at least
once: the failure modes are silent, so the device looks healthy while the feature
looks broken.

## Device-name writes need read-back confirmation

The configured Controller name is written over the WebSocket as
`{"name":"Road case"}`. Firmware sends no acknowledgement for the write. A
subsequent `getConfig` settings packet reports the applied top-level `name`, and
the setting survives a controller reboot.

PXLBLZ therefore treats send completion as insufficient. It reads config back
on the same live connection and updates the Controller profile only after the
exact requested name is reported. An offline profile cannot be renamed, and a
failed or unconfirmed write leaves the last device-authoritative name intact.

## A pushed map must match pixelCount exactly

A pushed pixel map must contain exactly `pixelCount` coordinates. The firmware
silently accepts a mismatched map — `putPixelMap` and `savePixelMap` both report
success — and then drops it. Pixels never rearrange and no error is raised. The
reference client confirms the rule from the other direction by hard-erroring on
read-back: "Map does not match pixelCount; re-save map and try again."

Two consequences for this IDE:

- Baked map points are sized to the **preview** count (`activePixelCount`), which
  has no relationship to the device's wired count, so a naive push usually
  no-ops. `resolveMapPushPoints` in `src/engine/mapPush.ts` re-bakes the map
  source at the device count first, mirroring the reference client calling the
  map function with `getPixelCount()`.
- A map function that hard-codes its point count — ignoring its `pixelCount`
  argument and always returning, say, 16 positions — cannot conform. That needs
  the coupled `setPixelCount` remedy, which is not built.

`setPixelCount` does exist on the wire as `{"pixelCount": N, "save": true}`.

Map **read-back** is a plain HTTP `GET` of `/pixelmap.dat`, not a WebSocket
message; there is no WS "get map" and the `getConfig` packet carries no map
information. The blob header is three little-endian `uint32`s —
`[formatVersion, numDimensions, bodyBytes]` — and
`numPixels = bodyBytes / numDimensions / formatVersion`.

## Beyond the installed map, render2D still runs with x = index / pixelCount and y = 0.5

Raising `pixelCount` above the installed map's point count does not stop the
firmware from calling `render2D`, and it does not drop the map for the
pixels the map covers. Measured on the bench pb32 (firmware 3.67, 256-point
16x16 map) with a run-only probe that exported the coordinates seen at fixed
indices and counted renderer calls (#924, 2026-09-01):

| pixelCount | render2D calls | pixel 10 | pixel 300 | pixel 1,500 |
| ---: | ---: | --- | --- | --- |
| 256 | 256 | map (0.999985, 0.333328) | not rendered | not rendered |
| 500 | 500 | map (0.999985, 0.333328) | (0.599991, 0.5) | not rendered |
| 2,000 | 2,000 | map (0.999985, 0.333328) | (0.149994, 0.5) | (0.75, 0.5) |

Pixels inside the map keep their map coordinates; pixels beyond it receive
`x = index / pixelCount` and `y = 0.5`, and `render` (1D) is never called
when `render2D` is exported.

Consequence for the hardware ladders: every measurement above 256 px on the
bench panel (#531, #555, wave 2-5 ladders) feeds coordinate-routed Shows a
half-map — pixels 256 and up sit on the horizontal centre line and route by
`x` alone. Index-routed and single-zone fixtures are unaffected; for
coordinate-routed fixtures the rows above 256 px measure a different zone
mix than a matching map would, and are labelled as such.

## Reducing pixel count leaves the tail lit

Reducing the Controller's pixel count leaves every LED beyond the new count
frozen at its last colour. WS2812s hold their last value until re-clocked, and
the device only clocks `pixelCount` LEDs.

Proven on hardware by hooking `WebSocket.prototype.send` on the device's own web
UI:

- The canonical Pixelblaze UI does **not** clear the tail on a count reduction.
- Pushing a smaller map does **not** clear it either.
- The device UI sends `pixelCount` and map writes over **HTTP**, not WebSocket;
  only `ping` and `sendUpdates` cross the WS. The firmware accepts a single WS
  client, so a second `new WebSocket` is refused.
- There is no per-pixel wire command.

The only approach that works is blackout-then-shrink, implemented in
`src/engine/applyControllerPixelCount.ts`: set brightness to 0, wait roughly
400 ms so one full-length black frame is clocked out, write the new count, then
restore brightness. Brightness comes from `getConfig()`; if it cannot be read,
skip the blackout and just write the count rather than stranding the strip dark.
Only do this on a genuine reduction.

How soon `getConfig().pixelCount` reports a saved write (bench pb32, firmware
3.67, 2026-08-17, #876): a raise is reported by the very next read; a reduction
is reported about 200 ms after the blackout-then-shrink sequence resolves.
Nothing lags for seconds. The panel therefore treats the device's own report of
the written count as the acknowledgement that refreshes durable profile
metadata; a write the firmware silently drops never gets that report and never
refreshes anything.

Two things about switching Patterns are worth knowing (#877): the first
`getConfig` after `{"activeProgramId": ...}` can still name the previous
Pattern while the new one loads, so activation is confirmed over a short window
of reads rather than a single one; and stopping the sequencer and switching in
the same breath confirmed cleanly on the bench.

## Live control values are drifted variables, not positions

The firmware's live `activeProgram.controls` (from `getConfig`) reports each
control's bound **variable** value, not its 0..1 UI position. A Pattern that
binds a slider to an exported variable the render loop also mutates — an
accumulator, for instance — reports wildly out-of-range values. Measured on
hardware: `sliderOctaves` at 2.37e+21, `sliderGlow` at -1.55e-15, colour-picker
triplets all above 1.

The stored fallback does not rescue it either: `getControls(activeProgramId)`
returns an empty object for a **run-only** program, one pushed to run rather than
saved to flash. So for a run-only Pattern there is no clean source for real
slider positions — neither live nor stored.

A **saved** Pattern whose controls were never adjusted behaves the same way
(measured on the bench pb32, firmware 3.67, 2026-08-17, #873): its stored
`getControls` is `{}`, and right after activation — and on every later read —
the live map reports uninitialized values for every control (`sliderSpeed:
-1.694739e+38`, `sliderThickness: -2.13e-14`, `sliderBrightness: -1.51e+26`)
while the exported variables hold the Pattern's own defaults (`speed 0.20`,
`zoom 0.33`, `thickness 0.44`, `brightness 0.65`). The slider handlers were
never invoked, so nothing links the two. A live `setControls` write reads back
exactly (`sliderSpeed: 0.77`) and the bound variable follows it. The panel
therefore shows such controls as unset until the user moves them; the exported
variables in the watched list are the only truthful numbers, and they are not
slider positions.

The IDE treats any slider value outside a finite 0..1 as *unset* rather than
trying to repair it, because the true value is genuinely unknowable until the
user sets one. That surfaces through `DeckSlider`, which accepts
`value: number | null`; `null` renders an indeterminate state — a hollow accent
ring on an empty track with a dash readout whose hover text explains the state,
and an `aria-valuetext` of "not set" so assistive tech does not announce the
range input's midpoint as a value (#873) — and stays **draggable**, since
dragging is how the control gets its first real value. The custom thumb styling
lives in `.deck-slider-unset`. An earlier attempt that dimmed and disabled the
control was rejected: the unset state has to look interactive.

On the bench pb32 with firmware 3.70, a freshly saved Pattern with five
recording slider handlers returned an empty stored map and zero calls to
all five handlers. This held after activating the saved Pattern, pushing its
bytecode under the same id, and opening the Controller's web UI. The live map
included zeros and values above one. In the web UI, four untouched thumbs
appeared at the right edge and one at the left. A thumb at either edge can
therefore coexist with a handler that has never received a value. Dragging the
sliders invoked the handlers and the web UI saved the resulting values.
[#1273](https://github.com/jon-whiteroomsoftware/PXLBLZ-IDE/issues/1273)

The same firmware showed `slider__pxlblz_slowmo_speed` as “Pxlblz Slowmo
Speed”, `sliderSlowMo` as “Slow Mo”, and `sliderPxlblzSlowMo` as “Pxlblz
Slow Mo”. `sliderDreamy` and `sliderPxlblzDreamy` appeared as “Dreamy”
and “Pxlblz Dreamy”. [#1273](https://github.com/jon-whiteroomsoftware/PXLBLZ-IDE/issues/1273)

## Firmware 3.69 can compile a one-step clock literal to zero

On Bike Lights running 3.69, the firmware compiler produced identical bytecode
for `0.0000152587890625` (2^-16, one 16.16 step) and `0`. Slow-mo used that
literal to advance its clock, so Patterns driven by `time()` could freeze
while those driven by `delta` kept moving. Import provenance and the installed
3D map did not cause the freeze.

The delivered Wrapper now scales elapsed milliseconds with two divisions by
`256` and carries fractional milliseconds between live frames. Fixed steps
still advance 16 ms each. Bypass reads native `time()` again, even after
fixed-step playback and while Dreamy is active. This does not require a
firmware update. See [#1294](https://github.com/jon-whiteroomsoftware/PXLBLZ-IDE/issues/1294)
and the [Primer's 3.67 literal-parsing note](Pixelblaze%20Ecosystem%20Primer.md#5-numbers-are-1616-fixed-point).

## Saved slider values survive an in-place Pattern rewrite

On the bench pb32 with firmware 3.70, overwriting an inactive saved Pattern
under the same id preserved its stored controls with identical bytes and
with changed bytecode. Removing a slider export kept its old entry in the
stored map. Activating that version applied the surviving slider's value
and left the newly added slider's handler uncalled. Restoring the removed
export under its original name applied its old value again. A fresh
connection and a switch away and back confirmed the result through both a raw
protocol Save and the IDE's nonactivating Save transport. Power-cycle survival
remains unmeasured. [#1273](https://github.com/jon-whiteroomsoftware/PXLBLZ-IDE/issues/1273)

## Saved Pattern selection, deletion, and sequencer fields

The saved-Pattern protocol uses two fire-and-forget JSON commands:

- `{"activeProgramId": id, "save": bool}` selects an existing saved Pattern.
  `save: true` persists that selection as the Pattern used after reboot; it does
  not save Pattern bytes, which already exist on the Controller.
- `{"deleteProgram": id}` removes one saved Pattern. The command has no
  acknowledgement, so PXLBLZ re-lists the complete inventory before treating a
  deletion as confirmed. Back-to-back deletes on one socket are applied in
  order before a following `listPrograms` answers: on 2026-11-23 the test Controller at
  192.168.8.161 took 20 sends in under 1 ms, then answered the next list in
  2.8 s with all 20 gone, and a list 3 s later agreed. Bulk delete therefore
  confirms a whole batch with one final read (#1266). The same 20 deletes
  through the per-delete check (list, getConfig, send, list) took 24.6 s.
  Back-to-back `putSourceCode` uploads are not safe the same way: 20 sent
  without pause left the next list unanswered for 15 s and two uploads missing.
  PXLBLZ's Save lists before every upload, which paces it; see the next section.

## A saved-Pattern upload holds JSON replies until its flash write ends

Measured on 2026-11-23 on the test Controller at 192.168.8.161, freshly
rebooted, with two saved Patterns (#1268; raw runs in the issue).

- The Controller acks every 1280-byte `putSourceCode` chunk except the last.
  The last chunk is answered by `{"saveProgramSourceFile": true}` once the
  write ends.
- The write time grows with the upload: about 1.6-2.0 s for an 11.5 KB PBP,
  4.0 s for 48 KB and 7.9 s for 109 KB.
- During the write, pings are still acked and the fps frame still arrives
  about once a second. The longest inbound gap across 75 probe uploads was
  1.17 s, and 139 Saves through the production provider never tripped its
  4000 ms liveness watchdog.
- JSON requests (`listPrograms`, `getConfig`) are answered only after the
  write ends. A list sent right after an 11.5 KB upload took about 2.1 s. A
  list sent 3 s after a 109 KB upload timed out at the IDE's 5000 ms request
  timeout, and the retry succeeded.
- The compiler download (`/index.html.gz`) took 1.5-2.0 s idle and 3.1-8.6 s
  while a write was in flight.
- Twenty uploads, each preceded by a list, read back complete, both
  fire-and-forget and completion-paced. So did 100 IDE-path reconciliation
  Saves in five cycles, with no drift in Save time.

The download measurements above predate the Helper 1.0.3 compiler cache
(#1295). The first compile on a live socket still downloads the web UI.
Subsequent compiles can reuse the extracted compiler for the same Controller
and reported firmware version. This does not change the flash-write protocol.

On 2026-11-24, the same Controller (pb32, firmware 3.70) returned
`{"ack":1,"saveProgramSourceFile":false}` when two enabled Helper 1.0.2
copies sent identical `putSourceCode` frames over separate sockets. With one
Helper, Studio Save returned `true`, activated the Saved Pattern, and read
back a byte-matched PBP. [#1271](https://github.com/jon-whiteroomsoftware/PXLBLZ-IDE/issues/1271)

## An active Pattern id can report a VM fault

On 2026-11-26, the compiler served by the bench pb32 on firmware 3.70 emitted
bytecode for a Pattern whose array required 10,241 words including its header.
Run reported the requested active id and `vmerr: 6` (array index out of bounds),
then FPS reached zero.
The Controller still answered configuration and program-list reads.

Saving the same bytecode under a separate id returned
`saveProgramSourceFile: true` and listed the new saved Pattern. The running
id stayed on the Run attempt. A Save acknowledgement confirms storage.
Runtime failures surface separately in the status frame as `vmerr`, which
PXLBLZ exposes as a `vm-error` event.
[#1273](https://github.com/jon-whiteroomsoftware/PXLBLZ-IDE/issues/1273)

## A slow-rendering Pattern slows config replies, and a 1 Hz poll can wedge the socket

Measured on 2026-11-23 on the test Controller at 192.168.8.161 (pb32, firmware
3.70, 256 pixels), with a throwaway load Pattern that spins in `render()` (#1268;
raw runs in the issue).

- A `beforeRender` that runs longer than about 360 ms is aborted: the stats
  frame reports `vmerr: 7` and fps stays near 2.8 however much more work is
  added. Load spread across per-pixel `render()` calls is not aborted, and
  reached 4.9, 1.0 and 0.39 fps.
- Pings are still acked during a slow frame. The longest inbound gap was
  0.8 s at 4.9 fps and 2.0 s at 1.0 fps, under the IDE's 4000 ms watchdog.
  At 1 fps the stats frame arrives once per rendered frame.
- `getConfig` takes about one frame: 40 ms at 118 fps, 100 ms at 4.9 fps,
  930 ms at 1.0 fps. `listPrograms` stayed near 390 ms. Activation (setCode
  until `getConfig` reports the new id) took 2.3 s at 4.9 fps and 5.7-7.8 s at
  1.0 fps. A Save's flash write was unchanged by load (1.3-1.6 s for 7.7 KB).
- At 1.0 fps, 10 activating Saves, a 20-upload burst and 20 reconciliation
  Saves all read back complete. The same 10 editor Saves with the open panel's
  poll added (`getConfig` and `getVars` every second) did not: the first Save
  took 21 s, every later `listPrograms` timed out, 9 of 10 Saves failed, and
  then the Controller's WebSocket server refused every new connection
  (ECONNRESET at once) for at least 9 minutes while HTTP still answered.
  A second client (a PXLBLZ tab) was connected to the Controller during
  that run, and only a power cycle cleared it.
- With no other client, the poll alone is harmless at full frame rate: 226
  polls over 215 s at 118 fps, none failed, `getConfig` at most 406 ms,
  `listPrograms` at most 456 ms. At 1.0 fps the poll alone still overloads
  the Controller: 12 of 25 polls had a reply time out (5000 ms), the first
  editor Save took 19 s, and its read-back `listPrograms` timed out. Once the
  poll stopped, the same socket answered a list within 4.3 s, and the list
  and active Pattern restored with no power cycle. So each unanswered
  request still costs a frame, and a poll that does not wait for its replies
  outruns a slow Controller.
- At 0.39 fps without the poll, 5 Saves each completed their flash write in
  1.4-1.6 s and read back. The inbound gap reached 2.5 s, still under 4000 ms.

[ElectroMage's WebSockets API documentation](https://electromage.com/docs/websockets-api)
describes active-Pattern changes as persisted across a restart, without documenting
the activation `save` flag. The explicit `save: false` exception is supported by
the bounded pb32/3.70 observation below.

The sequencer packet that carries `activeProgram` can also carry top-level
`sequencerMode` (`0` off, `1` shuffle, `2` playlist) and `runSequencer`. These
fields are passive device state; a packet that omits them does not prove the
sequencer changed mode.

Firmware 3.67's behavior when the deleted Pattern is active remains unobserved.
PXLBLZ does not depend on that undefined behavior: every user-facing delete
action is disabled for the running row. On firmware 3.67, the namespaced
hardware probe confirmed run-only activation, restoration of the prior running
Pattern, inactive deletion, and exact preservation of every unrelated saved
Pattern. Delete-active remains unobserved. That automated probe did not test
post-reboot behavior or change boot selection.

On 2026-10-25 (final read 2026-10-26 00:38:53 UTC), the transient-activation
prerequisite passed on one pb32 running firmware 3.70. After Jon reported the
first physical cycle, device reads received startup A, WavyBands
(`pxb9zpbqKGMAbtw7J`). Existing B, LineDancer2D (`pxbv7m8o5uYLzHZHB`), was
activated with exactly
`{"activeProgramId":"pxbv7m8o5uYLzHZHB","save":false}`. After Jon separately
reported the second physical cycle, the direct device read at the timestamp
above received A again, without a restoration write. The complete projected
config, all 16 saved id/name pairs and the exact 1,036 installed-map bytes
matched baseline. Sequencing was off, brightness was 0.041209 and pixel count
was 256; the socket was closed. Jon supplied the physical-action reports;
the reads establish received state, not agent-observed power or visible LEDs.
This is a bounded firmware observation, not universal firmware behavior or
built-product proof. [Primary evidence: #1223](https://github.com/jon-whiteroomsoftware/PXLBLZ-IDE/issues/1223#issuecomment-6405661771).

Built panel pick B followed by a Jon-performed cycle returning A, built profile
Run C followed by a cycle returning A, and Save followed by observing which
Pattern runs after a cycle remain unproved. The activation-only slice does not
authorize those physical operations.

## The saved-pattern preview JPEG is a 1D waterfall

The PBP preview JPEG is a fixed **100×150** image, not a snapshot of the 2D grid
render. Verified by pulling every preview off the bench device: all exactly
100×150, between roughly 3.5 and 9 KB.

- **Width is 100 columns** — a fixed 100-pixel 1D *strip*, one column per LED
  index. It is not the device pixel count; a 16×16 = 256 matrix still previews
  100 wide.
- **Height is 150 rows** — 150 successive frame iterations, time flowing top to
  bottom.
- **Higher-dimension Patterns** are fed strip coordinates, with X varying across
  the 100 pixels and the missing axes supplied as a constant.

Our implementation lives in `src/engine/previewThumbnail.ts`, which builds a
synthetic 100-pixel 1D strip and then applies the **same firmware-compatible
renderer policy as the live preview**: `selectRenderCompatibility` picks the
compatible exported render function, and missing Y/Z are **centred at 0.5**, not
pinned to 0. Do not reach for `render3D` directly on the assumption that a
fallback chain will cascade — `loadPattern` leaves absent render slots as no-ops,
so dispatching to a function the Pattern does not export renders black.

Over the wire, `{"getPreviewImg": id}` returns binary packets of type `04`, framed
as `[type, flags, ...payload]` with bit 1 marking first and bit 4 marking last.
The reassembled payload is a 17-character id followed by raw JPEG bytes.
`listPrograms` returns binary type `07` whose payload is `id\tname\n` lines.

## Cloud discovery endpoint

`GET https://discover.electromage.com/discover` takes no parameters and matches
devices by the caller's public IP server-side. It returns a JSON array of
controller objects:

```json
[{
  "arch": "esp32", "boardType": "pb32", "version": "3.67",
  "id": "pixelblaze_pb32_3cd4ee549434",
  "ip": "73.83.29.50",
  "localIp": "192.168.8.224",
  "name": "Burner bag",
  "createdAt": "2026-06-05T02:25:54.201Z",
  "timeZone": "America/Los_Angeles"
}]
```

Use `localIp` to connect, `name` as the candidate label, and `id` as a stable
de-duplication and binding key. Note that `ip` is the public WAN address the
server matched on, not something to connect to.

**This is the only discovery path available to the extension.** The LAN UDP
beacon on port 1889 used by both reference clients cannot be reached from MV3:
`chrome.sockets.udp` is a deprecated Chrome Apps API and MV3 has no raw UDP or
TCP at all, only fetch, WebSocket, and WebRTC. The cloud endpoint sends no CORS
header so the page itself cannot read it, but the extension service worker with
host permissions bypasses CORS — the same mechanism used for `/pixelmap.dat`
read-back.

Manual IP entry remains the universal fallback. Discovery needs network discovery
enabled on the device, requires the device and browser host to share a public IP,
and fails in AP mode, on isolated VLANs, or when the service is down.
