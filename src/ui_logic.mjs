/*
 * G.MIDI Player — pure UI helpers.
 *
 * Everything in here is free of host bindings so it can be unit-tested
 * under plain node (tests/test_ui.mjs). ui.js owns the I/O; this file owns
 * the decisions: decoding the DSP's ui_state string, what each pad shows,
 * what each knob writes, and how values are named on screen.
 */

/* ---------- Move hardware ---------- */

export const PAD_BASE = 68;          /* bottom-left pad; rows step by 8 upward */
export const BUTTON_BASE = 16;       /* 16 step buttons select channels 1-16 */
export const ROW_PART_LOW = 3;       /* top row: parts 1-8 */
export const ROW_MODE_LOW = 2;       /* second row: all -> mute -> solo for parts 1-8 */
export const ROW_PART_HIGH = 1;      /* third row: parts 9-16 */
export const ROW_MODE_HIGH = 0;      /* bottom row: all -> mute -> solo for parts 9-16 */

export const KNOB_CC_FIRST = 71;     /* knobs 1-8 = CC 71-78 */
export const KNOB_PROGRAM = 0;
export const KNOB_VOLUME = 1;
export const KNOB_PAN = 2;
export const KNOB_REVERB = 3;
export const KNOB_CHORUS = 4;
export const KNOB_KEY = 5;
export const KNOB_SPEED = 6;

/* Palette indices (schwung src/shared/constants.mjs). */
export const LED = {
    OFF: 0,
    WHITE: 120,        /* White (#FFFFFF) on RGB pads */
    DIM_WHITE: 119,     /* DarkGrey, dimmer than the previous #595959 */
    GREY: 124,          /* DarkGrey2 */
    RED: 127,            /* PureRed */
    GREEN: 126,         /* PureGreen */
    YELLOW: 7,          /* VividYellow */
};
export const WHITE_LED = { OFF: 0, DIM: 16, MEDIUM: 64, BRIGHT: 124 };

export function padNote(row, col) {
    return PAD_BASE + row * 8 + col;
}

export function buttonNote(channel) {
    return BUTTON_BASE + channel;
}

/* Inverse of padNote: { row, col } or null for anything that is not a pad. */
export function padPos(note) {
    if (note < PAD_BASE || note >= PAD_BASE + 32) return null;
    const i = note - PAD_BASE;
    return { row: (i / 8) | 0, col: i % 8 };
}

/* ---------- DSP state ---------- */

export const STATUS_EMPTY = 0;
export const STATUS_LOADING = 1;
export const STATUS_READY = 2;
export const STATUS_ERROR = 3;

export const MODE_ALL = 0;
export const MODE_MUTE = 1;
export const MODE_SOLO = 2;
export const MODE_NAMES = ["All", "Mute", "Solo"];

export const PLAY_ONCE = 0;
export const PLAY_NEXT = 1;
export const PLAY_SHUFFLE = 2;
export const PLAY_REPEAT_ALL = 3;
export const PLAY_REPEAT_ONE = 4;
export const PLAY_MODE_NAMES = ["Play once", "Play next", "Shuffle", "Repeat all", "Repeat one"];

/* Override bits, same order as the DSP's F_* fields. */
export const F_PROGRAM = 0;
export const F_VOLUME = 1;
export const F_PAN = 2;
export const F_REVERB = 3;
export const F_CHORUS = 4;
export const FIELD_KEYS = ["program", "volume", "pan", "reverb", "chorus"];

const DRUM_CH = 9;

export function emptyChannel() {
    return { mode: 0, key: 0, ovr: 0, program: 0, volume: 100, pan: 64,
             reverb: 40, chorus: 0, activity: 0 };
}

export function emptyState() {
    const channels = [];
    for (let i = 0; i < 16; i++) channels.push(emptyChannel());
    return { valid: false, status: STATUS_EMPTY, playing: false, posMs: 0, lenMs: 0,
             bpmX10: 0, speed: 100, loop: false, abLoop: 0, output: 1, chMask: 0, noteMask: 0,
             title: "", error: "", channels };
}

/*
 * Decode the DSP's "ui_state" answer:
 *   v1|status|playing|pos_ms|len_ms|bpm_x10|speed|loop|output|ch_mask|note_mask|title|error|ab_loop#
 *   (older snapshots without the final ab_loop field remain supported)
 *   followed by 16 "mode,key,ovr,program,volume,pan,reverb,chorus,activity" joined by ';'
 * Returns emptyState() (valid=false) for anything malformed.
 */
export function parseUiState(text) {
    const st = emptyState();
    if (typeof text !== "string") return st;
    const hash = text.indexOf("#");
    if (hash < 0) return st;
    const head = text.slice(0, hash).split("|");
    if ((head.length !== 13 && head.length !== 14) || head[0] !== "v1") return st;
    const n = (s) => { const v = parseInt(s, 10); return Number.isFinite(v) ? v : 0; };
    st.status = n(head[1]);
    st.playing = n(head[2]) !== 0;
    st.posMs = n(head[3]);
    st.lenMs = n(head[4]);
    st.bpmX10 = n(head[5]);
    st.speed = n(head[6]);
    st.loop = n(head[7]) !== 0;
    st.output = n(head[8]);
    st.chMask = n(head[9]) & 0xFFFF;
    st.noteMask = n(head[10]) & 0xFFFF;
    st.title = head[11].trim();
    st.error = head[12];
    st.abLoop = head.length === 14 ? n(head[13]) : 0;
    const chans = text.slice(hash + 1).split(";");
    if (chans.length !== 16) return emptyState();
    for (let c = 0; c < 16; c++) {
        const f = chans[c].split(",").map(n);
        if (f.length !== 9) return emptyState();
        st.channels[c] = { mode: f[0], key: f[1], ovr: f[2], program: f[3], volume: f[4],
                           pan: f[5], reverb: f[6], chorus: f[7], activity: f[8] };
    }
    st.valid = true;
    return st;
}

export function anySolo(st) {
    return st.channels.some((ch) => ch.mode === MODE_SOLO);
}

/* Would this channel be heard right now (ignoring whether it has notes)? */
export function isAudible(st, c) {
    const m = st.channels[c].mode;
    if (m === MODE_MUTE) return false;
    if (anySolo(st)) return m === MODE_SOLO;
    return true;
}

export function nextMode(mode) {
    return (mode + 1) % 3;     /* all -> mute -> solo -> all */
}

/* ---------- Pads ---------- */

/*
 * Colour for every pad of the grid, as [note, colour] pairs.
 * The top and bottom halves represent channels 1-8 and 9-16.
 */
export function padColors(st, selCh) {
    const out = [];
    const solo = anySolo(st);
    for (let col = 0; col < 8; col++) {
        const low = col;
        const high = col + 8;
        out.push([padNote(ROW_PART_LOW, col), partColor(st, low, selCh)]);
        out.push([padNote(ROW_MODE_LOW, col), modeColor(st, low, solo)]);
        out.push([padNote(ROW_PART_HIGH, col), partColor(st, high, selCh)]);
        out.push([padNote(ROW_MODE_HIGH, col), modeColor(st, high, solo)]);
    }
    return out;
}

export function hasNotes(st, c) {
    return ((st.noteMask >> c) & 1) !== 0;
}

/* Stock palette approximations: full, resting, selected. No shared RGB remaps. */
export const FAMILY_COLORS = [
    [38, 39, 28], [39, 28, 5], [28, 5, 73], [3, 4, 69],
    [4, 2, 71], [29, 5, 75], [12, 31, 87], [10, 11, 83],
    [11, 12, 85], [13, 44, 45], [26, 24, 115], [24, 111, 112],
    [35, 24, 111], [15, 14, 93], [16, 48, 95], [52, 59, 63],
];

export function familyColors(c, program) {
    return c === DRUM_CH ? [33, 20, 103] : FAMILY_COLORS[Math.max(0, Math.min(15, program >> 3))];
}

export function partColor(st, c, selCh) {
    if (!hasNotes(st, c)) return LED.OFF;
    const ch = st.channels[c];
    const [full, rest, selected] = familyColors(c, ch.program);
    if (c === selCh) return selected;
    const modified = ch.ovr !== 0 || ch.key !== 0;
    return (modified !== (ch.activity > 0)) ? full : rest;
}

function modeColor(st, c, solo) {
    if (!hasNotes(st, c)) return LED.OFF;
    const ch = st.channels[c];
    if (ch.mode === MODE_MUTE) return LED.RED;
    if (ch.mode === MODE_SOLO) return LED.YELLOW;
    if (solo) return LED.GREY;
    return LED.DIM_WHITE;
}

export function buttonColors(st, selCh) {
    return st.channels.map((ch, c) => [buttonNote(c), partColor(st, c, selCh)]);
}

export function channelLevel(ch) {
    if (!ch.activity || ch.volume <= 0) return 0;
    const heldLevel = ch.activity === 2 ? 1 : 0.65;
    return Math.round(42 * ch.volume / 127 * heldLevel);
}

export function decodeNotes(text) {
    if (typeof text !== "string" || !/^[0-9a-f]{32}$/i.test(text)) return null;
    const notes = [];
    for (let word = 0; word < 4; word++) {
        const bits = parseInt(text.slice(word * 8, word * 8 + 8), 16);
        for (let bit = 0; bit < 32; bit++)
            if ((bits >>> bit) & 1) notes.push(word * 32 + bit);
    }
    return notes;
}

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
export function noteName(note) {
    return NOTE_NAMES[note % 12] + (Math.floor(note / 12) - 1);
}

export function notePadPitch(note, octave) {
    const pos = padPos(note);
    return pos ? octave * 12 + pos.row * 5 + pos.col : -1;
}

export function notePadColors(notes, c, program, octave, heldPads) {
    const active = new Set(notes);
    const color = familyColors(c, program)[0];
    return Array.from({ length: 32 }, (_, i) => {
        const pad = PAD_BASE + i;
        const pitch = notePadPitch(pad, octave);
        return [pad, heldPads.has(pad) || active.has(pitch) ? LED.WHITE :
            (pitch % 12 === 0 ? color : LED.OFF)];
    });
}

export function chordName(notes) {
    if (notes.length === 1) return noteName(notes[0]).replace(/-?\d+$/, "");
    const pcs = new Set(notes.map((n) => n % 12));
    if (pcs.size < 3) return "";
    const shapes = [
        ["maj", [0, 4, 7]], ["min", [0, 3, 7]], ["dim", [0, 3, 6]], ["aug", [0, 4, 8]],
        ["sus2", [0, 2, 7]], ["sus4", [0, 5, 7]], ["7", [0, 4, 7, 10]],
        ["maj7", [0, 4, 7, 11]], ["min7", [0, 3, 7, 10]], ["m7b5", [0, 3, 6, 10]],
    ];
    const roots = [...pcs].sort((a, b) => a - b);
    const bass = notes.length ? notes[0] % 12 : -1;
    if (roots.includes(bass)) roots.splice(0, 0, roots.splice(roots.indexOf(bass), 1)[0]);
    for (const root of roots)
        for (const [name, intervals] of shapes)
            if (intervals.length === pcs.size && intervals.every((i) => pcs.has((root + i) % 12)))
                return NOTE_NAMES[root] + name;
    return "";
}

export function alphabetIndex(entries, index, direction) {
    const letter = (name) => name.replace(/\/$/, "").charAt(0).toUpperCase();
    const current = letter(entries[index] || "");
    for (let i = index + direction; i >= 0 && i < entries.length; i += direction)
        if (letter(entries[i]) !== current && /^[A-Z]$/.test(letter(entries[i]))) return i;
    return index;
}

/* ---------- Knobs ---------- */

export const DRUM_KITS = [
    [0, "Standard"], [8, "Room"], [16, "Power"], [24, "Electronic"], [25, "TR-808"],
    [32, "Jazz"], [40, "Brush"], [48, "Orchestra"], [56, "SFX"],
];

export function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
}

export const INSTRUMENT_FAMILIES = [
    ["Piano", 0], ["Chrom. Purcussion", 8], ["Organ", 16], ["Guitar", 24],
    ["Bass", 32], ["Solo Strings", 40], ["Ensemble", 48], ["Brass", 56],
    ["Reed", 64], ["Pipe", 72], ["Synth Lead", 80], ["Synth Pad", 88],
    ["Synth Effects", 96], ["Ethnic", 104], ["Percussive", 112], ["Sound Effects", 120],
];

/* Program a family jump lands on, or null at the first/last family. */
export function familyJump(program, direction) {
    if (direction > 0) {
        const next = INSTRUMENT_FAMILIES.find(([, start]) => start > program);
        return next ? next[1] : null;
    }
    for (let i = INSTRUMENT_FAMILIES.length - 1; i >= 0; i--)
        if (INSTRUMENT_FAMILIES[i][1] < program) return INSTRUMENT_FAMILIES[i][1];
    return null;
}

export function familyName(program) {
    let name = INSTRUMENT_FAMILIES[0][0];
    for (const [n, start] of INSTRUMENT_FAMILIES) if (start <= program) name = n;
    return name;
}

/* Step a drum kit program by `delta` kits (snaps to the nearest kit first). */
export function stepDrumKit(program, delta) {
    let idx = 0;
    for (let i = 0; i < DRUM_KITS.length; i++) if (DRUM_KITS[i][0] <= program) idx = i;
    idx = clamp(idx + delta, 0, DRUM_KITS.length - 1);
    return DRUM_KITS[idx][0];
}

/*
 * What a turn of knob `k` (0-based) by `delta` detents writes for channel
 * `c`: { key, value } for host_module_set_param, or null if nothing changes.
 * Knob 7 (speed) is not per channel and is handled by ui.js; knob 8 is unused.
 */
export function knobWrite(st, c, k, delta) {
    if (!delta) return null;
    const ch = st.channels[c];
    const pre = "ch." + c + ".";
    let field, cur, next;
    switch (k) {
    case KNOB_PROGRAM:
        field = "program"; cur = ch.program;
        next = c === DRUM_CH ? stepDrumKit(cur, delta > 0 ? 1 : -1) : clamp(cur + delta, 0, 127);
        break;
    case KNOB_VOLUME: field = "volume"; cur = ch.volume; next = clamp(cur + delta, 0, 127); break;
    case KNOB_PAN:    field = "pan";    cur = ch.pan;    next = clamp(cur + delta, 0, 127); break;
    case KNOB_REVERB: field = "reverb"; cur = ch.reverb; next = clamp(cur + delta, 0, 127); break;
    case KNOB_CHORUS: field = "chorus"; cur = ch.chorus; next = clamp(cur + delta, 0, 127); break;
    case KNOB_KEY:
        if (c === DRUM_CH) return null;  /* transposing drums swaps instruments */
        field = "key"; cur = ch.key; next = clamp(cur + (delta > 0 ? 1 : -1), -24, 24);
        break;
    default:
        return null;
    }
    if (next === cur) return null;
    return { key: pre + field, value: next, field };
}

/* Apply a knobWrite locally so the screen follows the knob before the next poll. */
export function applyWrite(st, c, w) {
    const ch = st.channels[c];
    ch[w.field] = w.value;
    const f = FIELD_KEYS.indexOf(w.field);
    if (f >= 0) ch.ovr |= 1 << f;
}

export function speedStep(speed, delta) {
    return clamp(speed + delta * 5, 25, 200);
}

/* ---------- Names and formatting ---------- */

export const GM_NAMES = [
    "Acoustic Piano",
    "Bright Piano",
    "Electric Grand",
    "Honky-tonk Piano",
    "Electric Piano 1",
    "Electric Piano 2",
    "Harpsichord",
    "Clavinet",
    "Celesta",
    "Glockenspiel",
    "Music Box",
    "Vibraphone",
    "Marimba",
    "Xylophone",
    "Tubular Bells",
    "Dulcimer",
    "Drawbar Organ",
    "Percussive Organ",
    "Rock Organ",
    "Church Organ",
    "Reed Organ",
    "Accordion",
    "Harmonica",
    "Tango Accordion",
    "Nylon Guitar",
    "Steel Guitar",
    "Jazz Guitar",
    "Clean Guitar",
    "Muted Guitar",
    "Overdriven Gtr",
    "Distortion Gtr",
    "Gtr Harmonics",
    "Acoustic Bass",
    "Fingered Bass",
    "Picked Bass",
    "Fretless Bass",
    "Slap Bass 1",
    "Slap Bass 2",
    "Synth Bass 1",
    "Synth Bass 2",
    "Violin",
    "Viola",
    "Cello",
    "Contrabass",
    "Tremolo Strings",
    "Pizzicato",
    "Orchestral Harp",
    "Timpani",
    "String Ens. 1",
    "String Ens. 2",
    "Synth Strings 1",
    "Synth Strings 2",
    "Choir Aahs",
    "Voice Oohs",
    "Synth Voice",
    "Orchestra Hit",
    "Trumpet",
    "Trombone",
    "Tuba",
    "Muted Trumpet",
    "French Horn",
    "Brass Section",
    "Synth Brass 1",
    "Synth Brass 2",
    "Soprano Sax",
    "Alto Sax",
    "Tenor Sax",
    "Baritone Sax",
    "Oboe",
    "English Horn",
    "Bassoon",
    "Clarinet",
    "Piccolo",
    "Flute",
    "Recorder",
    "Pan Flute",
    "Blown Bottle",
    "Shakuhachi",
    "Whistle",
    "Ocarina",
    "Square Lead",
    "Saw Lead",
    "Calliope Lead",
    "Chiff Lead",
    "Charang Lead",
    "Voice Lead",
    "Fifths Lead",
    "Bass + Lead",
    "New Age Pad",
    "Warm Pad",
    "Polysynth Pad",
    "Choir Pad",
    "Bowed Pad",
    "Metallic Pad",
    "Halo Pad",
    "Sweep Pad",
    "Rain FX",
    "Soundtrack FX",
    "Crystal FX",
    "Atmosphere FX",
    "Brightness FX",
    "Goblins FX",
    "Echoes FX",
    "Sci-fi FX",
    "Sitar",
    "Banjo",
    "Shamisen",
    "Koto",
    "Kalimba",
    "Bagpipe",
    "Fiddle",
    "Shanai",
    "Tinkle Bell",
    "Agogo",
    "Steel Drums",
    "Woodblock",
    "Taiko Drum",
    "Melodic Tom",
    "Synth Drum",
    "Reverse Cymbal",
    "Gtr Fret Noise",
    "Breath Noise",
    "Seashore",
    "Bird Tweet",
    "Telephone Ring",
    "Helicopter",
    "Applause",
    "Gunshot",
];

export function programName(c, program) {
    if (c === DRUM_CH) {
        let name = null;
        for (const [p, n] of DRUM_KITS) if (p === program) name = n;
        return name ? name + " Kit" : "Drum Kit " + (program + 1);
    }
    return GM_NAMES[program] || "Program " + (program + 1);
}

export function panName(pan) {
    if (pan === 64) return "C";
    return pan < 64 ? "L" + (64 - pan) : "R" + (pan - 64);
}

export function keyName(key) {
    return key > 0 ? "+" + key : String(key);
}

export function formatTime(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return m + ":" + (r < 10 ? "0" : "") + r;
}

export function formatBpm(bpmX10) {
    if (!bpmX10) return "";
    return (bpmX10 % 10 === 0 ? String(bpmX10 / 10) : (bpmX10 / 10).toFixed(1)) + " BPM";
}

/* Shorten to `max` characters with a trailing '~' so it fits the 128px screen. */
export function fit(text, max) {
    text = String(text);
    return text.length <= max ? text : text.slice(0, Math.max(0, max - 1)) + "~";
}

/* Wrap at word boundaries where possible and mark text omitted after maxLines. */
export function wrapWords(text, maxChars, maxLines) {
    const words = String(text).trim().split(/\s+/).filter(Boolean);
    if (!words.length) return [""];
    const lines = [];
    let line = "";
    for (const word of words) {
        let rest = word;
        if (line && line.length + 1 + rest.length <= maxChars) {
            line += " " + rest;
            continue;
        }
        if (line) {
            lines.push(line);
            line = "";
        }
        while (rest.length > maxChars) {
            lines.push(rest.slice(0, maxChars));
            rest = rest.slice(maxChars);
        }
        line = rest;
    }
    if (line) lines.push(line);
    if (lines.length > maxLines) {
        lines.length = maxLines;
        lines[maxLines - 1] = lines[maxLines - 1].slice(0, Math.max(0, maxChars - 1)) + "~";
    }
    return lines;
}

/* ---------- File browser ---------- */

export function isMidiFile(name) {
    return /\.(mid|midi|smf|kar|rmi)$/i.test(name);
}

/*
 * Turn a directory listing into browser entries: directories first (with a
 * trailing '/'), then MIDI files, each case-insensitively sorted. Hidden
 * entries are skipped. `isDir(name)` tells directories apart.
 */
export function browserEntries(names, isDir, atRoot) {
    const dirs = [];
    const files = [];
    for (const n of names || []) {
        if (!n || n[0] === ".") continue;
        if (isDir(n)) dirs.push(n + "/");
        else if (isMidiFile(n)) files.push(n);
    }
    const cmp = (a, b) => a.toLowerCase().localeCompare(b.toLowerCase());
    dirs.sort(cmp);
    files.sort(cmp);
    return (atRoot ? [] : ["../"]).concat(dirs, files);
}

export function parentDir(path) {
    const i = path.replace(/\/+$/, "").lastIndexOf("/");
    return i > 0 ? path.slice(0, i) : "/";
}

export function baseName(path) {
    const i = path.lastIndexOf("/");
    return i >= 0 ? path.slice(i + 1) : path;
}

export function stripMidiExtension(name) {
    return String(name).replace(/\.(mid|midi|smf|kar|rmi)$/i, "");
}

export function nextPlaylistItem(files, current, direction, wrap = false, random = Math.random) {
    if (!files.length) return null;
    if (direction === 0) {
        const choices = files.filter((name) => name !== current);
        if (!choices.length) return files[0];
        return choices[Math.min(choices.length - 1, Math.floor(random() * choices.length))];
    }
    const index = files.indexOf(current);
    if (index < 0) return null;
    const next = index + direction;
    if (wrap) return files[(next + files.length) % files.length];
    return next >= 0 && next < files.length ? files[next] : null;
}
