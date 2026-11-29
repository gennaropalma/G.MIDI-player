/*
 * G.MIDI Player — UI.
 *
 * A Schwung tool (overtake) that plays Standard MIDI Files, type 0 and 1,
 * like a traditional desktop MIDI file player. All timing and MIDI output
 * lives in dsp.so; this file maps Move's controls onto it and draws.
 *
 * Pads (each column = one channel, 1-8 on the top half and 9-16 below):
 *   rows 1 and 3 select a part (long press resets it to the file)
 *   rows 2 and 4 cycle that part through all -> mute -> solo
 * The 16 step buttons select parts directly.
 * Knobs: 1 instrument, 2 volume, 3 pan, 4 reverb, 5 chorus, 6 key shift,
 *        7 playback speed, 8 unassigned.
 */

import * as os from 'os';
import * as std from 'std';
import {
    setLED, setButtonLED, decodeDelta, invalidateLedCache
} from '/data/UserData/schwung/shared/input_filter.mjs';
import { announce } from '/data/UserData/schwung/shared/screen_reader.mjs';
import {
    LED, WHITE_LED, padPos, BUTTON_BASE, ROW_PART_LOW, ROW_MODE_LOW,
    ROW_PART_HIGH, ROW_MODE_HIGH,
    KNOB_CC_FIRST, KNOB_SPEED, F_PROGRAM, FIELD_KEYS,
    STATUS_EMPTY, STATUS_LOADING, STATUS_READY, STATUS_ERROR,
    MODE_ALL, MODE_MUTE, MODE_NAMES, PLAY_ONCE, PLAY_NEXT, PLAY_SHUFFLE, PLAY_REPEAT_ALL,
    PLAY_REPEAT_ONE, PLAY_MODE_NAMES, emptyState, parseUiState, nextMode, padColors,
    buttonColors, channelLevel, hasNotes, knobWrite, applyWrite, speedStep,
    programName, panName, keyName, formatTime, fit, familyJump, familyName,
    wrapWords, browserEntries, parentDir, baseName, stripMidiExtension, nextPlaylistItem,
    decodeNotes, notePadColors, noteName, notePadPitch, chordName, alphabetIndex,
} from './ui_logic.mjs';
import { UPRIGHT_PIANO_ROWS } from './part_test_assets.mjs';
import { INSTRUMENT_ICONS } from './instrument_icons.mjs';

const MIDI_ROOT = "/data/UserData/schwung/modules/tools/g-midi-player/MIDI";
const SETTINGS_PATH = "/data/UserData/schwung/modules/tools/g-midi-player/settings.json";

/* Move CCs */
const CC_JOG = 14;
const CC_JOG_CLICK = 3;
const CC_SHIFT = 49;
const CC_MENU = 50;
const CC_BACK = 51;
const CC_CAPTURE = 52;
const CC_DOWN = 54;
const CC_UP = 55;
const CC_LOOP = 58;
const CC_COPY = 60;
const CC_LEFT = 62;
const CC_RIGHT = 63;
const CC_PLAY = 85;
const CC_DELETE = 119;

const POLL_EVERY = 3;            /* ticks between ui_state reads (~20 Hz) */
const TOAST_TICKS = 70;
const SPEED_HOLD_DELAY_MS = 500;
const SPEED_HOLD_MS = 3000;
const LIST_ROWS = 5;
const MESSAGE_PERIOD_STEP_MS = 100;
const SEEK_BEATS = 4;
const PAD_RESET_TICKS = 45;
const SCREENS = ["Home", "Instrument", "Parameters", "Display", "Notes",
    "Properties", "Settings"];
const DISPLAY_SCREEN = 3;
const NOTES_SCREEN = 4;
const PROPERTIES_SCREEN = 5;
const SETTINGS_SCREEN = 6;
const KNOB8_DIVISOR = 2;
const SETTING_NAMES = ["Default output", "Message period", "File picker type",
    "Parameter display", "Song gap", "Speed adjustment default", "Default playback"];

let st = emptyState();
let selCh = 0;
let screen = 0;
let shiftHeld = false;
let suspended = false;
let pollCount = 0;
let tickCount = 0;
let lastFrame = "";
let toast = { text: "", ticks: 0 };
let startupError = "";
let startupErrorTicks = 0;
let lastFile = "";
let playlistHasPrevious = false;
let playlistHasNext = false;
let ledRepaint = 0;
let playMode = PLAY_ONCE;
let defaultPlayback = PLAY_ONCE;
let activityRows = false;
let settingsIndex = 0;
let settingsReturnScreen = 0;
let settingsFocused = false;
let defaultOutput = 1;
let messagePeriodMs = 5000;
let detailedPicker = false;
let parameterDisplay = "Bars";
let songGapMs = 0;
let speedDefault = "Percentage";
let speedMode = "Percentage";
let speedTouchAt = null;
let speedHoldHandled = false;
let speedAdjustedDuringTouch = false;
let speedTouchReset = false;
let speedResetUntil = 0;
let paramTouch = null;
const paramReset = [null, null, null, null, null, null];
let abTimes = null;
let pendingSong = null;
let noteOctave = 4;
let playingNotes = [];
let notesUnavailable = false;
let knob8Remainder = 0;
const previewPads = new Map();
let propertyCount = null;
let propertyLines = [];
let propertiesScroll = 0;
let copyPressedAt = null;
let copyCleared = false;
let savedMidiIndicator = null;
const heldPads = new Map();

const browser = { open: false, dir: MIDI_ROOT, entries: [], idx: 0, top: 0 };

/* ---------- DSP bridge ---------- */

function setDsp(key, val) {
    if (typeof host_module_set_param === "function") host_module_set_param(key, String(val));
}

function getDsp(key) {
    if (typeof host_module_get_param === "function") return host_module_get_param(key);
    return null;
}

function poll() {
    const next = parseUiState(getDsp("ui_state"));
    if (!next.valid) return;
    const finished = st.valid && st.status === STATUS_READY && st.playing &&
        next.status === STATUS_READY && !next.playing && next.lenMs > 0 && next.posMs > 0 &&
        next.posMs >= next.lenMs - 1;
    const newlyReady = next.status === STATUS_READY && st.status !== STATUS_READY;
    st = next;
    if (st.abLoop) {
        const times = getDsp("ab_times");
        const match = typeof times === "string" && /^(\d+)\|(\d+)$/.exec(times);
        abTimes = match ? [Number(match[1]), Number(match[2])] : null;
    } else {
        abTimes = null;
    }
    if (newlyReady) {
        propertyCount = null;
        propertyLines = [];
        propertiesScroll = 0;
    }
    if (screen === NOTES_SCREEN && selCh >= 0) {
        const notes = decodeNotes(getDsp("notes." + selCh));
        notesUnavailable = notes === null;
        playingNotes = notes || [];
    }
    if (finished && st.abLoop !== 2) advancePlaylist();
}

function showToast(text, lines = null) {
    toast = { text, lines, ticks: Math.round(messagePeriodMs * TOAST_TICKS / 1000) };
    announce(text);
}

function showStartupError(text) {
    startupError = text;
    startupErrorTicks = 0;
    announce(text);
}

function startupMessage() {
    if (!startupError) return "";
    if (!startupErrorTicks)
        startupErrorTicks = Math.round(messagePeriodMs * TOAST_TICKS / 1000);
    return startupError;
}

function loadSettings() {
    const err = {};
    const file = std.open(SETTINGS_PATH, "r", err);
    if (!file) {
        if (err.errno !== std.Error.ENOENT) showStartupError("Cannot read settings");
        return;
    }
    const text = file.readAsString();
    const failed = file.error();
    const closed = file.close();
    if (failed || closed !== 0) {
        showStartupError("Cannot read settings");
        return;
    }
    let saved;
    try {
        saved = JSON.parse(text);
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        showStartupError("Invalid settings file");
        return;
    }
    // Toast periods: 1 second (1000) to 5 seconds (5000)
    if (!saved || ![1, 2, 3].includes(saved.version) || (saved.defaultOutput !== 0 && saved.defaultOutput !== 1) ||
        !Number.isInteger(saved.messagePeriodMs) || saved.messagePeriodMs < 1000 ||
        saved.messagePeriodMs > 5000 || typeof saved.detailedPicker !== "boolean") {
        showStartupError("Invalid settings file");
        return;
    }
    if (saved.version >= 2) {
        if (!["Bars", "Dial"].includes(saved.parameterDisplay) ||
            !Number.isInteger(saved.songGapMs) || saved.songGapMs < 0 || saved.songGapMs > 2000 ||
            !["Percentage", "BPM"].includes(saved.speedDefault)) {
            showStartupError("Invalid settings file");
            return;
        }
        parameterDisplay = saved.parameterDisplay;
        songGapMs = saved.songGapMs;
        speedDefault = saved.speedDefault;
    }
    if (saved.version >= 3) {
        if (!Number.isInteger(saved.defaultPlayback) || saved.defaultPlayback < PLAY_ONCE ||
            saved.defaultPlayback >= PLAY_MODE_NAMES.length) {
            showStartupError("Invalid settings file");
            return;
        }
        defaultPlayback = saved.defaultPlayback;
    }
    defaultOutput = saved.defaultOutput;
    messagePeriodMs = saved.messagePeriodMs;
    detailedPicker = saved.detailedPicker;
    speedMode = speedDefault;
    playMode = defaultPlayback;
    setDsp("loop", playMode === PLAY_REPEAT_ONE ? 1 : 0);
}

function saveSettings() {
    const tmp = SETTINGS_PATH + ".tmp";
    const file = std.open(tmp, "w");
    if (!file) {
        showToast("Cannot save settings");
        return;
    }
    file.puts(JSON.stringify({ version: 3, defaultOutput, messagePeriodMs, detailedPicker,
        parameterDisplay, songGapMs, speedDefault, defaultPlayback }) + "\n");
    const failed = file.error();
    const closed = file.close();
    if (failed || closed !== 0 || os.rename(tmp, SETTINGS_PATH) !== 0) {
        os.remove(tmp);
        showToast("Cannot save settings");
    }
}

/* ---------- File browser ---------- */

function isDirectory(path) {
    try {
        const r = os.stat(path);
        const obj = Array.isArray(r) ? r[0] : r;
        return !!obj && typeof obj.mode === "number" && (obj.mode & 0o170000) === 0o040000;
    } catch (e) {
        return false;
    }
}

function readDir(path) {
    try {
        const r = os.readdir(path);
        if (Array.isArray(r) && Array.isArray(r[0])) return r[0];
        return Array.isArray(r) ? r : [];
    } catch (e) {
        return [];
    }
}

function openDir(dir, selectName) {
    browser.dir = dir;
    browser.entries = browserEntries(readDir(dir), (n) => isDirectory(dir + "/" + n),
                                     dir === MIDI_ROOT);
    browser.idx = Math.max(0, selectName ? browser.entries.indexOf(selectName) : 0);
    browser.top = 0;
    scrollBrowser(0);
}

function openBrowser() {
    releasePreviewPads();
    knob8Remainder = 0;
    browser.open = true;
    /* Start where the current file lives, with it highlighted. */
    if (lastFile && lastFile.indexOf(MIDI_ROOT) === 0) openDir(parentDir(lastFile), baseName(lastFile));
    else openDir(MIDI_ROOT, null);
    announce(browser.entries.length ? "Files, " + browser.entries[browser.idx] : "No MIDI files");
}

function scrollBrowser(delta) {
    const n = browser.entries.length;
    if (!n) return;
    browser.idx = Math.max(0, Math.min(n - 1, browser.idx + delta));
    if (browser.idx < browser.top) browser.top = browser.idx;
    if (browser.idx >= browser.top + LIST_ROWS) browser.top = browser.idx - LIST_ROWS + 1;
}

function browserSelect() {
    const name = browser.entries[browser.idx];
    if (!name) return;
    if (name === "../") {
        openDir(parentDir(browser.dir), baseName(browser.dir) + "/");
    } else if (name.endsWith("/")) {
        openDir(browser.dir + "/" + name.slice(0, -1), null);
    } else {
        if (loadFile(browser.dir + "/" + name)) {
            browser.open = false;
            knob8Remainder = 0;
        }
    }
}

function loadFile(path, showLoadingToast = true) {
    releasePreviewPads();
    pendingSong = null;
    /* "load" is reserved by the overtake host for loading a DSP plugin. */
    const write = typeof host_module_set_param_blocking === "function" ?
        host_module_set_param_blocking :
        (typeof host_module_set_param === "function" ? host_module_set_param : null);
    if (!write || write("file_path", path) === false) {
        showToast("Cannot load file: DSP unavailable");
        return false;
    }
    lastFile = path;
    propertyCount = null;
    propertyLines = [];
    propertiesScroll = 0;
    playingNotes = [];
    updatePlaylistBounds();
    st.abLoop = 0;
    copyPressedAt = null;
    if (showLoadingToast && screen !== 0) {
        const name = baseName(path);
        showToast("Loading " + name, ["Loading", ...wrapWords(name, 19, 3)]);
    }
    else {
        if (showLoadingToast) announce("Loading " + baseName(path));
        if (toast.text.startsWith("Loading ")) toast = { text: "", lines: null, ticks: 0 };
    }
    return true;
}

function playlistFile(direction, shuffle = false) {
    if (!lastFile) return null;
    const dir = parentDir(lastFile);
    const files = browserEntries(readDir(dir), (name) => isDirectory(dir + "/" + name), true)
        .filter((name) => !name.endsWith("/"));
    const name = nextPlaylistItem(files, baseName(lastFile), shuffle ? 0 : direction,
                                  playMode === PLAY_REPEAT_ALL);
    return name ? dir + "/" + name : null;
}

function updatePlaylistBounds() {
    playlistHasPrevious = false;
    playlistHasNext = false;
    if (!lastFile) return;
    const dir = parentDir(lastFile);
    const files = browserEntries(readDir(dir), (name) => isDirectory(dir + "/" + name), true)
        .filter((name) => !name.endsWith("/"));
    const index = files.indexOf(baseName(lastFile));
    playlistHasPrevious = index > 0;
    playlistHasNext = index >= 0 && index < files.length - 1;
}

function advancePlaylist() {
    let path = null;
    if (playMode === PLAY_NEXT) path = playlistFile(1);
    else if (playMode === PLAY_SHUFFLE) path = playlistFile(1, true);
    else if (playMode === PLAY_REPEAT_ALL) path = playlistFile(1);
    if (path) queueSong(path, true);
}

function queueSong(path, showLoadingToast) {
    if (!songGapMs) return loadFile(path, showLoadingToast);
    releasePreviewPads();
    setDsp("transport", "stop");
    st.playing = false;
    playingNotes = [];
    pendingSong = { path, showLoadingToast, at: Date.now() + songGapMs };
}

function stepPlaylist(direction) {
    const path = playlistFile(direction);
    if (path) queueSong(path, true);
    else showToast(direction < 0 ? "No previous song" : "No next song");
}

/* ---------- Actions ---------- */

function selectChannel(c) {
    c = Math.max(0, Math.min(15, c));
    if (selCh !== c) releasePreviewPads();
    selCh = selCh === c && screen !== NOTES_SCREEN ? -1 : c;
    playingNotes = [];
    if (selCh < 0) {
        announce("No part selected");
        return;
    }
    const ch = st.channels[selCh];
    announce("Channel " + (selCh + 1) + ", " + programName(selCh, ch.program));
}

function changeScreen(delta) {
    let next = Math.max(0, Math.min(SCREENS.length - 1, screen + delta));
    if (screen === SETTINGS_SCREEN && !settingsFocused && delta < 0)
        next = settingsReturnScreen;
    if (next === screen) return;
    releasePreviewPads();
    knob8Remainder = 0;
    if (next === SETTINGS_SCREEN) settingsReturnScreen = screen;
    screen = next;
    settingsFocused = false;
    heldPads.clear();
    ledRepaint = 0;
    playingNotes = [];
    notesUnavailable = false;
    lastFrame = "";
    announce(SCREENS[screen]);
}

function adjustSetting(delta) {
    if (!delta) return;
    if (settingsIndex === 0) {
        const options = [1, 0];
        const current = options.indexOf(defaultOutput);
        defaultOutput = options[Math.max(0, Math.min(options.length - 1, current + delta))];
    } else if (settingsIndex === 1) {
        // Toast periods: 1 second (1000) to 5 seconds (5000)
        messagePeriodMs = Math.max(1000, Math.min(5000,
            messagePeriodMs + delta * MESSAGE_PERIOD_STEP_MS));
    } else if (settingsIndex === 2) {
        detailedPicker = delta > 0;
    } else if (settingsIndex === 3) {
        parameterDisplay = delta > 0 ? "Dial" : "Bars";
    } else if (settingsIndex === 4) {
        songGapMs = Math.max(0, Math.min(2000, songGapMs + delta * 100));
    } else if (settingsIndex === 5) {
        speedDefault = delta > 0 ? "BPM" : "Percentage";
        speedMode = speedDefault;
    } else {
        defaultPlayback = Math.max(PLAY_ONCE, Math.min(PLAY_MODE_NAMES.length - 1, defaultPlayback + delta));
    }
    saveSettings();
}

function settingValues() {
    return [
        defaultOutput ? "USB" : "Move",
        (messagePeriodMs / 1000).toFixed(1) + " s",
        detailedPicker ? "Detailed" : "Standard",
        parameterDisplay,
        (songGapMs / 1000).toFixed(1) + " s",
        speedDefault,
        PLAY_MODE_NAMES[defaultPlayback],
    ];
}

function cycleMode(c) {
    const m = nextMode(st.channels[c].mode);
    st.channels[c].mode = m;
    setDsp("ch." + c + ".mode", m);
    announce("Channel " + (c + 1) + " " + MODE_NAMES[m]);
}

function handlePad(note, down) {
    const pos = padPos(note);
    if (!pos) return;
    if (pos.row === ROW_PART_LOW || pos.row === ROW_PART_HIGH) {
        const c = pos.col + (pos.row === ROW_PART_HIGH ? 8 : 0);
        if (down) {
            selectChannel(c);
            heldPads.set(note, tickCount);
        } else {
            const pressedAt = heldPads.get(note);
            heldPads.delete(note);
            if (pressedAt !== undefined && tickCount - pressedAt >= PAD_RESET_TICKS) {
                selCh = c;
                resetChannel(c);
            }
        }
        return;
    }
    if (!down) return;
    const c = pos.col + (pos.row === ROW_MODE_HIGH ? 8 : 0);
    if (pos.row === ROW_MODE_LOW || pos.row === ROW_MODE_HIGH) {
        if (shiftHeld) clearModes();
        else cycleMode(c);
    }
}

function handleNotePad(note, down) {
    if (!down) {
        const preview = previewPads.get(note);
        if (preview) {
            setDsp("preview_off." + preview.channel + "." + preview.pitch, 0);
            previewPads.delete(note);
        }
        return;
    }
    if (previewPads.has(note)) return;
    if (selCh < 0) {
        showToast("Select a part first");
        return;
    }
    if (typeof host_module_set_param !== "function") {
        showToast("Note preview unavailable");
        return;
    }
    const pitch = notePadPitch(note, noteOctave);
    setDsp("preview_on." + selCh + "." + pitch, 100);
    previewPads.set(note, { channel: selCh, pitch });
}

function releasePreviewPads() {
    for (const preview of previewPads.values())
        setDsp("preview_off." + preview.channel + "." + preview.pitch, 0);
    previewPads.clear();
}

function clearModes() {
    for (let c = 0; c < 16; c++) {
        if (st.channels[c].mode !== MODE_ALL) {
            st.channels[c].mode = MODE_ALL;
            setDsp("ch." + c + ".mode", MODE_ALL);
        }
    }
    showToast("All channels on");
}

function resetChannel(c) {
    setDsp("ch." + c + ".reset", 1);
    st.channels[c].ovr = 0;
    st.channels[c].key = 0;
    showToast("Ch " + (c + 1) + " reset to file");
}

function showChannelKnobValue(k, touch = false) {
    if (selCh < 0 || (touch && (screen === 1 || screen === 2 || screen === 3 || screen === NOTES_SCREEN))) return;
    const ch = st.channels[selCh];
    if (k === 0) {
        if (!touch && (screen === 1 || screen === 2)) return;
        const part = "Part " + (selCh + 1);
        const name = programName(selCh, ch.program);
        showToast(part + ", " + name, [part, name]);
        return;
    }
    if (k < 1 || k > 5 ||
        (touch ? screen === 1 || screen === 2 || screen === 3 || screen === NOTES_SCREEN :
                 screen === 3)) return;
    const fields = ["", "volume", "pan", "reverb", "chorus", "key"];
    const field = fields[k];
    const names = { volume: "Volume", pan: "Pan", reverb: "Reverb",
                    chorus: "Chorus", key: "Key shift" };
    const value = field === "pan" ? panName(ch.pan) :
        (field === "key" ? keyName(ch.key) : String(ch[field]));
    if (touch) {
        showToast(names[field] + ", " + value, [names[field] + ": " + value, "Reset: tap again"]);
        return;
    }
    showToast(names[field] + ", " + value, [names[field], value]);
}

function paramTouchAllowed() {
    return selCh >= 0 && !(screen === 1 || screen === 2 || screen === 3 || screen === NOTES_SCREEN);
}

function touchParam(k) {
    if (!paramTouchAllowed()) {
        paramTouch = null;
        return;
    }
    const arm = paramReset[k];
    paramReset[k] = null;
    if (arm && arm.ch === selCh && Date.now() < arm.until) {
        const resetField = ["", "volume", "pan", "reverb", "chorus", "key"][k];
        setDsp("ch." + selCh + ".reset." + resetField, 1);
        if (resetField === "key") st.channels[selCh].key = 0;
        else st.channels[selCh].ovr &= ~(1 << FIELD_KEYS.indexOf(resetField));
        poll();
        paramTouch = { k, adjusted: false, reset: true };
        showChannelKnobValue(k);
        const lines = toast.lines;
        const text = lines[0] + ": " + lines[1];
        toast = { text, lines: [text], ticks: toast.ticks };
        return;
    }
    paramTouch = { k, adjusted: false, reset: false };
    showChannelKnobValue(k, true);
}

function releaseParam(k) {
    if (!paramTouch || paramTouch.k !== k) return;
    if (!paramTouch.adjusted && !paramTouch.reset)
        paramReset[k] = { ch: selCh, until: Date.now() + messagePeriodMs };
    paramTouch = null;
}

function knob8Steps(delta) {
    knob8Remainder += delta;
    const steps = Math.trunc(knob8Remainder / KNOB8_DIVISOR);
    knob8Remainder -= steps * KNOB8_DIVISOR;
    return steps;
}

function turnKnob(k, delta) {
    if (!delta) return;
    if (k === 7 && browser.open) {
        const adjustedDelta = knob8Steps(delta);
        if (!adjustedDelta) return;
        const index = alphabetIndex(browser.entries, browser.idx, adjustedDelta > 0 ? 1 : -1);
        scrollBrowser(index - browser.idx);
        if (browser.entries.length) announce(browser.entries[browser.idx]);
        return;
    }
    if (k === 7) {
        const adjustedDelta = knob8Steps(delta);
        if (!adjustedDelta) return;
        if (screen === NOTES_SCREEN) {
            noteOctave = Math.max(0, Math.min(8, noteOctave + adjustedDelta));
            ledRepaint = 0;
            lastFrame = "";
        } else if (screen === 1 && selCh >= 0 && selCh !== 9) {
            const program = st.channels[selCh].program;
            const target = familyJump(program, adjustedDelta);
            if (target === null) return;
            const w = { key: "ch." + selCh + ".program", value: target, field: "program" };
            applyWrite(st, selCh, w);
            setDsp(w.key, w.value);
            const family = familyName(target);
            showToast("Instrument Family, " + family, ["Instrument Family", family]);
        } else if (screen === PROPERTIES_SCREEN) {
            scrollProperties(adjustedDelta);
        } else if (screen === SETTINGS_SCREEN && settingsFocused) {
            settingsIndex = Math.max(0, Math.min(SETTING_NAMES.length - 1, settingsIndex + adjustedDelta));
            lastFrame = "";
        }
        return;
    }
    if (k === KNOB_SPEED) {
        if (speedTouchAt !== null) speedAdjustedDuringTouch = true;
        speedResetUntil = 0;
        if (speedMode === "BPM" && !st.bpmX10) {
            showToast("BPM unavailable", ["BPM", "SMPTE/no song"]);
            toast.speed = true;
            return;
        }
        const s = speedMode === "BPM" ? Math.max(25, Math.min(200, st.speed + delta)) :
            speedStep(st.speed, delta);
        if (s !== st.speed) {
            setSpeed(s);
            showSpeedToast(true);
            if (speedTouchAt !== null) {
                toast.ticks = Math.max(toast.ticks, Math.round(messagePeriodMs * TOAST_TICKS / 1000));
            }
        }
        return;
    }
    if (selCh < 0) {
        showToast("Select a part first");
        return;
    }
    if (k >= 1 && k <= 5) {
        paramReset[k] = null;
        if (paramTouch && paramTouch.k === k) paramTouch.adjusted = true;
    }
    const w = knobWrite(st, selCh, k, delta);
    if (!w) return;
    applyWrite(st, selCh, w);
    setDsp(w.key, w.value);
    showChannelKnobValue(k);
}

function showSpeedToast(adjusted = false) {
    updateSpeedToast(adjusted, true);
}

function updateSpeedToast(adjusted, notify) {
    const bpm = st.speed > 0 ? st.bpmX10 / 10 : 0;
    const value = speedMode === "BPM" ?
        (bpm ? bpm.toFixed(1) + " BPM" : "Unavailable") : "Speed: " + st.speed + "%";
    const elapsed = speedTouchAt === null ? 0 : Date.now() - speedTouchAt;
    const holding = !adjusted && speedTouchAt !== null && elapsed >= SPEED_HOLD_DELAY_MS;
    const squares = holding ? (speedHoldHandled ? 3 : Math.min(3,
        Math.floor((elapsed - SPEED_HOLD_DELAY_MS) * 3 / (SPEED_HOLD_MS - SPEED_HOLD_DELAY_MS)))) : null;
    const lines = adjusted ? [value] : holding ?
        [value, "Hold for " + (speedMode === "Percentage" ? "Tempo" : "%")] :
        [value, "Reset: tap again"];
    const changed = toast.text !== value || !toast.lines ||
        toast.lines.join("|") !== lines.join("|") || toast.squares !== squares || !toast.speed;
    toast = { text: value, lines, squares, speed: true,
        ticks: Math.round(messagePeriodMs * TOAST_TICKS / 1000) };
    if (changed) {
        if (notify) announce(value);
        lastFrame = "";
    }
}

function scrollProperties(delta) {
    loadProperties();
    propertiesScroll = Math.max(0, Math.min(Math.max(0, propertyLines.length - 6),
        propertiesScroll + delta));
    lastFrame = "";
}

function loadProperties() {
    if (propertyCount !== null) return;
    const count = getDsp("properties");
    propertyCount = typeof count === "string" && /^\d+$/.test(count) && Number(count) <= 256 ?
        Number(count) : -1;
    propertyLines = [];
    for (let i = 0; i < propertyCount; i++) {
        const value = getDsp("property." + i);
        const text = typeof value === "string" && value ? value : "Cannot read property";
        propertyLines.push(...wrapWords(text, 20, 128));
    }
}

function setSpeed(speed) {
    const previous = st.speed;
    st.speed = speed;
    if (previous) st.bpmX10 = Math.round(st.bpmX10 * speed / previous);
    setDsp("speed", speed);
}

function togglePlay() {
    pendingSong = null;
    if (st.status === STATUS_LOADING) return;
    if (st.status !== STATUS_READY) {
        openBrowser();
        return;
    }
    if (shiftHeld) {
        setDsp("transport", "stop");
        st.playing = false;
        st.posMs = 0;
        showToast("Stop");
        return;
    }
    setDsp("transport", "toggle");
    st.playing = !st.playing;
    announce(st.playing ? "Play" : "Pause");
}

function handleBack() {
    if (browser.open) {
        if (browser.dir !== MIDI_ROOT) {
            browser.idx = 0;
            browser.top = 0;
            lastFrame = "";
            announce("../");
            return;
        }
        browser.open = false;
        return;
    }
    if (screen === SETTINGS_SCREEN) {
        releasePreviewPads();
        screen = settingsReturnScreen;
        settingsFocused = false;
        announce(SCREENS[screen]);
        lastFrame = "";
        return;
    }
    /* Park the tool; playback carries on in the DSP. Shift+Back (handled by
     * the host) exits completely. */
    if (typeof host_suspend_overtake === "function") {
        releasePreviewPads();
        restoreMidiIndicator();
        suspended = true;
        host_suspend_overtake();
    }
}

function hideMidiIndicator() {
    if (savedMidiIndicator === null && typeof midi_indicator_get === "function" &&
        typeof midi_indicator_set === "function") {
        savedMidiIndicator = !!midi_indicator_get();
        if (savedMidiIndicator) midi_indicator_set(0);
    }
}

function restoreMidiIndicator() {
    if (savedMidiIndicator !== null) {
        midi_indicator_set(savedMidiIndicator ? 1 : 0);
        savedMidiIndicator = null;
    }
}

function copyAction(value) {
    const write = typeof host_module_set_param_blocking === "function" ?
        host_module_set_param_blocking :
        (typeof host_module_set_param === "function" ? host_module_set_param : null);
    if (!write || write("ab_loop", value) === false) {
        showToast("Cannot set A-B loop");
        return;
    }
    const before = st.abLoop;
    poll();
    if (value === "clear") showToast("A-B loop off");
    else if (st.abLoop === 2) showToast("A-B loop set");
    else if (st.abLoop === 1 && before === 1) showToast("End must follow A");
    else if (st.abLoop === 1) showToast("Loop start A set");
    else showToast("Cannot mark here");
}

/* ---------- LEDs ---------- */

function refreshLeds() {
    const pads = screen === NOTES_SCREEN && !browser.open ?
        notePadColors(playingNotes, selCh, selCh >= 0 ? st.channels[selCh].program : 0, noteOctave, previewPads) :
        padColors(st, selCh);
    const notes = pads.concat(buttonColors(st, selCh));
    if (ledRepaint < notes.length) {
        /* Re-send in bounded batches: a full resume repaint can overflow the
         * host MIDI queue after its cache has already accepted the writes. */
        for (const [note, color] of notes.slice(ledRepaint, ledRepaint + 8))
            setLED(note, color, true);
        ledRepaint += 8;
    } else {
        for (const [note, color] of notes) setLED(note, color);
    }
    setButtonLED(CC_PLAY, st.playing ? LED.GREEN : (st.status === STATUS_READY ? LED.GREY : LED.OFF));
    setButtonLED(CC_LOOP, st.loop ? WHITE_LED.BRIGHT : WHITE_LED.DIM);
    setButtonLED(CC_MENU, st.output ? WHITE_LED.BRIGHT : WHITE_LED.DIM);
    setButtonLED(CC_BACK, WHITE_LED.MEDIUM);
    setButtonLED(CC_LEFT, st.status === STATUS_READY ? WHITE_LED.MEDIUM : WHITE_LED.OFF);
    setButtonLED(CC_RIGHT, st.status === STATUS_READY ? WHITE_LED.MEDIUM : WHITE_LED.OFF);
    const noteMode = screen === NOTES_SCREEN && !browser.open;
    setButtonLED(CC_UP, (noteMode ? noteOctave < 8 : playlistHasPrevious) ? WHITE_LED.MEDIUM : WHITE_LED.OFF);
    setButtonLED(CC_DOWN, (noteMode ? noteOctave > 0 : playlistHasNext) ? WHITE_LED.MEDIUM : WHITE_LED.OFF);
    setButtonLED(CC_CAPTURE, !browser.open && screen === DISPLAY_SCREEN ? WHITE_LED.BRIGHT : WHITE_LED.OFF);
    const blink = Math.floor(tickCount / 20) % 2 === 0;
    setButtonLED(CC_COPY, st.abLoop === 2 || (st.abLoop === 1 && blink) ?
        WHITE_LED.BRIGHT : WHITE_LED.OFF);
}

/* ---------- Drawing ---------- */

function showFrame(key, draw) {
    const startup = startupMessage();
    const t = startup || (toast.ticks > 0 && !(screen === 0 && toast.text.startsWith("Loading ")) ?
        toast.text : "");
    key += "|" + t + "|" + (startup ? "" : (toast.lines || []).join("|") +
        "|" + toast.speed + "|" + toast.squares);
    if (key === lastFrame) return;
    lastFrame = key;
    clear_screen();
    draw();
    fill_rect(0, 9, 128, 1, 1);
    const start = Math.floor(screen * 128 / SCREENS.length);
    const end = Math.floor((screen + 1) * 128 / SCREENS.length);
    fill_rect(start, 8, end - start, 2, 1);
    drawMessage(t, startup ? null : toast.lines, !startup && toast.speed, toast.squares);
}

function drawMessage(text, forcedLines = null, speed = false, squares = null) {
    if (!text) return;
    const lines = forcedLines ? forcedLines.map((line) => fit(line, 19)) : wrapWords(text, 19, 2);
    if (speed) {
        fill_rect(4, 17, 120, 32, 0);
        draw_rect(4, 17, 120, 32, 1);
        drawCenteredLines(lines, 19, 10);
        if (squares != null) {
            for (let i = 0; i < 3; i++) {
                if (i < squares) fill_rect(50 + i * 10, 39, 7, 7, 1);
                else draw_rect(50 + i * 10, 39, 7, 7, 1);
            }
        }
        return;
    }
    if (lines.length > 2) {
        fill_rect(4, 12, 120, 42, 0);
        draw_rect(4, 12, 120, 42, 1);
        drawCenteredLines(lines, 15, 9);
        return;
    }
    fill_rect(4, 22, 120, 22, 0);
    draw_rect(4, 22, 120, 22, 1);
    if (lines.length < 2) {
        drawCenteredLines(lines, 29, 10);
    } else {
        drawCenteredLines(lines, 24, 10);
    }
}

function drawPlayMark(x, y) {
    for (let col = 0; col < 7; col++) {
        const half = Math.floor((6 - col) / 2);
        fill_rect(x + col, y + 3 - half, 1, half * 2 + 1, 1);
    }
}

function drawPlaybackMark(x, y) {
    if (!st.playing) {
        fill_rect(x, y, 2, 8, 1);
        fill_rect(x + 4, y, 2, 8, 1);
    } else {
        drawPlayMark(x, y);
    }
}

function drawLoopMark(x, y) {
    if (playMode === PLAY_ONCE) {
        drawPlayMark(x, y);
        print(x + 9, y + 1, "1", 1);
    } else if (playMode === PLAY_NEXT) {
        for (let row = 0; row < 3; row++) {
            fill_rect(x, y + row * 3 + 1, 1, 1, 1);
            fill_rect(x + 3, y + row * 3 + 1, 5, 1, 1);
        }
        fill_rect(x + 9, y + 3, 3, 1, 1);
        fill_rect(x + 10, y + 2, 1, 3, 1);
    } else if (playMode === PLAY_SHUFFLE) {
        for (let i = 0; i < 5; i++) {
            fill_rect(x + i, y + i, 1, 1, 1);
            fill_rect(x + i, y + 6 - i, 1, 1, 1);
        }
        fill_rect(x + 4, y, 4, 1, 1);
        fill_rect(x + 7, y, 1, 2, 1);
        fill_rect(x + 4, y + 6, 4, 1, 1);
        fill_rect(x + 7, y + 5, 1, 2, 1);
    } else {
        fill_rect(x + 2, y + 1, 7, 1, 1);
        fill_rect(x + 8, y + 1, 1, 2, 1);
        fill_rect(x + 1, y + 3, 1, 2, 1);
        fill_rect(x + 2, y + 5, 7, 1, 1);
        fill_rect(x, y + 4, 2, 1, 1);
        fill_rect(x + 8, y + 2, 2, 1, 1);
        if (playMode === PLAY_REPEAT_ONE) print(x + 10, y + 1, "1", 1);
    }
}

function drawRoundedBorder(x, y, width, height) {
    fill_rect(x + 2, y, width - 4, 1, 1);
    fill_rect(x + 1, y + 1, width - 2, 1, 1);
    fill_rect(x, y + 2, 1, height - 4, 1);
    fill_rect(x + width - 1, y + 2, 1, height - 4, 1);
    fill_rect(x + 1, y + height - 2, width - 2, 1, 1);
    fill_rect(x + 2, y + height - 1, width - 4, 1, 1);
}

function displayFileName() {
    const file = lastFile ? stripMidiExtension(baseName(lastFile)) : "";
    const name = stripMidiExtension(file || (st.status === STATUS_READY ? st.title : ""));
    return wrapWords(name || "No file loaded", 21, 3);
}

function drawCenteredLines(lines, y, lineHeight, left = 0, width = 128) {
    for (let i = 0; i < lines.length; i++) {
        const text = fit(lines[i], Math.floor(width / 6));
        print(left + Math.max(0, (width - text.length * 6) >> 1), y + i * lineHeight, text, 1);
    }
}

function timelineKey() {
    return [st.posMs, st.lenMs, st.abLoop, abTimes].join("|");
}

function drawTimeline() {
    if (st.lenMs <= 0) return;
    if (st.abLoop === 2 && abTimes) {
        const start = Math.max(0, Math.min(127, Math.floor(abTimes[0] * 128 / st.lenMs)));
        const end = Math.max(start + 1, Math.min(128, Math.floor(abTimes[1] * 128 / st.lenMs)));
        const position = Math.max(start, Math.min(end, Math.floor(st.posMs * 128 / st.lenMs)));
        for (let x = 0; x < start; x += 4) fill_rect(x, 61, 1, 3, 1);
        if (position > start) fill_rect(start, 61, position - start, 3, 1);
        for (let x = end; x < 128; x += 4) fill_rect(x, 61, 1, 3, 1);
    } else {
        const progress = Math.max(0, Math.min(128, Math.floor(128 * st.posMs / st.lenMs)));
        if (progress > 0) fill_rect(0, 61, progress, 3, 1);
    }
}

function drawScrollbar(position, total, visible) {
    const height = 42;
    const innerHeight = height - 2;
    const thumb = Math.max(3, Math.floor(innerHeight * visible / Math.max(visible, total)));
    const maxScroll = Math.max(0, total - visible);
    const top = maxScroll ? Math.round((innerHeight - thumb) * position / maxScroll) : 0;
    draw_rect(123, 13, 4, height, 1);
    fill_rect(124, 14 + top, 2, thumb, 1);
}

function drawHome() {
    const filename = displayFileName();
    const status = st.status === STATUS_LOADING ? "Loading" :
        st.status === STATUS_ERROR ? "Error: " + st.error :
        st.status !== STATUS_READY ? "Stopped" : "";
    const output = st.output ? "USB" : "Move";
    const elapsed = formatTime(st.status === STATUS_READY ? st.posMs : 0);
    const total = formatTime(st.status === STATUS_READY ? st.lenMs : 0);
    const ab = st.abLoop === 2 ? "A..B" :
        st.abLoop === 1 && Math.floor(tickCount / 20) % 2 === 0 ? "A.." : "";
    showFrame("home|" + filename.join("|") + "|" + status + "|" + st.playing + "|" + playMode + "|" +
              output + "|" + elapsed + "|" + total + "|" + ab + "|" + timelineKey(), () => {
        print(0, 0, "Home", 1);
        drawCenteredLines(filename, 12, 8);
        if (status) print(0, 35, fit(status, 21), 1);
        if (st.abLoop === 2 && abTimes) {
            const a = formatTime(abTimes[0]), b = formatTime(abTimes[1]);
            print(0, 43, a, 1);
            print(52, 43, "A..B", 1);
            print(128 - b.length * 6, 43, b, 1);
            drawCenteredLines([elapsed], 52, 8);
        } else {
            drawPlaybackMark(3, 42);
            drawLoopMark(20, 41);
            if (ab) print(47, 42, ab, 1);
            const badgeWidth = output === "USB" ? 27 : 33;
            const badgeX = 127 - badgeWidth;
            drawRoundedBorder(badgeX, 40, badgeWidth, 11);
            print(badgeX + ((badgeWidth - output.length * 6) >> 1), 42, output, 1);
            print(0, 52, elapsed, 1);
            print(128 - total.length * 6, 52, total, 1);
        }
        drawTimeline();
    });
}

function drawInstrument() {
    if (drawNoSelection()) return;
    const name = programName(selCh, st.channels[selCh].program);
    const label = String(st.channels[selCh].program + 1).padStart(3, "0") + " " + name;
    const text = label.length > 63 ? label.slice(0, 62) + "~" : label;
    const lines = [text.slice(0, 21), text.slice(21, 42), text.slice(42, 63)];
    showFrame("instrument|" + selCh + "|" + label, () => {
        print(0, 0, "Part " + String(selCh + 1).padStart(2, "0") + " Instrument", 1);
        for (let i = 0; i < lines.length; i++) print(0, 16 + i * 11, lines[i], 1);
    });
}

function drawParameters() {
    if (drawNoSelection()) return;
    const ch = st.channels[selCh];
    const params = [
        ["Volume", ch.volume, String(ch.volume)],
        ["Pan", ch.pan, panName(ch.pan)],
        ["Reverb", ch.reverb, String(ch.reverb)],
        ["Chorus", ch.chorus, String(ch.chorus)],
    ];
    const key = "parameters|" + parameterDisplay + "|" + selCh + "|" + params.map((p) => p[1]).join(",") +
        "|" + ch.key + "|" + st.speed;
    showFrame(key, () => {
        print(0, 0, "Part " + String(selCh + 1).padStart(2, "0") + " Parameters", 1);
        if (parameterDisplay === "Dial") {
            for (let i = 0; i < params.length; i++) {
                const [name, value, text] = params[i];
                const x = 16 + i * 32, y = 30;
                print(i * 32, 12, name.slice(0, 5), 1);
                for (let point = 0; point < 24; point++) {
                    const angle = (point / 23 * 1.5 + 0.75) * Math.PI;
                    fill_rect(Math.round(x + Math.cos(angle) * 11), Math.round(y + Math.sin(angle) * 11), 1, 1, 1);
                }
                const angle = (value / 127 * 1.5 + 0.75) * Math.PI;
                for (let radius = 0; radius <= 9; radius++)
                    fill_rect(Math.round(x + Math.cos(angle) * radius), Math.round(y + Math.sin(angle) * radius), 1, 1, 1);
                print(i * 32 + 1, 45, text, 1);
            }
            print(0, 56, "Key " + keyName(ch.key) + "  Speed " + st.speed + "%", 1);
            return;
        }
        for (let i = 0; i < params.length; i++) {
            const [name, value, text] = params[i];
            const y = 12 + i * 11;
            print(0, y, fit(name + " " + text, 10), 1);
            draw_rect(61, y + 2, 65, 6, 1);
            if (name === "Pan") {
                fill_rect(62 + Math.round(value / 127 * 60), y + 3, 3, 4, 1);
            } else {
                const width = Math.round(value / 127 * 63);
                if (width > 0) fill_rect(62, y + 3, width, 4, 1);
            }
        }
        print(0, 56, "Key " + keyName(ch.key) + "  Speed " + st.speed + "%", 1);
    });
}

function drawNoSelection() {
    if (selCh >= 0) return false;
    showFrame("unselected|" + screen + (screen === NOTES_SCREEN ? "|" + timelineKey() : ""), () => {
        drawCenteredLines([SCREENS[screen]], 0, 10);
        drawCenteredLines(["No part selected"], 22, 10);
        drawCenteredLines(wrapWords("Press a part pad or button", 21, 2), 36, 10);
        if (screen === NOTES_SCREEN) drawTimeline();
    });
    return true;
}

/* Retained for development; not registered as a navigable screen. */
function drawPartTesting() {
    if (selCh < 0) {
        drawNoSelection();
        return;
    }
    const channel = st.channels[selCh];
    const hasInstrument = (st.chMask & (1 << selCh)) !== 0 || (channel.ovr & (1 << F_PROGRAM)) !== 0;
    const details = hasInstrument ? "P" + String(selCh + 1).padStart(2, "0") + " " +
        programName(selCh, channel.program) : "No instrument set";
    const icon = hasInstrument ? INSTRUMENT_ICONS[channel.program] : null;
    showFrame("part-testing|" + selCh + "|" + channel.program + "|" + hasInstrument, () => {
        print(0, 0, "Part testing", 1);
        drawCenteredLines([fit(details, 21)], 12, 8);
        drawLargePartNumber(String(selCh + 1).padStart(3, "0"), 5, 36);
        if (icon === "upright_piano") drawUprightPiano(88, 28);
    });
}

function drawLargePartNumber(value, x, y) {
    const digits = [
        [14, 17, 19, 21, 25, 17, 14], [4, 12, 4, 4, 4, 4, 14],
        [14, 17, 1, 2, 4, 8, 31], [30, 1, 1, 14, 1, 1, 30],
        [2, 6, 10, 18, 31, 2, 2], [31, 16, 16, 30, 1, 17, 14],
        [6, 8, 16, 30, 17, 17, 14], [31, 1, 2, 4, 8, 8, 8],
        [14, 17, 17, 14, 17, 17, 14], [14, 17, 17, 15, 1, 2, 12],
    ];
    for (let i = 0; i < value.length; i++) {
        const rows = digits[Number(value[i])];
        for (let row = 0; row < rows.length; row++) {
            for (let col = 0; col < 5; col++) {
                if ((rows[row] >> (4 - col)) & 1)
                    fill_rect(x + i * 12 + col * 2, y + row * 2, 2, 2, 1);
            }
        }
    }
}

function drawUprightPiano(x, y) {
    for (let row = 0; row < UPRIGHT_PIANO_ROWS.length; row++) {
        const bits = UPRIGHT_PIANO_ROWS[row] >>> 0;
        let col = 0;
        while (col < 32) {
            if (!((bits >>> (31 - col)) & 1)) {
                col++;
                continue;
            }
            const start = col++;
            while (col < 32 && ((bits >>> (31 - col)) & 1)) col++;
            fill_rect(x + start, y + row, col - start, 1, 1);
        }
    }
}

function drawActivity() {
    const key = "activity|" + activityRows + "|" + st.noteMask + "|" +
        st.channels.map((ch) => ch.activity + ":" + ch.volume + ":" + ch.mode).join(",");
    showFrame(key, () => {
        print(0, 0, "Display", 1);
        if (activityRows) {
            for (let c = 0; c < 16; c++) {
                const x = (c % 8) * 16 + 1;
                const y = c < 8 ? 12 : 38;
                const level = Math.round(channelLevel(st.channels[c]) * 14 / 42);
                draw_rect(x, y, 13, 16, 1);
                if (level > 0) fill_rect(x + 1, y + 15 - level, 11, level, 1);
                print(x + (c < 9 ? 4 : 1), y + 17, String(c + 1), 1);
            }
            return;
        }
        for (let c = 0; c < 16; c++) {
            const x = c * 8 + 1;
            const level = channelLevel(st.channels[c]);
            draw_rect(x, 11, 6, 43, 1);
            if (level > 0) fill_rect(x + 1, 53 - level, 4, level, 1);
            if (hasNotes(st, c) && st.channels[c].mode !== MODE_MUTE) {
                fill_rect(x, 56, 6, 6, 1);
            } else {
                draw_rect(x, 56, 6, 6, 1);
                if (!hasNotes(st, c)) {
                    for (let i = 1; i < 5; i++) {
                        fill_rect(x + i, 56 + i, 1, 1, 1);
                        fill_rect(x + 5 - i, 56 + i, 1, 1, 1);
                    }
                }
            }
        }
    });
}

function drawMain() {
    if (screen === 0) drawHome();
    else if (screen === 1) drawInstrument();
    else if (screen === 2) drawParameters();
    else if (screen === DISPLAY_SCREEN) drawActivity();
    else if (screen === NOTES_SCREEN) drawNotes();
    else if (screen === PROPERTIES_SCREEN) drawProperties();
    else drawSettings();
}

function drawNotes() {
    if (selCh < 0) {
        showFrame("notes-unselected|" + noteOctave + "|" + timelineKey(), () => {
            print(0, 0, "Notes", 1);
            print(128 - ("C" + (noteOctave - 1)).length * 6, 0, "C" + (noteOctave - 1), 1);
            drawCenteredLines(["No part selected"], 12, 8);
            drawCenteredLines(wrapWords("Press a part pad or button", 21, 2), 30, 8);
            drawTimeline();
        });
        return;
    }
    const chord = selCh === 9 ? "Drums" : chordName(playingNotes);
    const channel = st.channels[selCh];
    const hasInstrument = (st.chMask & (1 << selCh)) !== 0 || (channel.ovr & (1 << F_PROGRAM)) !== 0;
    showFrame("notes|" + selCh + "|" + channel.program + "|" + hasInstrument + "|" +
              noteOctave + "|" + notesUnavailable + "|" +
              playingNotes.join(",") + "|" + timelineKey(), () => {
        print(0, 0, "Notes", 1);
        const octave = "C" + (noteOctave - 1);
        print(128 - octave.length * 6, 0, octave, 1);
        const details = hasInstrument ?
            "P" + String(selCh + 1).padStart(2, "0") + " " +
                programName(selCh, channel.program) : "No instrument set";
        drawCenteredLines([fit(details, 21)], 12, 8);
        if (notesUnavailable) print(0, 24, "Notes unavailable", 1);
        else if (playingNotes.length) {
            if (selCh === 9) drawCenteredLines([chord], 30, 10);
            else if (playingNotes.length === 1 || !chord) {
                drawChord(noteName(playingNotes[0]), 30);
            } else {
                drawChord(chord, 27);
                drawCenteredLines(wrapWords(playingNotes.map(noteName).join(" + "), 21, 2), 43, 8);
            }
        }
        else fill_rect(54, 36, 20, 2, 1);
        drawTimeline();
    });
}

function drawChord(text, y = 22) {
    const glyphs = {
        C: [14, 17, 16, 16, 16, 17, 14], D: [30, 17, 17, 17, 17, 17, 30],
        E: [31, 16, 16, 30, 16, 16, 31], F: [31, 16, 16, 30, 16, 16, 16],
        G: [14, 17, 16, 23, 17, 17, 14], A: [14, 17, 17, 31, 17, 17, 17],
        B: [30, 17, 17, 30, 17, 17, 30], "#": [10, 31, 10, 10, 31, 10, 0],
        m: [0, 0, 26, 21, 21, 21, 21], a: [0, 0, 14, 1, 15, 17, 15],
        j: [2, 0, 6, 2, 2, 18, 12], i: [4, 0, 12, 4, 4, 4, 14],
        n: [0, 0, 30, 17, 17, 17, 17], d: [1, 1, 15, 17, 17, 17, 15],
        u: [0, 0, 17, 17, 17, 17, 15], g: [0, 0, 15, 17, 15, 1, 14],
        s: [0, 0, 15, 16, 14, 1, 30], b: [16, 16, 30, 17, 17, 17, 30],
        0: [14, 17, 19, 21, 25, 17, 14], 1: [4, 12, 4, 4, 4, 4, 14],
        2: [14, 17, 1, 2, 4, 8, 31], 3: [30, 1, 1, 14, 1, 1, 30],
        4: [2, 6, 10, 18, 31, 2, 2], 5: [31, 16, 16, 30, 1, 17, 14],
        6: [6, 8, 16, 30, 17, 17, 14], 7: [31, 1, 2, 4, 8, 8, 8],
        8: [14, 17, 17, 14, 17, 17, 14], 9: [14, 17, 17, 15, 1, 2, 12],
        "-": [0, 0, 0, 31, 0, 0, 0],
    };
    const x = Math.floor((128 - text.length * 12 + 2) / 2);
    for (let i = 0; i < text.length; i++) {
        const rows = glyphs[text[i]];
        if (!rows) continue;
        for (let row = 0; row < 7; row++)
            for (let col = 0; col < 5; col++)
                if ((rows[row] >> (4 - col)) & 1)
                    fill_rect(x + i * 12 + col * 2, y + row * 2, 2, 2, 1);
    }
}

function drawProperties() {
    if (st.status === STATUS_LOADING) {
        showFrame("properties-loading", () => {
            print(0, 0, "Properties", 1);
            print(0, 22, "Loading properties", 1);
        });
        return;
    }
    loadProperties();
    const lines = propertyCount < 0 ? ["Properties unavailable"] :
        !propertyCount ? ["No file loaded"] : propertyLines;
    const maxScroll = Math.max(0, lines.length - 6);
    propertiesScroll = Math.min(propertiesScroll, maxScroll);
    const visible = lines.slice(propertiesScroll, propertiesScroll + 6);
    showFrame("properties|" + propertiesScroll + "|" + visible.join("|"), () => {
        print(0, 0, "Properties", 1);
        drawCenteredLines(visible, 12, 8, 0, 120);
        if (propertyCount > 0) drawScrollbar(propertiesScroll, lines.length, 6);
    });
}

function drawSettings() {
    const values = settingValues();
    const labels = ["Default output", "Toast period", "Picker type", "Parameter display", "Song gap", "Speed default", "Default playback"];
    showFrame("settings|" + settingsFocused + "|" + settingsIndex + "|" + values.join("|"), () => {
        print(0, 0, settingsFocused ? "< Settings" : "Settings", 1);
        if (!settingsFocused) {
            fill_rect(54, 2, 5, 1, 1);
            fill_rect(55, 3, 3, 1, 1);
            fill_rect(56, 4, 1, 1, 1);
        }
        if (settingsIndex > 0)
            drawCenteredLines([labels[settingsIndex - 1]], 12, 8, 0, 120);
        draw_rect(0, 22, 121, 22, 1);
        drawCenteredLines([labels[settingsIndex]], 24, 8, 0, 120);
        drawCenteredLines([values[settingsIndex]], 34, 8, 0, 120);
        if (settingsIndex + 1 < labels.length)
            drawCenteredLines([labels[settingsIndex + 1]], 49, 8, 0, 120);
        drawScrollbar(settingsIndex, labels.length, 1);
    });
}

function drawFolderIcon(x, y) {
    fill_rect(x, y, 4, 2, 1);
    draw_rect(x, y + 2, 8, 6, 1);
}

function drawBrowserEntry(name, x, y, selected = false) {
    const folder = name.endsWith("/");
    if (folder) {
        if (selected) fill_rect(x - 1, y - 1, 10, 10, 0);
        drawFolderIcon(x, y);
    }
    const textX = x + (folder ? 10 : 0);
    print(textX, y, fit(name, Math.floor((128 - textX) / 6)), selected ? 0 : 1);
}

function drawBrowser() {
    const rel = browser.dir.indexOf(MIDI_ROOT) === 0 ? "MIDI" + browser.dir.slice(MIDI_ROOT.length) : browser.dir;
    const message = startupError ? startupMessage() : "";
    const frame = "B|" + browser.dir + "|" + browser.idx + "|" + browser.top + "|" +
        browser.entries.length + "|" + detailedPicker + "|" + message;
    if (frame === lastFrame) return;
    lastFrame = frame;

    clear_screen();
    print(0, 0, fit("Files: " + rel + "/", 21), 1);
    draw_rect(0, 9, 128, 1, 1);
    if (!browser.entries.length) {
        print(0, 20, "No MIDI files", 1);
        print(0, 32, "Copy .mid files to", 1);
        print(0, 42, "tools/midi-file-", 1);
        print(0, 52, "player/MIDI", 1);
        drawMessage(message);
        return;
    }
    if (detailedPicker) {
        const selected = browser.entries[browser.idx];
        if (browser.idx > 0) drawBrowserEntry(browser.entries[browser.idx - 1], 6, 12);
        if (selected) {
            const folder = selected.endsWith("/");
            const lines = wrapWords(selected, folder ? 19 : 21, 2);
            draw_rect(0, 22, 128, 22, 1);
            drawCenteredLines(lines, lines.length === 1 ? 29 : 24, 10, folder ? 12 : 0, folder ? 116 : 128);
            if (folder) drawFolderIcon(2, 24);
        }
        if (browser.idx + 1 < browser.entries.length)
            drawBrowserEntry(browser.entries[browser.idx + 1], 6, 48);
        drawMessage(message);
        return;
    }
    for (let r = 0; r < LIST_ROWS; r++) {
        const i = browser.top + r;
        if (i >= browser.entries.length) break;
        const y = 12 + r * 10;
        if (i === browser.idx) {
            fill_rect(0, y - 1, 128, 10, 1);
            drawBrowserEntry(browser.entries[i], 1, y, true);
        } else {
            drawBrowserEntry(browser.entries[i], 1, y);
        }
    }
    drawMessage(message);
}

/* ---------- Lifecycle ---------- */

globalThis.init = function() {
    hideMidiIndicator();
    suspended = false;
    lastFrame = "";
    poll();
    playMode = st.loop ? PLAY_REPEAT_ONE : PLAY_ONCE;
    loadSettings();
    st.output = defaultOutput;
    const write = typeof host_module_set_param_blocking === "function" ?
        host_module_set_param_blocking :
        (typeof host_module_set_param === "function" ? host_module_set_param : null);
    if (!write || write("output", String(defaultOutput)) === false)
        showToast("Cannot apply default output");
    const cur = getDsp("file");
    if (cur) {
        lastFile = cur;
        updatePlaylistBounds();
    }
    const hostPath = typeof globalThis.host_tool_file_path === "string" ? globalThis.host_tool_file_path : "";
    if (st.status === STATUS_EMPTY && hostPath) loadFile(hostPath);
    invalidateLedCache();
    ledRepaint = 0;
    heldPads.clear();
    shiftHeld = false;
    copyPressedAt = null;
    refreshLeds();
    if (st.status === STATUS_EMPTY && !hostPath) openBrowser();
};

globalThis.onResume = function() {
    hideMidiIndicator();
    suspended = false;
    lastFrame = "";
    poll();
    invalidateLedCache();
    ledRepaint = 0;
    heldPads.clear();
    shiftHeld = false;
    copyPressedAt = null;
    speedTouchAt = null;
    /* Start the bounded repaint on tick, after the host finishes restoring
     * the surface and its LED queue. */
};

globalThis.tick = function() {
    if (suspended) return;
    tickCount++;
    if (pendingSong && Date.now() >= pendingSong.at) {
        const next = pendingSong;
        loadFile(next.path, next.showLoadingToast);
    }
    if (copyPressedAt !== null && !copyCleared && tickCount - copyPressedAt >= PAD_RESET_TICKS) {
        copyAction("clear");
        copyCleared = true;
    }
    if (++pollCount >= POLL_EVERY) {
        pollCount = 0;
        poll();
    }
    if (startupErrorTicks > 0 && --startupErrorTicks === 0) startupError = "";
    if (toast.ticks > 0) toast.ticks--;
    if (speedTouchAt !== null) {
        toast.ticks = Math.max(toast.ticks, Math.round(messagePeriodMs * TOAST_TICKS / 1000));
        if (Date.now() - speedTouchAt >= SPEED_HOLD_MS && !speedAdjustedDuringTouch) {
            if (!speedHoldHandled) {
                speedMode = speedMode === "Percentage" ? "BPM" : "Percentage";
                speedHoldHandled = true;
                speedResetUntil = 0;
            }
            updateSpeedToast(false, false);
        } else if (!speedAdjustedDuringTouch) {
            updateSpeedToast(false, false);
        } else {
            updateSpeedToast(true, false);
        }
    } else if (speedResetUntil && Date.now() >= speedResetUntil) {
        speedResetUntil = 0;
        if (toast.speed) toast = { text: "", lines: null, ticks: 0 };
    }
    refreshLeds();
    if (browser.open) drawBrowser();
    else drawMain();
};

globalThis.onMidiMessageInternal = function(data) {
    if (!data) return;
    const status = data[0] | 0;
    const d1 = data[1] | 0;
    const d2 = data[2] | 0;
    const type = status & 0xF0;

    if ((type === 0x90 || type === 0x80) && d1 < 10) {
        if (d1 >= 1 && d1 <= 5) {
            if (type === 0x90 && d2 > 0) touchParam(d1);
            else releaseParam(d1);
        } else if (type === 0x90 && d2 > 0 && d1 === 0) showChannelKnobValue(d1, true);
        if (d1 === KNOB_SPEED) {
            if (type === 0x90 && d2 > 0 && speedTouchAt === null) {
                const now = Date.now();
                speedTouchReset = false;
                if (speedResetUntil && now < speedResetUntil) {
                    setSpeed(100);
                    speedResetUntil = 0;
                    speedTouchReset = true;
                }
                speedTouchAt = now;
                speedHoldHandled = false;
                speedAdjustedDuringTouch = false;
                showSpeedToast(false);
            } else if (type === 0x80 || d2 === 0) {
                speedTouchAt = null;
                if (!speedHoldHandled && !speedAdjustedDuringTouch && !speedTouchReset) {
                    speedResetUntil = Date.now() + messagePeriodMs;
                    showSpeedToast(false);
                } else if (speedTouchReset && !speedHoldHandled && !speedAdjustedDuringTouch) {
                    showSpeedToast(true);
                }
            }
        }
        return;                                             /* capacitive touch */
    }
    if (type === 0xA0 || type === 0xD0) return;                   /* aftertouch */
    if (status >= 0xF0) return;

    if (type === 0x90 || type === 0x80) {
        const down = type === 0x90 && d2 > 0;
        if (d1 >= BUTTON_BASE && d1 < BUTTON_BASE + 16) {
            if (down) selectChannel(d1 - BUTTON_BASE);
            return;
        }
        if (padPos(d1)) {
            if (screen === NOTES_SCREEN && !browser.open) handleNotePad(d1, down);
            else handlePad(d1, down);
            return;
        }
        if (!down) return;
    }
    if (type !== 0xB0) return;

    if (d1 === CC_SHIFT) { shiftHeld = d2 > 0; return; }
    if (d1 === CC_COPY) {
        if (d2 > 0 && copyPressedAt === null) {
            copyPressedAt = tickCount;
            copyCleared = false;
        } else if (d2 === 0 && copyPressedAt !== null) {
            if (!copyCleared) {
                if (st.status === STATUS_READY) copyAction("mark");
                else showToast("Load a song first");
            }
            copyPressedAt = null;
        }
        return;
    }

    if (d1 >= KNOB_CC_FIRST && d1 < KNOB_CC_FIRST + 8) {
        turnKnob(d1 - KNOB_CC_FIRST, decodeDelta(d2));
        return;
    }
    if (d1 === CC_JOG) {
        const delta = decodeDelta(d2);
        if (browser.open) {
            scrollBrowser(delta);
            if (browser.entries.length) announce(browser.entries[browser.idx]);
        } else if (screen === SETTINGS_SCREEN && settingsFocused) {
            adjustSetting(delta);
        } else {
            if (delta) changeScreen(delta > 0 ? 1 : -1);
        }
        return;
    }
    if (d2 === 0) return;                 /* buttons act on press */

    switch (d1) {
    case CC_CAPTURE:
        releasePreviewPads();
        if (!browser.open && screen === DISPLAY_SCREEN) activityRows = !activityRows;
        browser.open = false;
        screen = DISPLAY_SCREEN;
        settingsFocused = false;
        playingNotes = [];
        ledRepaint = 0;
        heldPads.clear();
        lastFrame = "";
        announce(activityRows ? "Display, two rows" : "Display");
        break;
    case CC_JOG_CLICK:
        if (browser.open) browserSelect();
        else if (screen === SETTINGS_SCREEN) {
            settingsFocused = true;
            lastFrame = "";
            announce("Settings focus");
        }
        else if (screen === PROPERTIES_SCREEN) break;
        else openBrowser();
        break;
    case CC_BACK:
        handleBack();
        break;
    case CC_PLAY:
        togglePlay();
        break;
    case CC_LEFT:
    case CC_RIGHT:
        if (st.status === STATUS_READY) {
            const beats = (shiftHeld ? 4 : 1) * SEEK_BEATS * (d1 === CC_LEFT ? -1 : 1);
            setDsp("seek_beats", beats);
        }
        break;
    case CC_UP:
        stepPlaylist(-1);
        return;
    case CC_DOWN:
        stepPlaylist(1);
        return;
    case CC_LOOP:
        playMode = (playMode + 1) % PLAY_MODE_NAMES.length;
        st.loop = playMode === PLAY_REPEAT_ONE;
        setDsp("loop", st.loop ? 1 : 0);
        showToast(PLAY_MODE_NAMES[playMode]);
        break;
    case CC_MENU:
        releasePreviewPads();
        st.output = st.output ? 0 : 1;
        setDsp("output", st.output);
        showToast(st.output ? "Output: USB-A" : "Output: Move");
        break;
    case CC_DELETE:
        releasePreviewPads();
        setDsp("panic", 1);
        showToast("All notes off");
        break;
    default:
        break;
    }
};

globalThis.onMidiMessageExternal = function(_data) {
    /* The player does not consume external MIDI. */
};

globalThis.onUnload = function() {
    releasePreviewPads();
    restoreMidiIndicator();
    /* dsp.so's destroy_instance releases held notes; this covers the case
     * where its queue is discarded before it drains. */
    if (typeof move_midi_inject_to_move === "function") {
        for (let c = 0; c < 16; c++) move_midi_inject_to_move([0x2B, 0xB0 | c, 123, 0]);
    }
};
