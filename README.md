# G.MIDI Player

A [Schwung](https://github.com/charlesvestal/schwung) **tool** for Ableton Move that plays standard MIDI Files, inspired by desktop MIDI file players of old. Play all 16 parts on real General MIDI (GM, hence the name) compliant hardware with this full featured tool. Switch instruments on the fly, change the speed, loop between two places, mute parts, change effects like chorus - everything your old desktop or hardware player used to do and maybe more, but on up to date modern hardware. If you enjoy listening to MIDI files on real hardware, or rely on MIDI files for practice, this is for you.

This is a _Tool_ for [Schwung](https://github.com/charlesvestal/schwung), not a chain module. It plays back all 16 parts of the file to their assigned MIDI channels, so it differs greatly from [schwung-midi-player](https://github.com/charlesvestal/schwung-midi-player) which focuses on playing a single part as part of a chain module.

G.MIDI Player is for you if:
* You enjoy casually listening to MIDI files being played back.
* Need a MIDI file player for your real hardware that is fully featured and easy to use.
* Need a MIDI file player that is more capable than those that may be built into your aging hardware.
* Need to playback MIDI files to aid with your practice, or understanding the composition and progression of a song.
* Need easy and quick access to features like muting parts, looping or making adjustments on the fly.

G.MIDI Player isn't for you if:
* You need to edit MIDI files. It's purely playback only, and will never receive features to edit or compose MIDI files.
* Although playback is fast, accurate and dependable, it is not recommended for mission critical tasks, so use it at your own risk. Some examples are:
	* Requiring extremely accurate playback timing for your studio production needs. G.MIDI Player has not been tested for drift and latency, and was never intended for such an application. Such characteristics are unknown and unmeasured between various USB MIDI adaptors cables. In fact, since the intention is casual playback, the use of cheap USB MIDI cables is mildly encouraged. See _Connecting real hardware and internal Move instruments_.
	* Live performance where an unknown bug could cause an interruption or embarrassment.

## Quick start
1. Install G.MIDI Player.
2. Add your MIDI files to _~tools/g-midi-player/MIDI_. Find it quickly by going to the G.MIDI Player module page (usually http://move.local:7700/modules/g-midi-player), and click **Manage MIDI Files**.
3. Open by going to the tools menu (Shift + step 13) and select **G.MIDI Player**.
4. Connect your external class compliant MIDI hardware directly with a USB port, or through a class compliant USB MIDI cable. See _Connecting Hardware_.
5. Press the clickwheel to open the file navigator, select your file with the jog wheel and then click to play.

## Features
- Playback standard MIDI Files (`.mid`)  **type 0 and type 1** tested and fully working, `.midi`, `.kar`, and RIFF `.rmi` also supported but not yet tested.
- Playback on real hardware through the USB-A port or internally on the Move.
- Flexible playback options: Play once, Play next (from your MIDI folder), Shuffle, Repeat All and Repeat Once.
- A-B section looping.
- Part: Full part instrument control using the the pad and step buttons in conjunction with parameter knobs. Instruments are colour coded based on GM family.
- Part: quickly mute, solo or unmute all parts with pad rows 2 and 4.
- Parameters: change common parameters for each part; volume, pan, reverb, chorus and key.
- Adjust playback speed with a dedicated knob, percentage and BPM adjustment options.
- Display: two types of activity bar graphs.
- Notes: select a part with the corresponding step button to see the note or chord being played on the screen, and playback on the pad. Play back notes freely using the pad. Change the octave with knob 8.
- View properties of the file being played back.
- Settings screen to configure G.MIDI Player to suit you. Set the defaults for output, repeat options and more.

## Connecting hardware
G.MIDI Player was primarily planned for playing back on real hardware, particularly old General MIDI (GM) compliant hardware such as the likes of the Roland SC-55 and the Yamaha MU-50 etc. With output set to **USB**, playback of MIDI files can be routed to real hardware. Any class compliant USB device should work. Cheap USB MIDI cables, like those found AliExpress and eBay but often advised against for studio use, _provide more than acceptable performance for file playback._ Save your high end, brand name MIDI cables and adaptors for more important tasks.

Note that some early generation of hardware featuring USB is not class compliant. For example, Roland models from the same era vary, where testing showed the MT-90U works; one SD-20 was fully powered and played with the USB cable alone. In contrast, a different SD-20 required external power and a USB to MIDI cable to work. Your mileage may vary.

MIDI output can also be routed to the **Move** (press the Menu button to switch). The events will playback on the Move instruments as per their MIDI channel assignments, but note that the Move doesn't follow GM conventions so playback will be on incorrect sounding instruments and channels. The Schwung modules **Mini-JV** (when set to _Performance_) and **SF-2 Player** follows the GM standard better, but are not fully supported. Playback is better but currently are not responding to all 16 parts simultaneously like external hardware does. 

## Controls
#### Knobs

Knobs 1 - 7 are dedicated to certain functions, while the function of knob 8 varies between screens. Most knobs reset to original values with a double tap.

| Knob | Function                                                                                                                                                     |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1    | Part Instrument                                                                                                                                              |
| 2    | Part Volume<br>Double tap: reset                                                                                                                             |
| 3    | Part Pan<br>Double tap: reset                                                                                                                                |
| 4    | Part Reverb<br>Double tap: reset                                                                                                                             |
| 5    | Part Chorus<br>Double tap: reset                                                                                                                             |
| 6    | Part Key shift<br>Double tap: reset                                                                                                                          |
| 7    | Adjust speed<br>Hold: switch between Percentage or BPM<br>Double tap: reset to original speed                                                                |
| 8    | File picker: skip to next letter<br>Notes screen: change octave<br>Properties screen: scroll entry<br>Settings (press scroll first to enter): select setting |

#### Pads

| Pad row    | Function                                                                                                                                                                   |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 (top)    | **Press:** select parts 1–8; press again to deselect. Family colour indicates the instrument; selected parts use a darker shade.<br>**Long press:** reset to file values.  |
| 2          | **Press:** Cycle parts 1–8 through **all → mute → solo** (white/red/yellow).<br>**Shift + press:** every part back to all.                                                 |
| 3          | **Press:** select parts 9-16; press again to deselect. Family colour indicates the instrument; selected parts use a darker shade.<br>**Long press:** reset to file values. |
| 4 (bottom) | Press:** Cycle parts 9-16 through **all → mute → solo** (white/red/yellow).<br>**Shift + press:** every part back to all.                                                  |
#### Other controls

| Button                             | Function                                                                                                                                                                                                                                        |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Jog click (except Settings screen) | Open the file browser, select highlighted file.                                                                                                                                                                                                 |
| Jog click (Settings)               | Enter Settings screen.                                                                                                                                                                                                                          |
| Jog turn                           | Scroll the file browser, cycle screens, adjust values in Settings (when selected).                                                                                                                                                              |
| Play                               | Play / pause.<br>Shift + Play: stop and rewind.                                                                                                                                                                                                 |
| Left / Right                       | Seek 4 beats.<br>Shift + Left/ Right: seek 16 beats.                                                                                                                                                                                            |
| + / −                              | Play previous / next MIDI file in currently selected folder.                                                                                                                                                                                    |
| Loop                               | Cycle switch between play once, next, shuffle, repeat all, repeat one.                                                                                                                                                                          |
| Menu                               | Output: Select output between Move and USB-A                                                                                                                                                                                                    |
| Settings                           | Jog to the last screen and click to focus; knob 8 selects an item, jog adjusts its value; Back returns to Properties                                                                                                                            |
| Capture                            | Jump to Display.<br>While focused: switch Display graph types.                                                                                                                                                                                  |
| Copy                               | Press: Set A, then B, at the current playhead<br>Hold: clear and revert to normal playback.                                                                                                                                                     |
| Delete                             | MIDI all notes off (panic).                                                                                                                                                                                                                     |
| Back                               | File picker, in a subfolder: return to the top of the directory.<br>File picker, home directory: Close the browser<br>Settings screen: exit back to menu selection.<br>Other screens: exit the tool and return to the Move, playback continues. |
| Shift + Back                       | Exit the tool                                                                                                                                                                                                                                   |
### Functions

#### Home screen
The home screen provides an overview of the currently selected file:
* Song title.
* Icons to indicate current playback status, playback method, whether A..B looping is in use and current output.
* Time elapsed and time total.
* Progress bar.

#### Instrument Part screen
On the this screen, you can quickly view and set the instrument for each part. Press the corresponding step button or pad to select a part and change the instrument with knob 1. Instrument parameters can still be adjusted with knobs 2 - 6. To jump to the next GM instrument family, use knob 8.

### Parameters screen
This screen gives you an overview for the various parameters set for the selected part, which is controlled with knobs 2 - 6. Changes you make, as well changes made by the file, is updates live. By default, a bar interface is shown, a dial interface is also available through the settings menu.

#### Display screen
Bar graphs depicting activity on each 16 parts. Pressing the _Capture_ button shortcuts straight to this screen. Press _Capture_ to toggle between two display types:
* Type 1: single row of compact bar graphs, a solid square indicates a populated part.
* Type 2: two rows of shorter bar graphs, numbered by part.

#### Notes screen
View the notes being played on a part by selecting the corresponding step button, playback through the pad is also supported. Playback of notes is depicted on both the screen and pads.

This screen will show:
* The currently selected part and instrument name.
* The note being played. When a chord is played, the notes composing of that chord is shown below it.
* The selected octave is display on the top right. Change the octave with knob 8.

The pad will show:
* C in the GM family colour.
* Played notes are shown as solid white.
* Playback notes by pressing on the pad.
If pads are not lighting up, pay attention to the octave range being played on the screen and adjust with knob 8.

#### Properties screen
Boring technical information about the currently selected file, such Type 0 or 1 MIDI file type and various statistics. Scroll through the entries with knob 8.

#### Settings screen
Configure your preferences and defaults here. To enter the settings, press the scroll wheel when the ▼ symbol appears, scroll through the entries with knob 8. Change values of highlighted item with the scroll wheel. To return to the menu, press the _Back_ button.

| Setting<br>(Select with knob 8) | Description                                                           | Options<br>(Change with scroll wheel)                                                                                                 |
| ------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Default output                  | Sets the default output when starting G.MIDI Player.                | USB<br>Move                                                                                                                           |
| Toast period                    | Sets how long the overlay box messages (toasts) are shown for.        | 1 - 5 seconds, 0.1 increments.                                                                                                        |
| Picker type                     | Sets the type of file picker you prefer.                              | Standard: file name on each line, file in focus is highlighted.<br>Detailed: file in focus shown shown across two lines within a box. |
| Parameter display               | Set which parameter screen type you prefer.                           | Bar<br>Dials                                                                                                                          |
| Song gap                        | Sets the gap between each song when in certain playback modes         | 0.0 seconds (instant) - 2 seconds, 0.1 increments.                                                                                    |
| Speed default                   | Sets the default speed adjustment mode when starting G.MIDI Player. | Percentage<br>BPM                                                                                                                     |
| Default playback                | Sets the default playback mode when starting G.MIDI Player          | Play once<br>Play next<br>Shuffle<br>Repeat all<br>Repeat one                                                                         |

## Issues and contributions
Feedback, feature request, bug reports are welcome. Please open an issue.

Pull requests are not enabled for this repository. Note that development is performed elsewhere, code is pushed here along with new releases.

## LLM disclaimer
G.MIDI Player was planned with code generated using LLM tools. It is shared here in the hope that it solves the same problem you may have with finding a simple but full featured MIDI file player on modern hardware, for personal and casual use. Although the code reviewed and updated with human oversight and changes, LLM's often make mistakes. Please review thoroughly to validate functionality, security, and license compatibility before production or live performance use.
