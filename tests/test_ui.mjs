/* Unit tests for src/ui_logic.mjs. Run: node tests/test_ui.mjs */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as L from '../src/ui_logic.mjs';
import * as T from '../src/part_test_assets.mjs';
import * as I from '../src/instrument_icons.mjs';

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const knob8 = (ui, direction, steps = 1) => {
    const value = direction < 0 || direction === 127 ? 127 : 1;
    for (let i = 0; i < steps * 2; i++) ui.midi(0xB0, 78, value);
};

function graphicsPixel(graphics, px, py) {
    let pixel = 0;
    for (const [kind, x, y, width, height, value] of graphics) {
        if (px < x || px >= x + width || py < y || py >= y + height) continue;
        if (kind === "fill" || px === x || px === x + width - 1 || py === y || py === y + height - 1)
            pixel = value;
    }
    return pixel;
}

function stateString(over = {}) {
    const ch = [];
    for (let c = 0; c < 16; c++) ch.push(over[c] || "0,0,0,0,100,64,40,0,0");
    return "v1|2|1|61500|185000|1205|100|1|0|517|513|My Song|#" + ch.join(";");
}

test("padNote / padPos round trip", () => {
    assert.equal(L.padNote(0, 0), 68);
    assert.equal(L.padNote(3, 7), 99);
    for (let n = 68; n < 100; n++) {
        const p = L.padPos(n);
        assert.equal(L.padNote(p.row, p.col), n);
    }
    assert.equal(L.padPos(67), null);
    assert.equal(L.padPos(100), null);
    for (let c = 0; c < 16; c++) assert.equal(L.buttonNote(c), 16 + c);
});

test("parseUiState decodes header and channels", () => {
    const st = L.parseUiState(stateString({ 2: "2,-3,3,33,90,20,10,5,2" }));
    assert.equal(st.valid, true);
    assert.equal(st.status, L.STATUS_READY);
    assert.equal(st.playing, true);
    assert.equal(st.posMs, 61500);
    assert.equal(st.lenMs, 185000);
    assert.equal(st.bpmX10, 1205);
    assert.equal(st.loop, true);
    assert.equal(st.output, 0);
    assert.equal(st.chMask, 517);
    assert.equal(st.title, "My Song");
    assert.deepEqual(st.channels[2], { mode: 2, key: -3, ovr: 3, program: 33, volume: 90,
                                       pan: 20, reverb: 10, chorus: 5, activity: 2 });
});

test("parseUiState rejects malformed input", () => {
    for (const bad of [null, undefined, "", "v1|2", "v2|2|1|0|0|0|100|0|0|0|0|||#",
                       "v1|2|1|0|0|0|100|0|0|0|0|||#1,2,3",
                       stateString().replace(/;[^;]*$/, "")]) {
        assert.equal(L.parseUiState(bad).valid, false, String(bad));
    }
});

test("error text survives", () => {
    const s = "v1|3|0|0|0|0|100|0|0|0|0||Not a MIDI file#" + Array(16).fill("0,0,0,0,100,64,40,0,0").join(";");
    const st = L.parseUiState(s);
    assert.equal(st.valid, true);
    assert.equal(st.status, L.STATUS_ERROR);
    assert.equal(st.error, "Not a MIDI file");
});

test("A-B loop snapshots support both old and extended headers", () => {
    assert.equal(L.parseUiState(stateString()).abLoop, 0);
    for (const ab of [0, 1, 2])
        assert.equal(L.parseUiState(stateString().replace("#", "|" + ab + "#")).abLoop, ab);
    assert.equal(L.emptyState().output, 1);
});

test("solo silences others, mute silences itself", () => {
    const st = L.parseUiState(stateString());
    assert.equal(L.isAudible(st, 0), true);
    st.channels[1].mode = L.MODE_MUTE;
    assert.equal(L.isAudible(st, 1), false);
    st.channels[3].mode = L.MODE_SOLO;
    assert.equal(L.isAudible(st, 0), false);
    assert.equal(L.isAudible(st, 3), true);
    assert.equal(L.nextMode(0), 1);
    assert.equal(L.nextMode(1), 2);
    assert.equal(L.nextMode(2), 0);
});

test("padColors and part buttons reflect selection, modes, and activity", () => {
    const st = L.parseUiState(stateString({ 0: "1,0,0,0,100,64,40,0,2", 9: "2,0,0,0,100,64,40,0,2",
                                            2: "0,2,0,0,100,64,40,0,0" }));
    const map = new Map(L.padColors(st, 0));
    st.noteMask |= 1 << 2;
    const populated = new Map(L.padColors(st, 0));
    assert.equal(map.size, 32);
    assert.equal(map.get(L.padNote(L.ROW_PART_LOW, 0)), 28);
    assert.equal(populated.get(L.padNote(L.ROW_PART_LOW, 2)), 38);
    assert.equal(map.get(L.padNote(L.ROW_MODE_LOW, 0)), L.LED.RED);       /* muted */
    assert.equal(populated.get(L.padNote(L.ROW_MODE_LOW, 2)), L.LED.GREY);
    assert.equal(map.get(L.padNote(L.ROW_PART_HIGH, 1)), 33);     /* ch10 activity */
    assert.equal(map.get(L.padNote(L.ROW_MODE_HIGH, 1)), L.LED.YELLOW);   /* ch10 solo */
    const buttons = new Map(L.buttonColors(st, 0));
    assert.equal(buttons.get(L.buttonNote(0)), 28);
    assert.equal(buttons.get(L.buttonNote(2)), 38);
    assert.equal(buttons.get(L.buttonNote(9)), 33);
});

test("part colors reflect selection, edits, and note-on activity", () => {
    const st = L.parseUiState(stateString());
    st.chMask = 0xFFFF;
    st.noteMask = (1 << 0) | (1 << 1) | (1 << 2) | (1 << 9);
    for (const selCh of [0, 9, 15]) {
        const pads = new Map(L.padColors(st, selCh));
        const buttons = new Map(L.buttonColors(st, selCh));
        for (let c = 0; c < 16; c++) {
            const partRow = c < 8 ? 3 : 1;
            const modeRow = c < 8 ? 2 : 0;
            const [, rest, selected] = L.familyColors(c, st.channels[c].program);
            const expected = L.hasNotes(st, c) ? (c === selCh ? selected : rest) : L.LED.OFF;
            assert.equal(pads.get(68 + partRow * 8 + c % 8), expected);
            assert.equal(buttons.get(16 + c), expected);
            assert.equal(pads.get(68 + modeRow * 8 + c % 8),
                         L.hasNotes(st, c) ? L.LED.DIM_WHITE : L.LED.OFF);
        }
    }
    st.channels[9].ovr = 1;
    assert.equal(new Map(L.padColors(st, 0)).get(77), 33);
    st.channels[9].activity = 1;
    assert.equal(new Map(L.padColors(st, 0)).get(77), 20);
    st.channels[9].activity = 2;
    assert.equal(new Map(L.padColors(st, 0)).get(77), 20);
    st.channels[1].key = 3;
    assert.equal(new Map(L.padColors(st, 0)).get(93), 38);
    st.channels[1].key = 0;
    assert.equal(new Map(L.padColors(st, 0)).get(93), 39);
    assert.equal(L.channelLevel({ activity: 2, volume: 127 }), 42);
    assert.equal(L.channelLevel({ activity: 1, volume: 127 }), 27);
    assert.equal(L.channelLevel({ activity: 2, volume: 0 }), 0);
});

test("note-free pads and buttons stay dark even with selection, modes, overrides, or activity", () => {
    const st = L.emptyState();
    st.chMask = 0xFFFF;
    for (const ch of st.channels) Object.assign(ch, { mode: L.MODE_SOLO, ovr: 31, key: 2, activity: 2 });
    for (const selCh of [0, 9, 15]) {
        assert.ok(L.padColors(st, selCh).every(([, color]) => color === L.LED.OFF));
        assert.ok(L.buttonColors(st, selCh).every(([, color]) => color === L.LED.OFF));
    }
});

test("file-name display strips MIDI extensions", () => {
    for (const ext of ["mid", "MIDI", "smf", "kar", "rmi"])
        assert.equal(L.stripMidiExtension("A song." + ext), "A song");
    assert.equal(L.stripMidiExtension("A song"), "A song");
});

test("word wrapping keeps words together and marks text beyond the line limit", () => {
    assert.deepEqual(L.wrapWords("Majoras Mask - Majoras Wrath", 21, 3),
                     ["Majoras Mask -", "Majoras Wrath"]);
    assert.deepEqual(L.wrapWords("one two three four five six", 9, 2), ["one two", "three~"]);
    assert.deepEqual(L.wrapWords("extraordinarilylongword", 8, 3),
                     ["extraord", "inarilyl", "ongword"]);
});

test("knobWrite: per-channel fields with clamping", () => {
    const st = L.parseUiState(stateString());
    assert.deepEqual(L.knobWrite(st, 0, L.KNOB_PROGRAM, 1), { key: "ch.0.program", value: 1, field: "program" });
    assert.equal(L.knobWrite(st, 0, L.KNOB_PROGRAM, -1), null);           /* already 0 */
    assert.deepEqual(L.knobWrite(st, 4, L.KNOB_VOLUME, 40), { key: "ch.4.volume", value: 127, field: "volume" });
    assert.equal(L.knobWrite(st, 4, L.KNOB_PAN, -3).value, 61);
    assert.equal(L.knobWrite(st, 4, L.KNOB_REVERB, 2).value, 42);
    assert.equal(L.knobWrite(st, 4, L.KNOB_CHORUS, 2).value, 2);
    assert.deepEqual(L.knobWrite(st, 4, L.KNOB_KEY, 5), { key: "ch.4.key", value: 1, field: "key" });
    assert.equal(L.knobWrite(st, 9, L.KNOB_KEY, 1), null);                /* drums never transpose */
    assert.equal(L.knobWrite(st, 0, L.KNOB_SPEED, 1), null);
    assert.equal(L.knobWrite(st, 0, L.KNOB_VOLUME, 0), null);
});

test("drum channel steps through GM kits", () => {
    const st = L.parseUiState(stateString());
    assert.equal(L.knobWrite(st, 9, L.KNOB_PROGRAM, 3).value, 8);
    st.channels[9].program = 25;
    assert.equal(L.knobWrite(st, 9, L.KNOB_PROGRAM, 1).value, 32);
    assert.equal(L.knobWrite(st, 9, L.KNOB_PROGRAM, -1).value, 24);
    assert.equal(L.stepDrumKit(56, 1), 56);
    assert.equal(L.stepDrumKit(30, 0), 25);
    assert.equal(L.programName(9, 25), "TR-808 Kit");
    assert.equal(L.programName(9, 3), "Drum Kit 4");
});

test("applyWrite marks overrides", () => {
    const st = L.parseUiState(stateString());
    L.applyWrite(st, 1, L.knobWrite(st, 1, L.KNOB_PAN, 5));
    assert.equal(st.channels[1].pan, 69);
    assert.equal(st.channels[1].ovr, 1 << L.F_PAN);
    L.applyWrite(st, 1, L.knobWrite(st, 1, L.KNOB_KEY, -1));
    assert.equal(st.channels[1].key, -1);
    assert.equal(st.channels[1].ovr, 1 << L.F_PAN);
});

test("formatting", () => {
    assert.equal(L.GM_NAMES.length, 128);
    assert.equal(L.programName(0, 0), "Acoustic Piano");
    assert.equal(L.programName(0, 127), "Gunshot");
    assert.equal(L.panName(64), "C");
    assert.equal(L.panName(0), "L64");
    assert.equal(L.panName(127), "R63");
    assert.equal(L.keyName(3), "+3");
    assert.equal(L.keyName(-2), "-2");
    assert.equal(L.keyName(0), "0");
    assert.equal(L.formatTime(61500), "1:01");
    assert.equal(L.formatTime(0), "0:00");
    assert.equal(L.formatBpm(1200), "120 BPM");
    assert.equal(L.formatBpm(1205), "120.5 BPM");
    assert.equal(L.formatBpm(0), "");
    assert.equal(L.fit("abcdef", 4), "abc~");
    assert.equal(L.fit("abc", 4), "abc");
    assert.equal(L.speedStep(100, 1), 105);
    assert.equal(L.speedStep(30, -5), 25);
    assert.equal(L.speedStep(195, 5), 200);
});

test("browser entries", () => {
    const names = [".", "..", ".hidden.mid", "b.MID", "a.mid", "notes.txt", "Zdir", "adir", "x.kar"];
    const dirs = new Set(["Zdir", "adir", ".", ".."]);
    assert.deepEqual(L.browserEntries(names, (n) => dirs.has(n), true),
                     ["adir/", "Zdir/", "a.mid", "b.MID", "x.kar"]);
    assert.deepEqual(L.browserEntries(["a.midi"], () => false, false), ["../", "a.midi"]);
    assert.equal(L.parentDir("/a/b/c.mid"), "/a/b");
    assert.equal(L.parentDir("/a"), "/");
    assert.equal(L.baseName("/a/b/c.mid"), "c.mid");
});

test("playlist navigation wraps only when requested and shuffle avoids the current item", () => {
    const files = ["A.mid", "B.mid", "C.mid"];
    assert.equal(L.nextPlaylistItem(files, "B.mid", -1), "A.mid");
    assert.equal(L.nextPlaylistItem(files, "B.mid", 1), "C.mid");
    assert.equal(L.nextPlaylistItem(files, "C.mid", 1), null);
    assert.equal(L.nextPlaylistItem(files, "C.mid", 1, true), "A.mid");
    assert.equal(L.nextPlaylistItem(files, "B.mid", 0, false, () => 0), "A.mid");
    assert.equal(L.nextPlaylistItem(files, "B.mid", 0, false, () => 0.99), "C.mid");
    assert.equal(L.nextPlaylistItem(["B.mid"], "B.mid", 0), "B.mid");
});

/* Run the actual UI with host bindings, not just its pure helpers. */
const uiSource = fs.readFileSync(new URL('../src/ui.js', import.meta.url), 'utf8')
    .replace(/^import[\s\S]*?;\n/gm, '');

function uiHarness({ blocking = false, available = true, accepted = true,
                     status = L.STATUS_READY, error = "", hostPath = "",
                     noteMask = 1, channelMask = 65535, programs = Array(16).fill(0),
                     files = ["Selected Song.mid"], storage = new Map(),
                     storageFailure = "", readFailure = "", folders = new Map(),
                     notes = [], properties = ["MIDI Type 1; GM", "Original BPM: 120.0"] } = {}) {
    const root = "/data/UserData/schwung/modules/tools/g-midi-player/MIDI";
    const path = root + "/Selected Song.mid";
    const writes = [], announcements = [], screen = [], leds = new Map();
    const graphics = [], text = [], ledWrites = [], cache = new Map();
    const queries = [];
    let now = 10000;
    let dropLeds = false;
    const buttons = new Map(), indicatorWrites = [];
    let indicator = true;
    let ab = 0, abStart = 0, abTimes = "500|1000";
    let output = 1;
    const snapshot = (s, title = "", err = "", playing = s === L.STATUS_READY,
                      pos = 0, len = 1500) =>
        `v1|${s}|${playing ? 1 : 0}|${pos}|${len}|1200|100|0|${output}|${channelMask}|${noteMask}|${title}|${err}|${ab}#` +
        programs.map((program) => `0,0,0,${program},100,64,40,0,0`).join(";");
    let current = snapshot(L.STATUS_EMPTY);
    const write = (key, value, kind) => {
        writes.push({ key, value, kind });
        if (!accepted) return false;
        if (key === "file_path") {
            ab = 0;
            current = snapshot(status, "Selected Song", error);
        }
        if (key === "output") {
            output = Number(value);
            current = current.replace(/^(v1(?:\|[^|]*){7})\|[^|]*/, "$1|" + output);
        }
        if (key === "speed") {
            const fields = current.split("|");
            const previous = Number(fields[6]);
            fields[5] = String(Math.round(Number(fields[5]) * Number(value) / previous));
            fields[6] = value;
            current = fields.join("|");
        }
        if (key === "ab_loop") {
            const pos = Number(current.split("|")[3]);
            if (value === "clear") ab = 0;
            else if (!ab) { ab = 1; abStart = pos; }
            else if (ab === 1 && pos > abStart) ab = 2;
            current = current.replace(/\|[012]#/, "|" + ab + "#");
        }
        return true;
    };
    const context = {
        ...L,
        ...T,
        ...I,
        Date: { now: () => now },
        os: {
            readdir: (path) => [folders.get(path) || files, 0],
            stat: (path) => [{ mode: folders.has(path) ? 0o040755 : 0o100644 }, 0],
            rename: (src, dest) => {
                if (storageFailure === "rename") return -1;
                storage.set(dest, storage.get(src));
                storage.delete(src);
                return 0;
            },
            remove: (path) => { storage.delete(path); return 0; },
        },
        std: {
            Error: { ENOENT: 2 },
            open: (path, mode, err = {}) => {
                if (mode === "r" && (!storage.has(path) || readFailure === "open")) {
                    err.errno = readFailure ? 13 : 2;
                    return null;
                }
                if (mode === "w" && storageFailure === "open") return null;
                return {
                    readAsString: () => storage.get(path),
                    puts: (text) => storage.set(path, text),
                    error: () => mode === "w" ? storageFailure === "write" : readFailure === "read",
                    close: () => (mode === "w" ? storageFailure === "close" : readFailure === "close") ? -1 : 0,
                };
            },
        },
        setLED: (note, color, force = false) => {
            if (!force && cache.get(note) === color) return;
            cache.set(note, color);
            ledWrites.push([note, color, force]);
            if (!dropLeds) leds.set(note, color);
        },
        setButtonLED: (cc, color) => buttons.set(cc, color), invalidateLedCache: () => cache.clear(),
        midi_indicator_get: () => indicator,
        midi_indicator_set: (value) => { indicator = !!value; indicatorWrites.push(value); },
        host_suspend_overtake() {},
        decodeDelta: (v) => v < 64 ? v : v - 128,
        announce: (text) => announcements.push(text),
        host_module_get_param: (key) => {
            queries.push(key);
            if (key === "ui_state") return current;
            if (key === "ab_times") return abTimes;
            if (key.startsWith("notes.")) {
                const bits = [0, 0, 0, 0];
                for (const note of notes) bits[note >> 5] = (bits[note >> 5] | (1 << (note % 32))) >>> 0;
                return bits.map((word) => word.toString(16).padStart(8, "0")).join("");
            }
            if (key === "properties") return String(properties.length);
            if (key.startsWith("property.")) return properties[Number(key.slice(9))] || "";
            return "";
        },
        host_tool_file_path: hostPath,
        clear_screen: () => { screen.length = 0; graphics.length = 0; text.length = 0; },
        print: (x, y, value) => { screen.push(value); text.push({ x, y, value }); },
        fill_rect: (...args) => graphics.push(["fill", ...args]),
        draw_rect: (...args) => graphics.push(["rect", ...args]),
    };
    if (available) context.host_module_set_param = (k, v) => write(k, v, "normal");
    if (blocking) context.host_module_set_param_blocking = (k, v) => write(k, v, "blocking");
    vm.runInNewContext(uiSource, context, { filename: 'ui.js' });
    return {
        path, writes, announcements, screen, leds, graphics, text, ledWrites, buttons, indicatorWrites, queries,
        init: () => context.init(),
        click: () => context.onMidiMessageInternal([0xB0, 3, 127]),
        midi: (status, d1, d2) => context.onMidiMessageInternal([status, d1, d2]),
        tick: () => { now += 1000 / 70; context.tick(); },
        frame: () => context.tick(),
        elapse: (ms) => { now += ms; },
        resume: () => context.onResume(),
        unload: () => context.onUnload(),
        setPlayback: (playing, pos, len = 1500) => {
            current = snapshot(L.STATUS_READY, "Selected Song", "", playing, pos, len);
        },
        setAbLoop: (mode, times = "500|1000") => {
            ab = mode;
            abTimes = times;
            current = snapshot(L.STATUS_READY, "Selected Song", "", true, 0, 1500);
        },
        dropLeds: (drop) => { dropLeds = drop; },
        setState: (value) => { current = value; },
        draw: () => { for (let i = 0; i < 2200; i++) { now += 1000 / 70; context.tick(); } },
    };
}

for (const blocking of [false, true]) {
    test(`file picker loads via file_path (${blocking ? "blocking" : "normal"} bridge)`, () => {
        const ui = uiHarness({ blocking });
        ui.init();
        ui.click();
        assert.deepEqual(ui.writes.filter((w) => w.key === "file_path"), [{ key: "file_path", value: ui.path,
                                      kind: blocking ? "blocking" : "normal" }]);
        ui.draw();
        assert.equal(ui.screen[0], "Home");
        assert.equal(ui.screen[1], "Selected Song");
        assert.ok(!ui.screen.includes("Playing"));
        assert.ok(ui.screen.includes("USB"));
        assert.ok(ui.text.some((line) => line.value === "USB" && line.y === 42));
        assert.ok(!ui.screen.includes("No file loaded"));
    });
}

test("host-provided MIDI path uses file_path too", () => {
    const path = "/tmp/host song.mid";
    const ui = uiHarness({ blocking: true, hostPath: path });
    ui.init();
    assert.deepEqual(ui.writes.filter((w) => w.key === "file_path"), [{ key: "file_path", value: path, kind: "blocking" }]);
    ui.draw();
    assert.equal(ui.screen[0], "Home");
    assert.equal(ui.screen[1], "host song");
});

test("MIDI loading errors appear on the main screen", () => {
    const ui = uiHarness({ status: L.STATUS_ERROR, error: "Loader unavailable" });
    ui.init();
    ui.click();
    ui.draw();
    assert.equal(ui.screen[0], "Home");
    assert.ok(ui.screen.includes(L.fit("Error: Loader unavailable", 21)));
});

test("Home wraps and centres song titles", () => {
    const ui = uiHarness({ hostPath: "/tmp/Majoras Mask - Majoras Wrath.mid" });
    ui.init();
    ui.draw();
    const lines = ui.text.filter((t) => t.y === 12 || t.y === 20);
    assert.deepEqual(lines.map((t) => t.value), ["Majoras Mask -", "Majoras Wrath"]);
    assert.deepEqual(lines.map((t) => t.x), [22, 25]);
});

test("Home shows A and B times with a dotted timeline outside the loop", () => {
    const ui = uiHarness();
    ui.init();
    ui.click();
    ui.setAbLoop(2, "500|1000");
    ui.setPlayback(true, 750);
    ui.draw();
    assert.ok(ui.text.some((line) => line.value === "0:00" && line.y === 43 && line.x === 0));
    assert.ok(ui.text.some((line) => line.value === "A..B" && line.y === 43 && line.x === 52));
    assert.ok(ui.text.some((line) => line.value === "0:01" && line.y === 43));
    assert.ok(ui.graphics.some((g) => JSON.stringify(g) === JSON.stringify(["fill", 42, 61, 22, 3, 1])));
    assert.ok(ui.graphics.some((g) => JSON.stringify(g) === JSON.stringify(["fill", 40, 61, 1, 3, 1])));
    assert.ok(ui.graphics.some((g) => JSON.stringify(g) === JSON.stringify(["fill", 85, 61, 1, 3, 1])));
    assert.equal(graphicsPixel(ui.graphics, 63, 62), 1);
    assert.equal(graphicsPixel(ui.graphics, 64, 62), 0);
    assert.ok(ui.text.some((line) => line.value === "0:00" && line.y === 52));
    ui.setPlayback(true, 1000);
    for (let i = 0; i < 3; i++) ui.frame();
    assert.equal(graphicsPixel(ui.graphics, 84, 62), 1);
    ui.setPlayback(true, 500);
    for (let i = 0; i < 3; i++) ui.frame();
    assert.equal(graphicsPixel(ui.graphics, 42, 62), 0);
});

const settingsPath = "/data/UserData/schwung/modules/tools/g-midi-player/settings.json";

test("Notes uses a fourths grid, octave knob and step-button selection", () => {
    assert.deepEqual(L.decodeNotes("00000000900000000800000000000000"), [60, 63, 91]);
    assert.equal(L.decodeNotes("bad"), null);
    assert.equal(L.notePadPitch(68, 4), 48);
    assert.equal(L.notePadPitch(92, 4), 63);
    assert.equal(L.chordName([72, 76, 79]), "Cmaj");
    assert.equal(L.chordName([49]), "C#");
    assert.equal(L.chordName([64, 67, 72]), "Cmaj"); /* inversion */
    assert.equal(L.chordName([60, 63, 67, 70]), "Cmin7");
    const ui = uiHarness({ notes: [48, 52, 55] });
    ui.init();
    ui.click();
    for (let i = 0; i < 4; i++) ui.midi(0xB0, 14, 1);
    ui.draw();
    assert.ok(ui.graphics.some((g) => JSON.stringify(g) === JSON.stringify(["fill", 43, 27, 2, 2, 1])));
    assert.equal(ui.leds.get(68), 120);
    assert.equal(ui.leds.get(92), L.LED.OFF);
    const writes = ui.writes.length;
    ui.midi(0x90, 84, 100); /* normally a mode pad */
    ui.midi(0x90, 92, 100); /* normally selection */
    ui.midi(0x80, 92, 0);
    knob8(ui, 1); /* octave up */
    ui.draw();
    assert.ok(ui.writes.length > writes);
    assert.ok(ui.writes.some((write) => write.key === "preview_on.0.58"));
    assert.ok(ui.writes.some((write) => write.key === "preview_off.0.63"));
    assert.ok(ui.screen.includes("C4"));
    ui.midi(0x90, 25, 100);
    ui.draw();
    assert.equal(ui.screen[0], "Notes");
    assert.ok(ui.screen.some((line) => line.startsWith("P10 Standard")));
    assert.ok(ui.writes.some((write) => write.key === "preview_off.0.58"));
    assert.ok(ui.screen.includes("Drums"));
    assert.ok(!ui.screen.includes("C3 E3 G3"));
    ui.midi(0xB0, 14, 127); /* Display */
    ui.draw();
    const before = ui.queries.filter((q) => q.startsWith("notes.")).length;
    ui.draw();
    assert.equal(ui.queries.filter((q) => q.startsWith("notes.")).length, before);
});

test("Notes shows a centered em dash without a note-list footer while silent", () => {
    const ui = uiHarness();
    ui.init();
    ui.click();
    for (let i = 0; i < 4; i++) ui.midi(0xB0, 14, 1);
    ui.frame();
    assert.ok(ui.graphics.some((g) => JSON.stringify(g) === JSON.stringify(["fill", 54, 36, 20, 2, 1])));
    assert.ok(!ui.text.some((line) => line.y === 54));
});

test("Knob 8 takes two detents per octave step", () => {
    const ui = uiHarness();
    ui.init();
    ui.click();
    for (let i = 0; i < 4; i++) ui.midi(0xB0, 14, 1);
    ui.draw();
    assert.ok(ui.screen.includes("C3"));
    ui.midi(0xB0, 78, 1);
    ui.draw();
    assert.ok(ui.screen.includes("C3"));
    ui.midi(0xB0, 78, 1);
    ui.draw();
    assert.ok(ui.screen.includes("C4"));
    ui.midi(0xB0, 78, 127);
    ui.draw();
    assert.ok(ui.screen.includes("C4"));
    ui.midi(0xB0, 78, 127);
    ui.draw();
    assert.ok(ui.screen.includes("C3"));
});

test("Notes plays held pad pitches and releases them on screen changes", () => {
    const ui = uiHarness({ notes: [72] });
    ui.init();
    ui.click();
    for (let i = 0; i < 4; i++) ui.midi(0xB0, 14, 1);
    ui.draw();
    assert.ok(ui.graphics.some((g) => JSON.stringify(g) === JSON.stringify(["fill", 55, 30, 2, 2, 1])));
    assert.ok(!ui.text.some((line) => line.value === "C5" && line.y === 43));
    ui.midi(0x90, 68, 100);
    assert.ok(ui.writes.some((write) => write.key === "preview_on.0.48" && write.value === "100"));
    ui.frame();
    assert.equal(ui.leds.get(68), 120);
    ui.midi(0x80, 68, 0);
    assert.ok(ui.writes.some((write) => write.key === "preview_off.0.48" && write.value === "0"));
    ui.frame();
    assert.equal(ui.leds.get(68), L.familyColors(0, 0)[0]);
    ui.midi(0x90, 68, 100);
    ui.midi(0xB0, 14, 127);
    assert.ok(ui.writes.filter((write) => write.key === "preview_off.0.48").length >= 2);
});

test("Part testing is inaccessible from navigation while its development code remains", () => {
    assert.equal(I.INSTRUMENT_ICONS.length, 128);
    assert.deepEqual(I.INSTRUMENT_ICONS.slice(0, 6), Array(6).fill("upright_piano"));
    assert.ok(I.INSTRUMENT_ICONS.slice(6).every((icon) => icon === null));
    assert.match(uiSource, /function drawPartTesting\(\)/);
    const ui = uiHarness();
    ui.init();
    ui.click();
    for (const screen of ["Instrument", "Parameters", "Display", "Notes", "Properties", "Settings"]) {
        ui.midi(0xB0, 14, 1);
        ui.draw();
        assert.ok(ui.screen[0].includes(screen), ui.screen[0]);
        assert.ok(!ui.screen.includes("Part testing"));
    }
});

test("Notes heading, part details, note octave, and chord tones follow the issue layout", () => {
    const ui = uiHarness({ notes: [72, 76, 79] });
    ui.init();
    ui.click();
    for (let i = 0; i < 4; i++) ui.midi(0xB0, 14, 1);
    ui.draw();
    assert.equal(ui.screen[0], "Notes");
    assert.ok(ui.screen.includes("P01 Acoustic Piano"));
    assert.ok(ui.graphics.some((g) => JSON.stringify(g) === JSON.stringify(["fill", 43, 27, 2, 2, 1])));
    assert.ok(ui.text.some((line) => line.value === "C5 + E5 + G5" && line.y === 43));

    const singleNote = uiHarness({ notes: [72] });
    singleNote.init();
    singleNote.click();
    for (let i = 0; i < 4; i++) singleNote.midi(0xB0, 14, 1);
    singleNote.draw();
    assert.ok(singleNote.graphics.some((g) => JSON.stringify(g) === JSON.stringify(["fill", 55, 30, 2, 2, 1])));
    assert.ok(!singleNote.text.some((line) => line.value === "C5"));
});

test("Home suppresses track loading toasts while other screens show them", () => {
    const ui = uiHarness({ files: ["Selected Song.mid", "Z.mid"] });
    ui.init();
    ui.click();
    ui.frame();
    assert.equal(ui.screen[0], "Home");
    assert.ok(!ui.screen.includes("Loading"));
    ui.midi(0xB0, 54, 127);
    ui.frame();
    assert.ok(ui.writes.at(-1).value.endsWith("/Z.mid"));
    assert.ok(!ui.screen.includes("Loading"));
    ui.midi(0xB0, 14, 1);
    ui.midi(0xB0, 55, 127);
    ui.frame();
    assert.ok(ui.screen.includes("Loading"));
    assert.ok(ui.screen.includes("Selected Song.mid"));
    ui.midi(0xB0, 14, 127);
    ui.frame();
    assert.equal(ui.screen[0], "Home");
    assert.ok(!ui.screen.includes("Loading"));
});

test("Loading toasts show two or four non-empty lines as filenames require", () => {
    const short = uiHarness();
    short.init();
    short.click();
    short.midi(0xB0, 14, 1);
    short.click();
    short.click();
    short.frame();
    const shortLines = short.text.filter((line) => line.y === 24 || line.y === 34);
    assert.deepEqual(shortLines.map((line) => line.value), ["Loading", "Selected Song.mid"]);

    const ui = uiHarness({ files: ["An exceptionally long MIDI filename.mid"] });
    ui.init();
    ui.click();
    ui.midi(0xB0, 14, 1);
    ui.click();
    ui.click();
    ui.frame();
    const loading = ui.text.filter((line) =>
        ["Loading", "An exceptionally", "long MIDI", "filename.mid"].includes(line.value));
    assert.deepEqual(loading.map((line) => line.value), [
        "Loading", "An exceptionally", "long MIDI", "filename.mid",
    ]);
    assert.deepEqual(loading.map((line) => line.y), [15, 24, 33, 42]);
    assert.ok(loading.every((line) => line.value.length > 0));
});

test("Notes shares the Home progress bar in normal and A-B modes", () => {
    const ui = uiHarness({ notes: [60] });
    ui.init();
    ui.click();
    for (const loop of [false, true]) {
        if (loop) ui.setAbLoop(2);
        ui.setPlayback(true, 750);
        ui.draw();
        const homeBar = ui.graphics.filter((g) => g[2] === 61);
        for (let i = 0; i < 4; i++) ui.midi(0xB0, 14, 1);
        ui.draw();
        assert.deepEqual(ui.graphics.filter((g) => g[2] === 61), homeBar);
        assert.ok(ui.graphics.some((g) => JSON.stringify(g) === JSON.stringify(["fill", 0, 9, 128, 1, 1])));
        assert.ok(ui.graphics.some((g) => JSON.stringify(g) === JSON.stringify(["fill", 73, 8, 18, 2, 1])));
        assert.ok(!ui.text.some((line) => line.y === 54));
        for (let i = 0; i < 4; i++) ui.midi(0xB0, 14, 127);
    }
});

test("Properties uses knob 8 to scroll immutable metadata", () => {
    const ui = uiHarness({ properties: ["Type 1 GM2", "Original track name", "Original program 33",
        "Track 4", "Track 5", "Track 6", "Track 7", "Track 8", "Track 9"] });
    ui.init();
    ui.click();
    for (let i = 0; i < 5; i++) ui.midi(0xB0, 14, 1);
    ui.draw();
    assert.equal(ui.screen[0], "Properties");
    assert.ok(ui.screen.includes("Type 1 GM2"));
    knob8(ui, 1);
    ui.draw();
    assert.ok(ui.screen.includes("Original track name"));
    const firstThumb = ui.graphics.find((g) => g[0] === "fill" && g[1] === 124);
    knob8(ui, 1);
    ui.draw();
    const secondThumb = ui.graphics.find((g) => g[0] === "fill" && g[1] === 124);
    assert.ok(firstThumb && secondThumb && secondThumb[2] > firstThumb[2]);
    assert.ok(ui.screen.includes("Original program 33"));
    knob8(ui, 1, 31);
    ui.draw();
    assert.equal(graphicsPixel(ui.graphics, 124, 14), 0);
    assert.equal(graphicsPixel(ui.graphics, 124, 53), 1);
    knob8(ui, -1, 31);
    ui.draw();
    assert.equal(graphicsPixel(ui.graphics, 124, 14), 1);
    assert.equal(graphicsPixel(ui.graphics, 124, 53), 0);
    ui.midi(0xB0, 14, 1); /* jog navigates screens, not property records */
    ui.draw();
    assert.equal(ui.screen[0], "Settings");
    ui.midi(0xB0, 14, 1);
    ui.draw();
    assert.equal(ui.screen[0], "Settings");
    const reads = ui.queries.filter((q) => q.startsWith("property.")).length;
    ui.draw();
    assert.equal(ui.queries.filter((q) => q.startsWith("property.")).length, reads);
});

test("long property records scroll continuously without repeated DSP reads", () => {
    const tail = "final words retained";
    const ui = uiHarness({ properties: ["one two three four five six seven eight nine ten " +
        "eleven twelve thirteen fourteen fifteen sixteen " + tail] });
    ui.init();
    ui.click();
    for (let i = 0; i < 5; i++) ui.midi(0xB0, 14, 1);
    ui.draw();
    knob8(ui, 1, 3);
    const reads = ui.queries.filter((q) => q.startsWith("property.")).length;
    knob8(ui, 1);
    ui.draw();
    assert.ok(ui.screen.some((line) => line.includes("retained")));
    assert.equal(ui.queries.filter((q) => q.startsWith("property.")).length, reads);
});

test("picker folders have icons, Back focuses parent and knob 8 jumps initials", () => {
    const root = "/data/UserData/schwung/modules/tools/g-midi-player/MIDI";
    const folders = new Map([[root, ["Folder", "A.mid", "B.mid"]],
                             [root + "/Folder", ["A.mid", "Another.mid", "B.mid", "C.mid"]]]);
    const ui = uiHarness({ folders });
    ui.init();
    ui.tick();
    assert.ok(ui.graphics.some((g) => g[0] === "rect" && g[3] === 8 && g[4] === 6));
    ui.click(); /* Folder */
    ui.midi(0xB0, 14, 2);
    ui.midi(0xB0, 51, 127);
    ui.tick();
    assert.ok(ui.screen.includes("../"));
    assert.equal(ui.screen[0], "Files: MIDI/Folder/");
    ui.click(); /* parent */
    knob8(ui, 1); /* A */
    knob8(ui, 1); /* B */
    ui.click();
    assert.ok(ui.writes.at(-1).value.endsWith("/B.mid"));
});

test("Settings use knob 8 for selection, jog for values, and persist defaults", () => {
    const storage = new Map();
    const ui = uiHarness({ storage });
    ui.init();
    ui.click();
    openSettings(ui);
    knob8(ui, 1, 3); /* Parameter display */
    ui.midi(0xB0, 14, 1);
    ui.frame();
    assert.ok(ui.screen.includes("Parameter display"));
    assert.ok(ui.screen.includes("Dial"));
    knob8(ui, 1); /* gap */
    ui.midi(0xB0, 14, 20);
    knob8(ui, 1); /* speed default */
    ui.midi(0xB0, 14, 1);
    knob8(ui, 1); /* default playback */
    ui.midi(0xB0, 14, 4); /* Repeat one */
    const saved = JSON.parse(storage.get(settingsPath));
    assert.equal(saved.version, 3);
    assert.equal(saved.parameterDisplay, "Dial");
    assert.equal(saved.songGapMs, 2000);
    assert.equal(saved.speedDefault, "BPM");
    assert.equal(saved.defaultPlayback, L.PLAY_REPEAT_ONE);
    const restarted = uiHarness({ storage });
    restarted.init();
    assert.ok(restarted.writes.some((w) => w.key === "loop" && w.value === "1"));
    restarted.click();
    restarted.midi(0xB0, 14, 1);
    restarted.midi(0xB0, 14, 1);
    restarted.draw();
    assert.ok(restarted.screen.includes("Volum"), JSON.stringify(restarted.screen));
    assert.ok(!restarted.graphics.some((g) => g[0] === "rect" && g[1] === 61 && g[3] === 65));
    assert.ok(restarted.graphics.every((g) => g[1] >= 0 && g[1] < 128 && g[2] >= 0 && g[2] < 64));
    restarted.midi(0x90, 6, 100);
    restarted.frame();
    assert.ok(restarted.screen.includes("120.0 BPM"));
});

test("speed touch offers reset before a three-second graphical hold countdown", () => {
    const ui = uiHarness();
    ui.init();
    ui.click();
    ui.draw();
    ui.midi(0xB0, 77, 2);
    ui.midi(0x90, 6, 100);
    ui.frame();
    assert.ok(ui.screen.includes("Speed: 110%"));
    assert.ok(ui.text.some((line) => line.value === "Reset: tap again"));
    assert.ok(!ui.graphics.some((g) => g[2] === 39 && g[3] === 7));
    ui.midi(0x80, 6, 0);
    ui.elapse(200);
    ui.midi(0x90, 6, 100);
    assert.equal(ui.writes.at(-1).value, "100");
    ui.midi(0x80, 6, 0);
    ui.elapse(500);
    ui.midi(0x90, 6, 100);
    ui.elapse(499);
    ui.frame();
    assert.ok(ui.screen.includes("Reset: tap again"));
    ui.elapse(1);
    ui.frame();
    assert.ok(ui.screen.includes("Hold for Tempo"));
    for (const x of [50, 60, 70]) {
        assert.ok(ui.graphics.some((g) => JSON.stringify(g) === JSON.stringify(["rect", x, 39, 7, 7, 1])));
        assert.equal(graphicsPixel(ui.graphics, x + 3, 42), 0);
    }
    ui.elapse(833);
    ui.frame();
    assert.equal(graphicsPixel(ui.graphics, 53, 42), 0);
    ui.elapse(1);
    ui.frame();
    assert.equal(graphicsPixel(ui.graphics, 53, 42), 1);
    assert.equal(graphicsPixel(ui.graphics, 63, 42), 0);
    ui.elapse(1665);
    ui.frame();
    assert.ok(ui.screen.includes("Speed: 100%"));
    assert.equal(graphicsPixel(ui.graphics, 63, 42), 1);
    assert.equal(graphicsPixel(ui.graphics, 73, 42), 0);
    ui.elapse(1);
    ui.frame();
    assert.ok(ui.screen.includes("120.0 BPM"));
    assert.ok(ui.screen.includes("Hold for %"));
    assert.equal(graphicsPixel(ui.graphics, 73, 42), 1);
    ui.midi(0x80, 6, 0);
    ui.midi(0xB0, 77, 1);
    ui.frame();
    assert.equal(ui.writes.at(-1).key, "speed");
    assert.equal(ui.writes.at(-1).value, "101");
    assert.ok(ui.screen.includes("121.2 BPM"));
    ui.midi(0x90, 6, 100);
    ui.elapse(500);
    ui.frame();
    assert.ok(ui.screen.includes("Hold for %"));
    ui.elapse(2500);
    ui.frame();
    assert.ok(ui.screen.includes("Speed: 101%"));
    assert.ok(ui.screen.includes("Hold for Tempo"));
    ui.midi(0x80, 6, 0);
});

test("a completed reset does not arm an accidental third-touch reset", () => {
    const ui = uiHarness();
    ui.init();
    ui.click();
    ui.midi(0xB0, 77, 2);
    ui.midi(0x90, 6, 100);
    ui.midi(0x80, 6, 0);
    ui.midi(0x90, 6, 100);
    ui.midi(0x80, 6, 0);
    const count = ui.writes.filter((w) => w.key === "speed").length;
    ui.midi(0x90, 6, 100);
    assert.equal(ui.writes.filter((w) => w.key === "speed").length, count);
    ui.midi(0x80, 6, 0);
});

test("an expired speed reset window does not dismiss a different toast", () => {
    const ui = uiHarness();
    ui.init();
    ui.click();
    ui.midi(0x90, 6, 100);
    ui.midi(0x80, 6, 0);
    ui.elapse(4000);
    for (let i = 0; i < 4; i++) ui.midi(0xB0, 14, 1);
    ui.midi(0xB0, 71, 1);
    ui.elapse(1000);
    ui.frame();
    assert.ok(ui.screen.includes("Part 1"));
});

test("turning speed during touch suppresses the three-second mode switch", () => {
    const ui = uiHarness();
    ui.init();
    ui.click();
    ui.midi(0x90, 6, 100);
    ui.midi(0xB0, 77, 1);
    ui.elapse(3000);
    ui.frame();
    assert.ok(ui.screen.includes("Speed: 105%"));
    assert.ok(!ui.screen.includes("BPM,"));
    ui.midi(0x80, 6, 0);
});

test("song gaps delay automatic and transport selection but not direct picker loads", () => {
    const storage = new Map([[settingsPath, JSON.stringify({
        version: 2, defaultOutput: 1, messagePeriodMs: 5000, detailedPicker: false,
        parameterDisplay: "Bars", songGapMs: 2000, speedDefault: "Percentage",
    })]]);
    const ui = uiHarness({ storage, files: ["Selected Song.mid", "Z.mid"] });
    ui.init();
    ui.click();
    ui.draw();
    const initial = ui.writes.filter((w) => w.key === "file_path").length;
    ui.midi(0xB0, 54, 127);
    assert.equal(ui.writes.at(-1).key, "transport");
    ui.elapse(1999);
    ui.frame();
    assert.equal(ui.writes.filter((w) => w.key === "file_path").length, initial);
    ui.elapse(1);
    ui.frame();
    assert.ok(ui.writes.at(-1).value.endsWith("/Z.mid"));
    ui.click();
    ui.midi(0xB0, 14, 127);
    ui.click();
    assert.ok(ui.writes.at(-1).value.endsWith("/Selected Song.mid"));

    ui.midi(0xB0, 58, 127);
    ui.setPlayback(true, 1000);
    for (let i = 0; i < 3; i++) ui.frame();
    ui.setPlayback(false, 1500);
    for (let i = 0; i < 3; i++) ui.frame();
    const beforeAutomatic = ui.writes.filter((w) => w.key === "file_path").length;
    assert.equal(ui.writes.at(-1).key, "transport");
    ui.elapse(1999);
    ui.frame();
    assert.equal(ui.writes.filter((w) => w.key === "file_path").length, beforeAutomatic);
    ui.elapse(1);
    ui.frame();
    assert.ok(ui.writes.at(-1).value.endsWith("/Z.mid"));
    assert.equal(ui.announcements.filter((message) => message === "Loading Z.mid").length, 2);
});

function openSettings(ui, focus = true) {
    for (let i = 0; i < 7; i++) ui.midi(0xB0, 14, 1);
    if (focus) ui.click();
}

test("Settings navigation is unfocused until clicked and Back exits either state", () => {
    const ui = uiHarness();
    ui.init();
    ui.click();
    openSettings(ui, false);
    ui.draw();
    assert.equal(ui.screen[0], "Settings");
    assert.ok(ui.graphics.some((g) => JSON.stringify(g) === JSON.stringify(["fill", 54, 2, 5, 1, 1])));
    knob8(ui, 1);
    ui.midi(0xB0, 14, 127);
    ui.draw();
    assert.equal(ui.screen[0], "Properties");
    ui.midi(0xB0, 14, 1);
    ui.midi(0xB0, 14, 1);
    ui.click();
    ui.draw();
    assert.equal(ui.screen[0], "< Settings");
    assert.ok(ui.text.every((t) => t.y < 59));
    assert.ok(ui.graphics.some((g) => g[0] === "rect" && g[1] === 0 && g[2] === 22));
    assert.ok(ui.text.some((line) => line.value === "Default output" && line.y === 24));
    assert.ok(!ui.text.some((line) => line.y === 12));
    const firstThumb = ui.graphics.find((g) => g[0] === "fill" && g[1] === 124);
    const announcements = ui.announcements.length;
    knob8(ui, 1);
    ui.draw();
    assert.ok(ui.screen.includes("Toast period"), JSON.stringify(ui.screen));
    const secondThumb = ui.graphics.find((g) => g[0] === "fill" && g[1] === 124);
    assert.ok(firstThumb && secondThumb && secondThumb[2] > firstThumb[2]);
    assert.equal(ui.announcements.length, announcements);
    assert.ok(ui.text.some((line) => line.value === "Default output" && line.y === 12));
    knob8(ui, 1, 31);
    ui.draw();
    assert.ok(ui.text.some((line) => line.value === "Default playback" && line.y === 24));
    assert.ok(!ui.text.some((line) => line.y === 49));
    assert.equal(graphicsPixel(ui.graphics, 124, 14), 0);
    assert.equal(graphicsPixel(ui.graphics, 124, 52), 1);
    knob8(ui, -1, 31);
    ui.draw();
    assert.ok(ui.text.some((line) => line.value === "Default output" && line.y === 24));
    assert.equal(graphicsPixel(ui.graphics, 124, 14), 1);
    assert.equal(graphicsPixel(ui.graphics, 124, 52), 0);
    ui.midi(0xB0, 51, 127);
    ui.draw();
    assert.equal(ui.screen[0], "Properties");
    ui.midi(0xB0, 14, 1);
    ui.midi(0xB0, 14, 1);
    ui.draw();
    assert.equal(ui.screen[0], "Settings");
    ui.midi(0xB0, 51, 127);
    ui.draw();
    assert.equal(ui.screen[0], "Properties");
});

test("every Settings entry can occupy the focus box, including both endpoints", () => {
    const ui = uiHarness();
    ui.init();
    ui.click();
    openSettings(ui);
    const names = ["Default output", "Toast period", "Picker type", "Parameter display",
        "Song gap", "Speed default", "Default playback"];
    for (const direction of [1, 127]) {
        const expected = direction === 1 ? names : [...names].reverse();
        for (const name of expected) {
            ui.draw();
            assert.ok(ui.text.some((line) => line.y === 24 && line.value === name), name);
            knob8(ui, direction, 1);
        }
    }
});

test("Settings persist across a fresh UI instance and apply saved output at startup", () => {
    const storage = new Map();
    const ui = uiHarness({ storage });
    ui.init();
    ui.click();
    openSettings(ui);
    const outputWrites = ui.writes.filter((w) => w.key === "output").length;
    ui.midi(0xB0, 14, 1); /* Move */
    assert.equal(ui.writes.filter((w) => w.key === "output").length, outputWrites);
    knob8(ui, 1); /* toast period */
    ui.midi(0xB0, 14, 118); /* 4.0 seconds */
    knob8(ui, 1); /* picker */
    ui.midi(0xB0, 14, 1); /* Detailed */
    assert.deepEqual(JSON.parse(storage.get(settingsPath)), {
        version: 3, defaultOutput: 0, messagePeriodMs: 4000, detailedPicker: true,
        parameterDisplay: "Bars", songGapMs: 0, speedDefault: "Percentage", defaultPlayback: 0,
    });
    assert.ok(!storage.has(settingsPath + ".tmp"));
    ui.unload();
    const restarted = uiHarness({ storage, blocking: true });
    restarted.init();
    assert.ok(restarted.writes.some((w) => w.key === "output" && w.value === "0" && w.kind === "blocking"));
    restarted.click();
    openSettings(restarted);
    restarted.draw();
    assert.ok(restarted.screen.includes("Default output"));
    assert.ok(restarted.screen.includes("Move"));
    assert.equal(restarted.writes.filter((w) => w.key === "output").length, 1);
});

test("toast duration preserves the configured one-to-five-second range", () => {
    const ui = uiHarness();
    ui.init();
    ui.click();
    ui.midi(0xB0, 14, 1);
    ui.click();
    ui.click();
    ui.tick();
    assert.ok(ui.screen.some((text) => text.startsWith("Loading")));
    for (let i = 0; i < 348; i++) ui.tick();
    assert.ok(ui.screen.some((text) => text.startsWith("Loading")));
    ui.tick();
    assert.ok(!ui.screen.some((text) => text.startsWith("Loading")));
    openSettings(ui);
    knob8(ui, 1);
    ui.midi(0xB0, 14, 65); /* -63 detents */
    ui.draw();
    assert.ok(ui.screen.includes("1.0 s"));
    for (let i = 0; i < 5; i++) ui.midi(0xB0, 14, 63);
    ui.draw();
    assert.ok(ui.screen.includes("5.0 s"));
});

test("missing settings use defaults without reporting a read failure", () => {
    const ui = uiHarness();
    ui.init();
    assert.ok(!ui.announcements.includes("Cannot read settings"));
    assert.equal(ui.writes[0].value, "1");
});

test("invalid or unreadable settings are reported without overwriting the saved file", () => {
    for (const content of ["{", "null", JSON.stringify({
        version: 1, defaultOutput: 1, messagePeriodMs: 0, detailedPicker: false,
    })]) {
        const storage = new Map([[settingsPath, content]]);
        for (const hostPath of ["", "/tmp/host song.mid"]) {
            const ui = uiHarness({ storage, hostPath });
            ui.init();
            assert.ok(ui.announcements.includes("Invalid settings file"));
            ui.tick();
            assert.ok(ui.screen.includes("Invalid settings") && ui.screen.includes("file"),
                      `settings error not visible for ${hostPath || "file browser"}`);
            assert.equal(ui.writes[0].value, "1");
        }
        assert.equal(storage.get(settingsPath), content);
    }
    for (const readFailure of ["open", "read", "close"]) {
        const storage = new Map([[settingsPath, JSON.stringify({
            version: 1, defaultOutput: 0, messagePeriodMs: 5000, detailedPicker: true,
        })]]);
        for (const hostPath of ["", "/tmp/host song.mid"]) {
            const ui = uiHarness({ storage, readFailure, hostPath });
            ui.init();
            assert.ok(ui.announcements.includes("Cannot read settings"));
            ui.tick();
            assert.ok(ui.screen.includes("Cannot read") && ui.screen.includes("settings"),
                      `settings error not visible for ${hostPath || "file browser"}`);
            assert.equal(ui.writes[0].value, "1");
        }
    }
});

test("save failures are visible and preserve the previous settings file", () => {
    const original = JSON.stringify({
        version: 1, defaultOutput: 1, messagePeriodMs: 5000, detailedPicker: false,
    });
    for (const storageFailure of ["open", "write", "close", "rename"]) {
        const storage = new Map([[settingsPath, original]]);
        const ui = uiHarness({ storage, storageFailure });
        ui.init();
        ui.click();
        openSettings(ui);
        ui.click();
        ui.midi(0xB0, 14, 1);
        assert.equal(ui.announcements.at(-1), "Cannot save settings");
        assert.equal(storage.get(settingsPath), original);
        assert.ok(!storage.has(settingsPath + ".tmp"));
    }
});

test("part Instrument footer is blank for populated and unused parts", () => {
    const ui = uiHarness();
    ui.init();
    ui.click();
    ui.midi(0xB0, 14, 1);
    ui.draw();
    assert.ok(!ui.screen.includes("In file"));
    assert.ok(ui.text.every((t) => t.y < 53));
    ui.midi(0x90, 17, 100);
    ui.draw();
    assert.ok(!ui.screen.includes("Unused part"));
    assert.ok(ui.text.every((t) => t.y < 53));
});

test("Settings adjust output and message duration", () => {
    const ui = uiHarness();
    ui.init();
    ui.click();
    for (let i = 0; i < 7; i++) ui.midi(0xB0, 14, 1);
    ui.draw();
    assert.equal(ui.screen[0], "Settings");

    ui.click();
    ui.midi(0xB0, 14, 1);              /* choose Move */
    assert.ok(!ui.writes.some((w) => w.key === "output" && w.value === "0"));
    ui.midi(0xB0, 50, 127);            /* session output toggle */
    assert.ok(ui.writes.some((w) => w.key === "output" && w.value === "0"));
    knob8(ui, 1);                      /* message period */
    ui.midi(0xB0, 14, 126);            /* 4.8 seconds */
    ui.draw();
    assert.ok(ui.screen.includes("4.8 s"));
    assert.ok(!ui.announcements.includes("Move"));
});

test("Detailed picker centers the selection and indents neighboring files", () => {
    const ui = uiHarness({ files: ["Before.mid", "Majoras Mask - Majoras Wrath.mid", "Zulu.mid"] });
    ui.init();
    ui.click();
    openSettings(ui);
    knob8(ui, 1, 2);                  /* File picker type */
    ui.midi(0xB0, 14, 1);              /* Detailed */
    ui.draw();
    assert.ok(ui.screen.includes("Detailed"));
    ui.midi(0xB0, 51, 127);            /* return to Properties */
    for (let i = 0; i < 5; i++) ui.midi(0xB0, 14, 127); /* Home */
    ui.draw();
    assert.equal(ui.screen[0], "Home");
    ui.click();                         /* open file picker */
    ui.midi(0xB0, 14, 1);              /* focus the middle entry */
    ui.draw();
    assert.equal(ui.screen[0], "Files: MIDI/");
    assert.ok(ui.text.some((t) => t.value === "Before.mid" && t.y === 12 && t.x === 6));
    assert.ok(ui.text.some((t) => t.value === "Majoras Mask -" && t.y === 24 && t.x === 22));
    assert.ok(ui.text.some((t) => t.value === "Majoras Wrath.mid" && t.y === 34 && t.x === 13));
    assert.ok(ui.text.some((t) => t.value === "Zulu.mid" && t.y === 48 && t.x === 6));
    assert.ok(ui.graphics.some((g) => g[0] === "rect" && g[1] === 0 && g[2] === 22 &&
        g[3] === 128 && g[4] === 22));
});

test("part knob changes use centered two-line toasts away from their target screens", () => {
    const ui = uiHarness();
    ui.init();
    ui.click();
    for (let i = 0; i < 5; i++) ui.midi(0xB0, 14, 1); /* Properties */
    for (let i = 0; i < 351; i++) ui.tick();
    ui.midi(0xB0, 71, 1); /* program */
    ui.frame();
    assert.ok(ui.text.some((t) => t.value === "Part 1"));
    assert.ok(ui.text.some((t) => t.value === "Bright Piano"));
    assert.ok(ui.graphics.some((g) => g[0] === "rect" && g[1] === 4 && g[2] === 22 &&
        g[3] === 120 && g[4] === 22));

    for (let i = 0; i < 351; i++) ui.tick();
    ui.midi(0xB0, 72, 1); /* volume */
    ui.frame();
    assert.ok(ui.text.some((t) => t.value === "Volume"));
    assert.ok(ui.text.some((t) => t.value === "101"));
    assert.ok(ui.announcements.includes("Volume, 101"));

    for (let i = 0; i < 351; i++) ui.tick();
    const beforeTouch = ui.writes.length;
    ui.midi(0x90, 1, 100); /* capacitive touch on knob 2 */
    ui.frame();
    assert.ok(ui.text.some((t) => t.value === "Volume: 100"));
    assert.ok(ui.text.some((t) => t.value === "Reset: tap again"));
    assert.equal(ui.writes.length, beforeTouch);
    ui.midi(0x80, 1, 0);
    ui.midi(0x90, 1, 100);
    assert.equal(ui.writes.at(-1).key, "ch.0.reset.volume");
    ui.midi(0x80, 1, 0);

    for (let i = 0; i < 351; i++) ui.tick();
    for (let i = 0; i < 4; i++) ui.midi(0xB0, 14, 127); /* Instrument */
    ui.midi(0x90, 0, 100);
    ui.frame();
    assert.ok(ui.screen.includes("Part 01 Instrument"));
    assert.ok(!ui.graphics.some((g) => g[0] === "rect" && g[1] === 4 && g[2] === 22 &&
        g[3] === 120 && g[4] === 22));

    ui.midi(0xB0, 14, 1); /* Parameters */
    ui.midi(0x90, 1, 100);
    ui.frame();
    assert.ok(ui.screen.includes("Part 01 Parameters"));
    assert.ok(!ui.graphics.some((g) => g[0] === "rect" && g[1] === 4 && g[2] === 22 &&
        g[3] === 120 && g[4] === 22));
});

test("playlist boundary indicators reflect the current folder position", () => {
    const root = "/data/UserData/schwung/modules/tools/g-midi-player/MIDI/";
    for (const [file, previous, next] of [
        ["A.mid", false, true], ["B.mid", true, true], ["Z.mid", true, false],
    ]) {
        const ui = uiHarness({ files: ["A.mid", "B.mid", "Z.mid"], hostPath: root + file });
        ui.init();
        assert.equal(ui.buttons.get(55), previous ? L.WHITE_LED.MEDIUM : L.WHITE_LED.OFF);
        assert.equal(ui.buttons.get(54), next ? L.WHITE_LED.MEDIUM : L.WHITE_LED.OFF);
    }
});

for (const options of [{ available: false }, { blocking: true, accepted: false }]) {
    test(`failed file delivery keeps browser open (${JSON.stringify(options)})`, () => {
        const ui = uiHarness(options);
        ui.init();
        ui.click();
        assert.equal(ui.announcements.at(-1), "Cannot load file: DSP unavailable");
        ui.draw();
        assert.equal(ui.screen[0], "Files: MIDI/");
        assert.ok(ui.screen.includes("Selected Song.mid"));
        assert.ok(ui.writes.every((w) => w.key === "file_path" || w.key === "output"));
    });
}

test("jog cycles the views and step buttons select all 16 parts", () => {
    const ui = uiHarness({ noteMask: (1 << 0) | (1 << 9) });
    ui.init();
    ui.click();
    ui.midi(0x90, 25, 100);  /* step button 10 */
    ui.midi(0xB0, 14, 1);    /* Instrument */
    ui.draw();
    assert.equal(ui.screen[0], "Part 10 Instrument");
    assert.ok(ui.screen[1].startsWith("001 Standard"));
    ui.midi(0xB0, 14, 1);    /* Parameters */
    ui.draw();
    assert.equal(ui.screen[0], "Part 10 Parameters");
    assert.ok(ui.screen.includes("Volume 100"));
    ui.midi(0xB0, 14, 1);    /* Activity */
    ui.draw();
    assert.equal(ui.screen[0], "Display");
    assert.ok(!ui.screen.includes("10"));
    assert.equal(ui.leds.get(L.buttonNote(9)), 103);
});

test("family colours keep reserved mode colours separate and selection darker", () => {
    assert.equal(new Set(L.FAMILY_COLORS.map(([full]) => full)).size, 16);
    for (const colors of L.FAMILY_COLORS) {
        assert.equal(new Set(colors).size, 3);
        assert.ok(colors.every((color) => ![0, 7, 120, 127].includes(color)));
    }
    assert.deepEqual(L.familyColors(9, 0), [33, 20, 103]);
    assert.equal(L.LED.DIM_WHITE, 119);
});

test("pads and step buttons toggle selection and guard per-part knobs", () => {
    const ui = uiHarness({ noteMask: 0xFFFF });
    ui.init();
    ui.click();
    ui.midi(0xB0, 14, 1);
    ui.midi(0x90, 92, 100);  /* deselect initially selected part 1 */
    ui.midi(0x80, 92, 0);
    ui.draw();
    assert.ok(ui.screen.includes("No part selected"));
    assert.ok(ui.text.some((line) => line.value === "Press a part pad or" && line.x > 0));
    assert.equal(ui.leds.get(92), 39);
    const before = ui.writes.length;
    for (let cc = 71; cc < 77; cc++) ui.midi(0xB0, cc, 1);
    assert.equal(ui.writes.length, before);
    assert.equal(ui.announcements.at(-1), "Select a part first");
    ui.midi(0xB0, 77, 1);  /* speed still works */
    assert.equal(ui.writes.at(-1).key, "speed");
    ui.midi(0x90, 25, 100);
    ui.draw();
    assert.equal(ui.leds.get(77), 103);
    ui.midi(0x90, 77, 100);  /* same part via its pad */
    ui.midi(0x80, 77, 0);
    ui.midi(0xB0, 14, 1);
    ui.draw();
    assert.ok(ui.screen.includes("No part selected"));
    assert.equal(ui.leds.get(25), 20);
    ui.midi(0x90, 25, 100);
    ui.draw();
    assert.equal(ui.leds.get(25), 103);
});

test("navigation clamps at endpoints and header marker follows each screen", () => {
    const ui = uiHarness();
    ui.init();
    ui.click();
    ui.draw();
    assert.equal(ui.screen[0], "Home");
    for (let s = 0; s < 7; s++) {
        ui.draw();
        assert.ok(ui.graphics.some((g) => JSON.stringify(g) === JSON.stringify(["fill", 0, 9, 128, 1, 1])));
        const start = Math.floor(s * 128 / 7);
        const end = Math.floor((s + 1) * 128 / 7);
        assert.ok(ui.graphics.some((g) => JSON.stringify(g) === JSON.stringify(["fill", start, 8, end - start, 2, 1])));
        ui.midi(0xB0, 14, 1);
    }
    ui.draw();
    assert.equal(ui.screen[0], "Settings");
    assert.ok(ui.graphics.some((g) => JSON.stringify(g) === JSON.stringify(["fill", Math.floor(6 * 128 / 7), 8, 128 - Math.floor(6 * 128 / 7), 2, 1])));
    ui.midi(0xB0, 51, 127);            /* return to Activity */
    for (let i = 0; i < 3; i++) ui.midi(0xB0, 14, 127);
    ui.draw();
    assert.equal(ui.screen[0], "Part 01 Parameters");
    for (let i = 0; i < 5; i++) ui.midi(0xB0, 14, 127);
    ui.draw();
    assert.equal(ui.screen[0], "Home");
});

test("+ and - load the previous and next song in the current folder", () => {
    const ui = uiHarness({ files: ["Z.mid", "Selected Song.mid", "A.mid"] });
    ui.init();
    ui.midi(0xB0, 14, 1);
    ui.click();
    ui.tick();
    assert.equal(ui.buttons.get(55), L.WHITE_LED.MEDIUM);
    assert.equal(ui.buttons.get(54), L.WHITE_LED.MEDIUM);
    ui.midi(0xB0, 55, 127);
    assert.deepEqual(ui.writes.at(-1), {
        key: "file_path", value: "/data/UserData/schwung/modules/tools/g-midi-player/MIDI/A.mid", kind: "normal",
    });
    ui.tick();
    assert.equal(ui.buttons.get(55), L.WHITE_LED.OFF);
    assert.equal(ui.buttons.get(54), L.WHITE_LED.MEDIUM);
    ui.midi(0xB0, 54, 127);
    assert.deepEqual(ui.writes.at(-1), {
        key: "file_path", value: "/data/UserData/schwung/modules/tools/g-midi-player/MIDI/Selected Song.mid", kind: "normal",
    });
    ui.midi(0xB0, 54, 127);
    ui.tick();
    assert.equal(ui.buttons.get(55), L.WHITE_LED.MEDIUM);
    assert.equal(ui.buttons.get(54), L.WHITE_LED.OFF);
});

test("loop button cycles modes and enables DSP looping only for repeat one", () => {
    const ui = uiHarness();
    ui.init();
    ui.click();
    for (let i = 0; i < 5; i++) ui.midi(0xB0, 58, 127);
    assert.deepEqual(ui.writes.filter((write) => write.key === "loop").map((write) => write.value),
                     ["0", "0", "0", "1", "0"]);
    assert.deepEqual(ui.announcements.slice(-5),
                     ["Play next", "Shuffle", "Repeat all", "Repeat one", "Play once"]);
});

test("playlist modes advance automatically when a song ends", () => {
    for (const [modePresses, expectedFile] of [
        [0, "Selected Song.mid"],
        [1, "Z.mid"],
        [2, ["A.mid", "Z.mid"]],
        [3, "Z.mid"],
    ]) {
        const ui = uiHarness({ files: ["A.mid", "Selected Song.mid", "Z.mid"] });
        ui.init();
        ui.midi(0xB0, 14, 1);
        ui.click();
        for (let i = 0; i < modePresses; i++) ui.midi(0xB0, 58, 127);
        for (let i = 0; i < 3; i++) ui.tick();
        ui.setPlayback(true, 1000);
        for (let i = 0; i < 3; i++) ui.tick();
        ui.setPlayback(false, 1500);
        for (let i = 0; i < 3; i++) ui.tick();
        const path = ui.writes.filter((write) => write.key === "file_path").at(-1).value;
        const filename = path.slice(path.lastIndexOf("/") + 1);
        if (Array.isArray(expectedFile)) assert.ok(expectedFile.includes(filename));
        else assert.equal(filename, expectedFile);
        assert.equal(ui.announcements.filter((message) => message.startsWith("Loading ")).length,
                     modePresses > 0 ? 2 : 1);
        if (modePresses > 0) {
            assert.ok(!ui.screen.some((message) => message.startsWith("Loading ")),
                      `automatic transition left loading toast visible: ${JSON.stringify(ui.screen)}`);
        }
    }
});

test("automatic track changes show their loading toast outside Home", () => {
    const ui = uiHarness({ files: ["Selected Song.mid", "Z.mid"] });
    ui.init();
    ui.click();
    ui.draw();
    ui.midi(0xB0, 14, 1);
    ui.midi(0xB0, 58, 127);
    ui.setPlayback(true, 1000);
    for (let i = 0; i < 3; i++) ui.frame();
    ui.setPlayback(false, 1500);
    for (let i = 0; i < 3; i++) ui.frame();
    assert.ok(ui.writes.at(-1).value.endsWith("/Z.mid"));
    assert.ok(ui.screen.includes("Loading"));
    assert.ok(ui.screen.includes("Z.mid"));
});

test("repeat-all advances from the last song back to the first", () => {
    const ui = uiHarness({ files: ["A.mid", "Selected Song.mid", "Z.mid"] });
    ui.init();
    ui.midi(0xB0, 14, 2);
    ui.click();
    for (let i = 0; i < 3; i++) ui.midi(0xB0, 58, 127);
    for (let i = 0; i < 3; i++) ui.tick();
    ui.setPlayback(true, 1000);
    for (let i = 0; i < 3; i++) ui.tick();
    ui.setPlayback(false, 1500);
    for (let i = 0; i < 3; i++) ui.tick();
    assert.ok(ui.writes.filter((write) => write.key === "file_path").at(-1).value.endsWith("/A.mid"));
});

test("long-pressing the selected part resets and reselects it", () => {
    const ui = uiHarness();
    ui.init();
    ui.click();
    ui.midi(0x90, 92, 100);
    ui.draw();
    ui.midi(0x90, 92, 0);  /* velocity-zero note-on also releases */
    assert.deepEqual(ui.writes.at(-1), { key: "ch.0.reset", value: "1", kind: "normal" });
    ui.draw();
    assert.equal(ui.leds.get(92), 28);
});

test("home time is aligned to opposite edges without a slash", () => {
    const ui = uiHarness();
    ui.init();
    ui.click();
    ui.setState(stateString());
    ui.draw();
    assert.deepEqual(ui.text.filter((t) => t.y === 52), [
        { x: 0, y: 52, value: "1:01" }, { x: 104, y: 52, value: "3:05" },
    ]);
});

test("activity uses bounded glyphs for populated, muted and empty parts", () => {
    const ui = uiHarness();
    ui.init();
    ui.click();
    ui.setState(stateString({ 9: "1,0,0,0,100,64,40,0,0" }));
    for (let i = 0; i < 3; i++) ui.midi(0xB0, 14, 1);
    ui.draw();
    assert.deepEqual(ui.screen, ["Display"]);
    assert.ok(ui.graphics.some((g) => JSON.stringify(g) === JSON.stringify(["fill", 1, 56, 6, 6, 1])));
    assert.ok(ui.graphics.some((g) => JSON.stringify(g) === JSON.stringify(["rect", 73, 56, 6, 6, 1])));
    assert.ok(ui.graphics.some((g) => JSON.stringify(g) === JSON.stringify(["rect", 9, 56, 6, 6, 1])));
    assert.ok(ui.graphics.some((g) => JSON.stringify(g) === JSON.stringify(["fill", 10, 57, 1, 1, 1])));
    ui.setState(stateString());
    ui.draw();
    assert.ok(ui.graphics.some((g) => JSON.stringify(g) === JSON.stringify(["fill", 73, 56, 6, 6, 1])));
});

test("resume replays every LED in small batches even when the previous writes were lost", () => {
    const ui = uiHarness({ noteMask: 0xFFFF });
    ui.init();
    ui.click();
    ui.draw();
    ui.midi(0xB0, 51, 127);
    ui.leds.clear();
    ui.dropLeds(true);
    ui.resume();
    ui.dropLeds(false);
    const before = ui.ledWrites.length;
    for (let i = 0; i < 6; i++) {
        const n = ui.ledWrites.length;
        ui.tick();
        assert.ok(ui.ledWrites.length - n <= 8);
    }
    assert.ok(ui.ledWrites.length > before);
    assert.equal(ui.leds.size, 48);
    for (const [note, color] of L.padColors(L.parseUiState(
        "v1|2|1|0|1500|1200|100|0|0|65535|65535|Selected Song|#" +
        Array(16).fill("0,0,0,0,100,64,40,0,0").join(";")), 0))
        assert.equal(ui.leds.get(note), color);
});

test("playing uses a right triangle and paused uses parallel bars", () => {
    const ui = uiHarness();
    ui.init();
    ui.click();
    ui.setPlayback(true, 200);
    ui.draw();
    const triangle = ui.graphics.filter((g) => g[0] === "fill" && g[1] >= 3 && g[1] <= 9 && g[2] >= 42 && g[2] <= 45);
    assert.ok(triangle.some((g) => g[1] === 3 && g[2] === 42 && g[3] === 1 && g[4] === 7));
    assert.ok(triangle.some((g) => g[1] === 9 && g[2] === 45 && g[3] === 1 && g[4] === 1));
    ui.setPlayback(false, 200);
    ui.draw();
    assert.ok(ui.graphics.some((g) => JSON.stringify(g) === JSON.stringify(["fill", 3, 42, 2, 8, 1])));
    assert.ok(ui.graphics.some((g) => JSON.stringify(g) === JSON.stringify(["fill", 7, 42, 2, 8, 1])));
});

test("Capture opens Activity, lights only there, and alternates both graphs", () => {
    const ui = uiHarness();
    ui.init();
    ui.click();
    ui.midi(0xB0, 52, 127);
    ui.draw();
    assert.equal(ui.screen[0], "Display");
    assert.equal(ui.buttons.get(52), L.WHITE_LED.BRIGHT);
    assert.equal(ui.text.length, 1);
    ui.midi(0xB0, 52, 0);
    ui.midi(0xB0, 52, 127);
    ui.draw();
    assert.deepEqual(ui.text.slice(1).map((t) => t.value), Array.from({ length: 16 }, (_, c) => String(c + 1)));
    for (const t of ui.text.slice(1)) {
        assert.ok(t.x >= 0 && t.x + t.value.length * 6 <= 128);
        assert.ok(t.y === 29 || t.y === 55);
    }
    assert.equal(ui.text.find((t) => t.value === "10").x, 18);
    assert.equal(ui.text.find((t) => t.value === "16").x, 114);
    ui.midi(0xB0, 14, 127);
    ui.draw();
    assert.equal(ui.buttons.get(52), L.WHITE_LED.OFF);
    ui.midi(0xB0, 52, 127);
    ui.draw();
    assert.equal(ui.text.length, 17); /* shortcut preserves the chosen graph */
    ui.midi(0xB0, 52, 127);
    ui.draw();
    assert.equal(ui.text.length, 1);
});

test("Copy marks A then B, flashes while armed, and long hold clears", () => {
    const ui = uiHarness({ blocking: true });
    ui.init();
    ui.click();
    ui.setPlayback(true, 100);
    for (let i = 0; i < 3; i++) ui.tick();
    ui.midi(0xB0, 60, 127);
    ui.midi(0xB0, 60, 0);
    assert.equal(ui.announcements.at(-1), "Loop start A set");
    const phases = new Set();
    let sawA = false, sawBlank = false;
    for (let i = 0; i < 45; i++) {
        ui.tick();
        phases.add(ui.buttons.get(60));
    }
    ui.draw(); /* expire toast */
    for (let i = 0; i < 45; i++) {
        ui.tick();
        sawA ||= ui.screen.includes("A..");
        sawBlank ||= !ui.screen.includes("A..");
    }
    assert.equal(phases.size, 2);
    assert.ok(sawA && sawBlank);
    ui.midi(0xB0, 60, 127);
    ui.midi(0xB0, 60, 0);
    assert.equal(ui.announcements.at(-1), "End must follow A");
    ui.setPlayback(true, 1000);
    for (let i = 0; i < 3; i++) ui.tick();
    ui.midi(0xB0, 60, 127);
    ui.midi(0xB0, 60, 0);
    ui.draw();
    assert.ok(ui.screen.includes("A..B"));
    assert.equal(ui.buttons.get(60), L.WHITE_LED.BRIGHT);
    ui.midi(0xB0, 60, 127);
    for (let i = 0; i < 45; i++) ui.tick();
    assert.equal(ui.announcements.at(-1), "A-B loop off");
    const n = ui.writes.length;
    ui.midi(0xB0, 60, 0);
    assert.equal(ui.writes.length, n);
    ui.draw();
    assert.equal(ui.buttons.get(60), L.WHITE_LED.OFF);
    assert.ok(ui.writes.filter((w) => w.key === "ab_loop").every((w) => w.kind === "blocking"));
});

test("song changes cancel A-B and held Copy, and a failed command is reported", () => {
    const ui = uiHarness();
    ui.init();
    ui.click();
    ui.midi(0xB0, 60, 127);
    ui.midi(0xB0, 60, 0);
    ui.draw();
    ui.click();
    ui.midi(0xB0, 60, 127);
    ui.click();
    const n = ui.writes.length;
    ui.midi(0xB0, 60, 0);
    ui.draw();
    assert.equal(ui.writes.length, n);
    assert.equal(ui.buttons.get(60), L.WHITE_LED.OFF);
    const failed = uiHarness({ accepted: false });
    failed.init();
    failed.setPlayback(true, 100);
    for (let i = 0; i < 3; i++) failed.tick();
    failed.midi(0xB0, 60, 127);
    failed.midi(0xB0, 60, 0);
    assert.equal(failed.announcements.at(-1), "Cannot set A-B loop");
});

test("host MIDI indicator is hidden for the tool and restored on suspend and unload", () => {
    const ui = uiHarness();
    ui.init();
    assert.deepEqual(ui.indicatorWrites, [0]);
    ui.click();
    ui.draw();
    ui.midi(0xB0, 51, 127);
    assert.deepEqual(ui.indicatorWrites, [0, 1]);
    ui.resume();
    assert.deepEqual(ui.indicatorWrites, [0, 1, 0]);
    ui.unload();
    assert.deepEqual(ui.indicatorWrites, [0, 1, 0, 1]);
});

test("physical rows select and control parts from top to bottom", () => {
    const ui = uiHarness({ noteMask: 0xFFFF });
    ui.init();
    ui.click();
    ui.midi(0xB0, 14, 1);
    for (let c = 0; c < 16; c++) {
        const partNote = (c < 8 ? 92 : 76) + c % 8;
        const modeNote = (c < 8 ? 84 : 68) + c % 8;
        if (c !== 0) ui.midi(0x90, partNote, 100);
        ui.midi(0x80, partNote, 0);
        ui.draw();
        assert.equal(ui.screen[0], `Part ${String(c + 1).padStart(2, "0")} Instrument`);
        assert.equal(ui.leds.get(partNote), L.familyColors(c, 0)[2]);
        ui.midi(0x90, modeNote, 100);
        assert.deepEqual(ui.writes.at(-1), { key: `ch.${c}.mode`, value: "1", kind: "normal" });
        ui.midi(0x90, modeNote, 100);
        assert.equal(ui.writes.at(-1).value, "2");
        ui.midi(0x90, modeNote, 100);
        assert.equal(ui.writes.at(-1).value, "0");
    }
});

test("pad modes cycle, part pads select, and long press resets", () => {
    const ui = uiHarness();
    ui.init();
    ui.click();
    ui.midi(0x90, L.padNote(L.ROW_MODE_LOW, 0), 100);
    assert.deepEqual(ui.writes.at(-1), { key: "ch.0.mode", value: "1", kind: "normal" });
    ui.midi(0x90, L.padNote(L.ROW_PART_HIGH, 2), 100);
    ui.midi(0x80, L.padNote(L.ROW_PART_HIGH, 2), 0);
    ui.midi(0xB0, 14, 1);
    ui.draw();
    assert.equal(ui.screen[0], "Part 11 Instrument");
    ui.midi(0x90, L.padNote(L.ROW_PART_LOW, 3), 100);
    ui.draw();
    ui.midi(0x80, L.padNote(L.ROW_PART_LOW, 3), 0);
    assert.deepEqual(ui.writes.at(-1), { key: "ch.3.reset", value: "1", kind: "normal" });
});

/* Written by tests/test_dsp.c (see scripts/test.sh): a snapshot taken after
 * ch 1 was given key -3, program 33 and volume 50. */
const dspSample = process.env.PP_UI_STATE_OUT;
if (dspSample && fs.existsSync(dspSample)) {
    test("parseUiState decodes the DSP's own output", () => {
        const st = L.parseUiState(fs.readFileSync(dspSample, "utf8"));
        assert.equal(st.valid, true);
        assert.equal(st.status, L.STATUS_READY);
        assert.equal(st.channels[0].key, -3);
        assert.equal(st.channels[0].program, 33);
        assert.equal(st.channels[0].volume, 50);
        assert.equal(st.channels[0].ovr, (1 << L.F_PROGRAM) | (1 << L.F_VOLUME));
        assert.equal(st.chMask & 1, 1);
    });
}

test("knob 8 jumps between instrument families on the Part instrument screen", () => {
    const ui = uiHarness();
    ui.init();
    ui.click();
    ui.draw();
    ui.midi(0xB0, 14, 1);
    knob8(ui, 1);
    assert.equal(ui.writes.at(-1).key, "ch.0.program");
    assert.equal(ui.writes.at(-1).value, "8");
    ui.frame();
    assert.ok(ui.text.some((t) => t.value === "Instrument Family"));
    assert.ok(ui.text.some((t) => t.value === "Chrom. Purcussion"));
});

let failed = 0;
for (const [name, fn] of tests) {
    try {
        fn();
    } catch (e) {
        failed++;
        console.log("FAIL " + name + "\n  " + e.message);
    }
}
console.log(failed ? `test_ui: ${failed} of ${tests.length} FAILED` : `test_ui: all ${tests.length} tests passed`);
process.exit(failed ? 1 : 0);
