# Show workflows (fork additions)

Composite tools for the work that needed workarounds on onPC 2.5.1 (December 2026).
Each one calls the structured tools step by step through the tool registry (`src/registry.ts`), so every step has that
tool's own checks and read-back, and the result lists each step's own result. A failed step stops the rest; nothing is
retried. The composite tool does not hold the mutation lock between its steps (the lock is not reentrant), so another
client's mutation could run between two steps: run them with `exclusive: true` and nobody else at the console.

## gma3_store_look_preset

One preset (typically an All preset `21.n`) holding a whole look over many groups.

```json
{ "preset": "21.45", "name": "Refren magenta", "exclusive": true,
  "parts": [
    { "targets": ["Group 3"], "intensity": 100, "color": { "red": 100, "blue": 70 } },
    { "targets": ["Group 5", "101.1"], "intensity": 100, "color": { "red": 100, "green": 20 } }
  ],
  "phasers": [
    { "group": 3, "steps": [{ "values": { "Dimmer": 100 }, "transition": 99 }, { "values": { "Dimmer": 60 }, "transition": 99 }],
      "phaser": { "speed_bpm": 137, "measure": 1, "phase": { "from": 0, "to": 324 } } }
  ] }
```

- `targets` take `"Group n"`, a fixture (`"101"`), a parent subfixture (`"101.2"`), ids and ranges (`"101.2.1 Thru 13"`).
  The server expands them: `expand: "leaves"` (default) goes down to the deepest subfixtures (cells), because values on a
  parent do not reach the cells' virtual dimmers and colours; `"none"` keeps them as given. Before, `gma3_store_preset`'s
  batch form needed every one of the 123 subfixture ids pasted in.
- The store is `gma3_store_preset`'s batch form (built in Preview), then every phaser is `gma3_build_phaser` with
  `existing: "merge"` on the same preset.
- A part must give values its cells have (halo cells without colour: a part of their own).
- Do not make variants with `Copy Preset`: it lost subfixture data on 2.5.1. `gma3_command` warns when it sees one.

## gma3_build_song_show

A song as a timecode show from its song map (songmap: `analyze_song`, `get_song_map`) and looks.

```json
{ "song": "My Song", "timecode": 2, "timecode_name": "My Song",
  "sequence": { "number": 3, "name": "My Song TC" }, "fixtures": "Group 9", "fade": 0.5,
  "section_looks": { "intro 1": "21.41", "refren": "21.45", "default": "21.42" },
  "accents": { "sequence": { "number": 4, "name": "My Song accents" }, "preset": "21.4", "min_rank": 3, "hold": 0.12, "off_fade": 0.3 },
  "sound": { "sound": 3, "mode": "track" },
  "exclusive": true }
```

- The map is read from the songmap cache (`GMA3_SONGMAP_DIR`, default `~/Tools/songmap/cache`) by a fragment of the
  song's name, or a `song_map.json` path, or given inline as `song_map`.
- Cues: `cues: [{at | bar (+beat) | section, preset | looks, fade, name}]`, or one per section from `section_looks`
  (key = section name, letter, kind, Polish label or `default`). They are numbered 1..N in time order (a repeat is its
  own cue), each with its own fade (a call-level fade did not reach the cues), Tracking off.
- Accents: an accent sequence with priority High, cue 1 = the flash, Goto at each accent and Off after `hold` (pulled
  before the next accent); the OffCue's Part 0 `CueInFade` gives the fade-out. The main sequence gets
  OffWhenOverridden No, or the High override would switch the show off.
- Timecode: one track per sequence, `tc_slot` internal (-2).
- Sound: `gma3_import_sound` (file, default the map's `wav_for_ma3`), then `mode: "track"` (default: `Store Timecode
  t.1.k` + `Assign Sound n At Timecode t.1.k`, after the build, because a replace deletes the sound track) or
  `"cue_command"` (`Go+ Sound n` in cue 1 at 0:00, `Off Sound n` in the OffCue) when the track stays silent. Play from
  Top: `Off Timecode` does not rewind, and with the cue command a seek does not move the music.
- `preview: true` returns the cue list and every planned call.

## gma3_import_sound

MP3 on a timecode track stays silent on onPC 2.5.1, the Sounds pool holds at most 100 MB, and an import over it
creates an **empty** sound (Duration 0, FileSize 0B) without an error. The tool:

1. reads the file (WAV header) and the Sounds pool (sizes);
2. converts to WAV 44.1 kHz/16-bit with ffmpeg (`GMA3_FFMPEG` or `ffmpeg` on PATH) into
   `gma3_library/media/sounds` (`GMA3_LIBRARY_DIR`); `channels: "auto"` converts to mono when stereo does not fit;
3. refuses when the file does not fit (naming the largest sounds);
4. `Import Sound Library "x.wav" At Sound n`, and when that left no sound `Import Sound n /File "x.wav" /Path "..."`;
5. reads the sound back: an empty one is a failure;
6. optionally `timecode_track: "1.1.3"` or `cue_start: {sequence, cue}`.

## gma3_store_view

A user view from a window list, e.g. the timecode programming view:

```json
{ "view": 7, "name": "Song TC", "view_button": 4, "exclusive": true,
  "windows": [
    { "window": "3d", "x": 0, "y": 0, "w": 22, "h": 13, "camera": "Front" },
    { "window": "sequence_sheet", "x": 22, "y": 0, "w": 14, "h": 13 },
    { "window": "timecode", "x": 0, "y": 13, "w": 36, "h": 7 } ] }
```

The XML goes to `gma3_library/userprofiles/views`, then `Import View Library "<file>" At View n`, a read-back of the
view's name, and `Assign View n At ViewButton 1.k` (a view is not on the view bar without it).

## gma3_patch_replace_type

Fixtures to another type when `gma3_patch_retype` refuses (other channels or mode names): read patch rows and 3D poses,
`gma3_patch_remove`, `gma3_patch_add` at the same FID, address and name (one session per fixture), then
`gma3_place_fixtures` with the saved poses. Removing fixtures removes their values from groups, presets and cues:
rebuild them after. The result keeps the previous rows for a manual restore.

## gma3_copy_preset

Copies presets by their content instead of `Copy Preset`: each source is read with `preset.read` (fixture, attribute,
step count, relative layer, mode), called on its own fixtures in the Preview programmer and stored under the target with
`gma3_store_preset`'s batch form, then source and copy are compared row by row. One `{source, target}` per preset (no
ranges). Phaser presets keep their steps (live: 262 rows, 62 fixtures, a 2-step phaser, identical).

## gma3_shift_timecode and gma3_timecode_annotated

`gma3_shift_timecode {timecode, offset_ms, from?, to?, sequences?, preview?}` moves events by writing each event's
`RawTime` (address `<timecode>.<group>.<track>.<range>.<subtrack>.<index>`) and reading it back; a playing show and a
move before 0 are refused; `preview` lists every event before/after. `gma3_timecode_annotated {timecode, song?}` lists the
events in time order with sequence, action, cue name and the song section: `35.000 s – narastanie 1 – seq 20 goto zwrotka 2`.

## gma3_palette and gma3_look_library

A palette file: `{"name", "colors": {"magenta": {"red": 100, "blue": 70}, ...}, "style": {"max_hue_spread": 60,
"max_color_phase": 180}}`. `gma3_store_look_preset` takes `"color": "magenta"` with `palette` (or `GMA3_PALETTE`) and
checks the style: the hues of one look within `max_hue_spread` (no rainbow), colour phasers within `max_color_phase`
(`style: "enforce"` refuses, `"check"` reports, `"off"`).

A look library file: `{"palette": ..., "looks": {"intro": {"parts": [...], "phasers": [...]}, "hook": {...}}}`.
`gma3_look_library` saves looks (merged), lists them and applies them as presets in another show
(`start_preset` or `{look: "21.n"}`, `target_map: {"Group 3": "Group 12"}`).

## gma3_build_tempo_effect and gma3_build_accent_track

`gma3_build_tempo_effect {preset, kind: wave|pulse|strobe|chase, song | bpm, beats, group | fixtures, blocks, floor}`
builds a phaser in the song's BPM with one cycle per `beats`; `blocks n` gives phases `{from: 0, to: 360 - 360/n}` (5 → 0..288),
not "spread". `gma3_build_accent_track {song, timecode, sequence, main_sequence, fixtures, flash_preset, strobe_preset}`
puts flashes on rank-3 accents (Goto + Off after 0.12 s) and strobe on drop starts (Off after one beat) into a High
sequence with a short OffCue fade, OffWhenOverridden No on the main sequence, appended to the timecode as a new track
group (the sound track stays).

## gma3_layout_fixtures

Rows, arcs, circles, rays and cylinders computed here and written with `gma3_place_fixtures`. `rotation` is the base
rotation of each fixture (e.g. `{x: -90, y: 0, z: 0}` for a fixture with a long axis standing upright facing the
audience: a parameter, not tied to a fixture type). Circles and arcs turn the base about Z (`facing` out/in/none); rays
lie in the vertical plane through the centre, each fixture turned along its ray (`rotation y = base y - (φ + 90)`).

## gma3_gdtf_update

One check of a folder of GDTF builds (`folder`, `type`, optional `mode`, `pattern`): when the newest file differs from
the one imported last for that type (a state file in the folder), library add → import (`allow_duplicate`) →
`gma3_patch_retype`, or `gma3_patch_replace_type` when the channels differ → optionally remove the old type. Call it
again to watch the folder (`gma3 run` in a loop, a scheduler).

## gma3_frame_camera and view layouts

`gma3_frame_camera {camera}` puts a camera (not the system-locked Camera 1) in front of the bounding box of all fixtures
so the rig fits the field of view. `gma3_store_view {layout: "timecode" | "programming", camera}` writes a ready layout
(timecode: TC/Sound/Sequence pools, 3D, sequence sheet, masters, timecode editor).

## Diagnostics: gma3_audio_status, gma3_preflight, gma3_screenshot, gma3_measure_effect

- `gma3_audio_status`: the station's audio output (None = silent; it resets after a restart) and whether Windows has
  the device (names compared despite the console's broken encoding of non-ASCII characters), the sound masters, every
  sound with exact size (MemoryFootprint; FileSize is rounded to MB), the pool against 100 MB, empty sounds, each
  timecode's source.
- `gma3_preflight`: an open dialog, an open patch copy or a command line not at Root, programmer values, a playing
  timecode. It only reports.
- `gma3_screenshot`: the onPC window as a PNG image in the result (Windows).
- `gma3_measure_effect`: the period/BPM of an effect on the DMX output against the expected tempo (needs granted
  universes: onPC without MA hardware outputs nothing).

## Fixes in existing tools

| Tool | Was | Now |
|---|---|---|
| `gma3_build_timecode` | `tc_slot: "internal"` wrote -1 ("Link Selected") | writes -2 (Internal); `gma3_timecodes` reads -2 as internal, -1 as selected |
| `gma3_set_property` | `TCSlot -2` reported a mismatch "-2" vs -2 | a negative integer read back in its unsigned raw form is a match |
| patch tools | the isolation check failed on AttributeDefinitions the console appends to the copy (new show, import, add, remove); the operator committed with `ChangeDestination Root` | appended definitions are compared as a prefix and pass; an edit of an existing definition still fails |
| `gma3_build_phaser` | `phase {from, step}` on a group whose cells share a column spread step x (members - 1) over the columns: chaotic | the step counts the grid's X positions; a run beyond ±720 with repeat (clipped by the console) is refused |
| `gma3_get_object`, `gma3_list_children`, `gma3_dump`, `gma3_set_property` | the OffCue had to be addressed as `ShowData.DataPools.Default.Sequences.<name>.OffCue.Part 0`; `<seq>.0` hit cue 1 | `"Sequence N OffCue [Part p]"` / `"Sequence N CueZero [Part p]"`; a write to an address ending in `.0` is refused |
| `gma3_command` | `Copy Preset` made incomplete copies silently | the result carries a warning (also for `Cue 0`) |
