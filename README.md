# G.MIDI Player

A [Schwung](https://github.com/charlesvestal/schwung) **tool** for Ableton Move that plays Standard MIDI Files (SMF, type 0 and 1 supported), like a traditional desktop player. It lets you change instruments on the fly and common GM parameters volume, pan, reverb, chorus and key can be changed
while the song plays. It is primarily intended for playback on classic external ROMpler hardware, like a Roland SC-55, although it supports routing MIDI data to instruments on the Move

This is a _Tool_ for Schwung, not a chain module. It plays all parts, so it differs greatly from [schwung-midi-player](https://github.com/charlesvestal/schwung-midi-player).

## Features

- Standard MIDI Files **type 0 and type 1** (`.mid`, `.midi`, `.kar`, and RIFF `.rmi`).
  Type 2 files are rejected with a message.
- Full tempo map (tempo changes in any track), PPQ and SMPTE time division.
- Per channel: **mute / solo / all**, **instrument** (GM names; drum kits on
  channel 10), **volume**, **pan**, **reverb**, **chorus**, **key shift** (±24
  semitones, never applied to drums). Changed values override the file's own
  program/controller messages until the channel is reset.
- Channel activity lights, play/pause/stop, seek (with controller and program
  chase so instruments are right after a jump), loop, speed 25–200 %.
- Output to USB-A by default, or to Move (tracks and Schwung slots by MIDI channel).
- A–B section looping, with Copy setting the boundaries and a long hold clearing them.
- GM-family pad colours, live note/chord display, and immutable song properties.
- Bars or dial parameters, song gaps, and percentage/BPM speed controls.

G.MIDI Player is the new name from **0.2.8** (previously Passport Player). From
**0.2.8**, the permanent
installation slug is `g-midi-player`; this intentionally breaks compatibility
with previous module IDs and storage paths. `release.json` tracks the build
version and its download URL becomes available when that version is tagged and
released.
See [GLOSSARY.md](GLOSSARY.md) for Display, picker, and playback terminology.

## Controls

The 16 step buttons select MIDI parts 1–16 directly. The pads are 8 columns ×
4 rows; columns 1–8 represent parts 1–8 on the top half and parts 9–16 on the
bottom half.

| Pad row | Function |
|----------|----------|
| 1 (top) | Select parts 1–8; press again to deselect. Family colour indicates the instrument; selected parts use a darker shade. Long press resets to file values. |
| 2 | Cycle parts 1–8 through **all → mute → solo** (white/red/yellow). Shift + press: every part back to all. |
| 3 | Select parts 9–16; same selection toggle and long-press reset as row 1. Part 10 retains distinct deep blue. |
| 4 (bottom) | Cycle parts 9–16 through **all → mute → solo** (white/red/yellow). Shift + press: every part back to all. |

Only parts containing note-on events are lit, including their all/mute/solo pads
(white/red/yellow, with grey for parts silenced by another part's solo).
Controller-only and note-free parts stay dark, even if selected or edited.
Default mode pads use a dimmer white (#1A1A1A). Unmodified parts use the
resting family shade, switching to the full shade while notes play. Modified
parts invert this behaviour. Selection overrides the activity shade.
Only Percussive uses a blue family; white, solid yellow and solid red remain
reserved for on/solo/mute. The stock indexed palette supplies approximate
shades, not calibrated 80% brightness; no experimental shared-palette writes
are sent. Calibrated brightness is deferred in
[the playback-safe brightness follow-up](https://github.com/tonyferrelli/schwung-midi-file-player/issues/24).

The 16 step buttons also select parts 1–16. Their LEDs show the same selection,
edit, and activity states. Turn the jog wheel to cycle the Home, Instrument,
Parameters, Display, Notes, Properties, and Settings screens without wrapping
at the ends. A thin header line on each screen has seven sections, with a bold
segment showing the current screen. Jog-click opens the file picker. Pressing the selected part's pad or
step button deselects it. Without a
selection, per-part knobs do not edit anything and the Instrument/Parameters
screens prompt for a part; the speed knob still works. A long press selects and
resets that part even if it was already selected.

The Home screen places elapsed time at the left and total time at the right.
The Display screen uses a solid box for a populated part, an outline for a
muted populated part, and a crossed box for a note-free part. After returning
from minimisation, LEDs are repainted in small batches rather than one burst.
Capture jumps directly to Display. Press it again on that screen to alternate
between the original 16-column graph and a two-row graph numbered 1–8 / 9–16.
Capture stays lit while Display is visible.

| Knob | Function                                   |
|------|--------------------------------------------|
| 1    | Instrument (program; drum kits on ch 10)   |
| 2    | Volume (CC 7)                              |
| 3    | Pan (CC 10)                                |
| 4    | Reverb (CC 91)                             |
| 5    | Chorus (CC 93)                             |
| 6    | Key shift                                  |
| 7    | Speed percentage/BPM; touch shows value, touch again to reset, hold 3 seconds switches mode |
| 8    | Context: picker initial letter, Notes octave, Properties/Settings selection (one step per two detents) |

| Button            | Function                                     |
|-------------------|----------------------------------------------|
| Jog click         | Open the file browser / load the highlighted file |
| Jog turn          | Cycle screens (or scroll the file browser)   |
| Play              | Play / pause (Shift + Play: stop and rewind)  |
| Left / Right      | Seek 4 beats (Shift: 16 beats)               |
| + / −              | Play previous / next MIDI file in this folder |
| Loop              | Cycle play once, next, shuffle, repeat all, repeat one |
| Menu              | Output: Move ↔ USB-A                          |
| Settings          | Jog to the last screen and click to focus; knob 8 selects an item, jog adjusts its value; Back returns to Properties |
| Capture           | Jump to Display / switch Display graph       |
| Copy              | Set A, then B, at the current playhead; hold to clear |
| Delete            | All notes off                                |
| Back              | Close the browser, otherwise hide the tool (playback continues) |
| Shift + Back      | Exit the tool                                |

The Home screen uses play/pause and playback-mode symbols above the elapsed
and total times. Output is shown as a rounded `Move` or `USB` badge. Automatic
playlist modes use MIDI files in the current file's folder; play once stops at
the end, next and shuffle stop when the list is exhausted, repeat all wraps,
and repeat one loops the current file.
The previous/next buttons are unlit at the first/last file in the folder.
Knob changes for a part appear in a centred, up-to-two-line toast whenever the
corresponding Instrument or Parameters screen is not already showing them.
File loads show a `Loading` toast with up to three filename lines outside Home;
Home suppresses the loading toast.

The play triangle indicates playback; parallel pause bars indicate paused or
stopped transport. To repeat a section, tap and release Copy at its start (A),
then again at a later point (B). While waiting for B, `A..` and Copy flash.
Once B is set, `A..B` and Copy stay lit, and playback returns to A. B must be
at least one MIDI tick after A; events at B are excluded from the loop.
Pause/resume preserves the section; Stop rewinds and the next Play resumes at A.
Section looping takes precedence over whole-song and playlist modes, and runs
in the DSP even while the tool is minimised. Hold Copy to clear it, or load a
song to discard it. While looping, the line shows A and B times, with the
current song time below. A solid bar grows from A towards B and resets on
each repeat; the timeline outside the section is dotted. Very short sections are limited
to the audio-block cadence.

## Notes and properties

Notes is the fifth screen. Its top line shows Notes and the selected octave;
the line below shows the selected part and instrument. The 32 pads are a
chromatic fourths grid:
bottom-left starts at C3 and each higher row starts five semitones higher.
C pads show the selected part's family colour. Held pads and sounding notes
light solid white.
Use the step buttons to select a part; press and hold a pad to play its note
through the selected output and release it to stop. Knob 8 changes the octave;
`+`/`-` select the previous/next song. The screen shows a large note name with
its octave, or a common triad/seventh chord with the sounding notes and octaves
below it, and the same song progress bar as Home, including its A–B section-loop display.
The scrolling note stream has been removed. An em dash marks silence.

Part testing remains in the source for further development but is not accessible
in this release.
Part 10 shows Drums instead of pitched note/chord labels.
Snapshots include transposition and sustain, and refresh at the existing UI
polling rate; very short notes can fall between display updates.

Properties is sixth, before Settings. All metadata records flow in one
continuous list; knob 8 scrolls line by line through wrapped records, and the
right-side indicator tracks the current position.
Information includes MIDI type, detected GM/GM2/GS/XG reset, original BPM,
note/event/track counts, PPQ/SMPTE timing, duration, key/time signatures,
track names, instrument/text/lyric/copyright/marker/cue records, and original
part programs. No reset means the standard is reported as unknown; absent
signatures are not guessed. Metadata is read on the loader worker, limited
to 256 records with an explicit omission notice, and never follows user edits.

Knob 7 adjusts the existing 25–200% transport ratio in either display mode.
Percentage mode steps by 5%; BPM mode uses finer 1%-ratio steps and shows the
resulting current BPM, following tempo-map changes. SMPTE files do not have
a musical BPM and retain percentage control. Touch shows the value and reset
prompt; after half a second, a three-square indicator counts toward the
three-second mode switch. Turning the knob during touch prevents a mode
switch. A quick touch offers a reset window: tap again before its toast
expires to return to 100%. Knobs 2–6 work the same way (`Volume: 100` /
`Reset: tap again`), returning that part parameter to the file value; turning
shows the two-line toast. On the Part instrument screen, knob 8 jumps to the
next or previous GM instrument family (not for part 10). Settings chooses the default for new instances.

## Routing

New tool instances use the saved default output (initially USB-A); changing
files preserves the chosen output. Editing Default output only changes the
saved startup preference, not the current routing. The Toggle Session (Menu)
button switches the current session between Move and USB-A without changing
that preference.
The host's `i<channel>` MIDI overlay is hidden while this tool is active and
its previous setting is restored on minimisation or exit. This uses Schwung's
`midi_indicator_get/set` bindings; on older hosts without them, disable the MIDI
channel indicator in Schwung settings instead.

The Settings screen configures default output (USB-A or Move), overlay message
duration (1–5 seconds, initially 5 seconds, in 0.1-second steps), standard or
detailed file picker, Parameter display (Bars/Dial), Song gap (0–2 seconds in
0.1-second steps), Speed adjustment default (Percentage/BPM), and Default
playback mode. Settings initially has no focus, so the jog can navigate back.
Click the jog to focus Settings; knob 8 selects a setting and the jog changes
its value. The centered name/value box updates in place without configuration
toasts; neighboring options appear above and below. Back exits to Properties
whether Settings is focused or not. Battery/charging status is not
available from Schwung's tool APIs, so no battery toggle or inferred reading
is shown.

In the detailed picker, the selected filename is word-wrapped and centred in a
two-line box. Home also wraps and centres song titles across up to three lines.
Folders have icons. Back within a subfolder focuses `../` rather than closing
the picker; click it to ascend. At the MIDI root, Back still closes the picker.
Knob 8 jumps between initial letters of listed entries at one step per two
detents. Knob 8 uses the same reduced sensitivity for octave and list selection.
Preferences are saved immediately to
`/data/UserData/schwung/modules/tools/g-midi-player/settings.json` and
restored after exiting or rebooting. Normal build/install updates leave this
file intact. Saves use a temporary file and atomic rename; read or save errors
are shown on-screen rather than silently discarding preferences.
Version-1 and version-2 preferences migrate when next edited. The default gap is zero;
nonzero gaps apply to automatic playlist changes and previous/next controls,
not direct picker loads or Play from rest. Gaps use a wall-clock deadline,
handled by the next active UI tick, including on return from minimisation.

With output set to **USB-A**, your MIDI file can be routed to real hardware. Cheap USB MIDI cables provide more than acceptable performance for file playback. Connecting to hardware featuring USB directly depends on whether it is class compliant. Older Roland models vary, the MT-90U works; one SD-20 worked powered on the bus with, with MIDI input set to either MIDI or USB where as another SD-20 only powered on. Your mileage may vary.


With output set to **Move**, events are injected into Move by MIDI channel: Move's own tracks listen on their configured channels (1–4 by default) and Schwung slots listen on their Receive channel, so set those to the song's channels.

## Install

Clone the repo, navigate to the folder and build with:

```sh
docker build -t g-midi-player-builder -f scripts/Dockerfile .
./scripts/build.sh
```

The archive is `dist/g-midi-player-module-0.2.9.tar.gz`. Its version is
read from `release.json` and must match `src/module.json`; release tags must
match both. The archive contains the `g-midi-player/` module directory.

Put your MIDI files in `/data/UserData/schwung/modules/tools/g-midi-player/MIDI`
(subfolders are fine), then start **G.MIDI Player** from the Tools menu.
Selecting a file loads it and starts playback automatically. If the background
loader cannot start, the screen reports `Error: Loader unavailable`.

## Development

```sh
./scripts/test.sh             # parser + player tests (ASan/UBSan) and UI logic tests (node)
```

- `src/dsp/smf.c` – Standard MIDI File parser (type 0/1, merged and time-sorted).
- `src/dsp/g_midi_player.c` – the player (Schwung plugin API v2): file loading on a
  background thread, tempo-accurate playback, per-channel mixer and paced MIDI output.
- `src/ui.js`, `src/ui_logic.mjs` – Move controls, display and LEDs.
- `src/dsp/include/plugin_api_v1.h` is copied from Schwung.

The UI sends MIDI paths using `file_path`; `load` is reserved by Schwung's
overtake host for loading DSP plugins. The DSP requires pthread support
(`-pthread`, included in the build and test scripts).

SysEx and meta events other than tempo and the track name are not sent.
Metadata inspection runs only on the loader worker. The Notes reader performs
a fixed 128-note scan for one part; property reads copy one bounded record.
Neither reader walks the song's event list or changes the MIDI output queue.
Regression tests compare complete MIDI packets and their delivery blocks
with these readers enabled and disabled.
