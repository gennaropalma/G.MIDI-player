/*
 * Standard MIDI File (SMF) loader -- see smf.h.
 *
 * NOT realtime safe (allocates, reads files). Loader thread / tests only.
 */

#include "smf.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* ---- byte helpers ---- */

static uint32_t rd_be32(const uint8_t *p) {
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) |
           ((uint32_t)p[2] << 8) | (uint32_t)p[3];
}

static uint16_t rd_be16(const uint8_t *p) {
    return (uint16_t)(((uint16_t)p[0] << 8) | p[1]);
}

/* Variable-length quantity, max 4 bytes per the spec. Returns 0 and leaves
 * *ok cleared if the data runs out mid-number. */
static uint32_t rd_vlq(const uint8_t **pp, const uint8_t *end, int *ok) {
    uint32_t v = 0;
    const uint8_t *p = *pp;
    for (int i = 0; i < 4; i++) {
        if (p >= end) { *ok = 0; *pp = p; return 0; }
        uint8_t b = *p++;
        v = (v << 7) | (b & 0x7Fu);
        if (!(b & 0x80)) { *pp = p; return v; }
    }
    /* Over-long VLQ: accept what we have, as most players do. */
    *pp = p;
    return v;
}

const char *smf_strerror(int err) {
    switch (err) {
        case SMF_OK:             return "OK";
        case SMF_ERR_IO:         return "Cannot read file";
        case SMF_ERR_TOO_BIG:    return "File too large";
        case SMF_ERR_NOMEM:      return "Out of memory";
        case SMF_ERR_NOT_SMF:    return "Not a MIDI file";
        case SMF_ERR_FORMAT2:    return "Type 2 not supported";
        case SMF_ERR_BAD_HEADER: return "Bad MIDI header";
        case SMF_ERR_NO_TRACKS:  return "No tracks in file";
        default:                 return "Load failed";
    }
}

void smf_free(smf_song_t *s) {
    if (!s) return;
    free(s->events);
    memset(s, 0, sizeof(*s));
}

/* ---- event list ---- */

typedef struct {
    smf_event_t *ev;
    uint32_t     count;
    uint32_t     cap;
    int          oom;
} ev_vec_t;

static smf_event_t *ev_push(ev_vec_t *v) {
    if (v->oom) return NULL;
    if (v->count >= SMF_MAX_EVENTS) return NULL;   /* silently truncate */
    if (v->count == v->cap) {
        uint32_t ncap = v->cap ? v->cap * 2 : 4096;
        if (ncap > SMF_MAX_EVENTS) ncap = SMF_MAX_EVENTS;
        smf_event_t *n = (smf_event_t *)realloc(v->ev, (size_t)ncap * sizeof(smf_event_t));
        if (!n) { v->oom = 1; return NULL; }
        v->ev = n;
        v->cap = ncap;
    }
    return &v->ev[v->count++];
}

/* Stable bottom-up merge sort by tick. Each track is already in tick order
 * and tracks are appended in file order, so a stable sort keeps the file's
 * own ordering for simultaneous events (tempo track first in type 1). */
static int sort_events(smf_event_t *ev, uint32_t n) {
    if (n < 2) return 0;
    smf_event_t *tmp = (smf_event_t *)malloc((size_t)n * sizeof(smf_event_t));
    if (!tmp) return -1;
    smf_event_t *src = ev, *dst = tmp;
    for (uint32_t width = 1; width < n; width *= 2) {
        for (uint32_t lo = 0; lo < n; lo += 2 * width) {
            uint32_t mid = lo + width;   if (mid > n) mid = n;
            uint32_t hi  = lo + 2 * width; if (hi > n) hi = n;
            uint32_t i = lo, j = mid, k = lo;
            while (i < mid && j < hi) {
                if (src[j].tick < src[i].tick) dst[k++] = src[j++];
                else                           dst[k++] = src[i++];
            }
            while (i < mid) dst[k++] = src[i++];
            while (j < hi)  dst[k++] = src[j++];
        }
        smf_event_t *t = src; src = dst; dst = t;
    }
    if (src != ev) memcpy(ev, src, (size_t)n * sizeof(smf_event_t));
    free(tmp);
    return 0;
}

/* ---- track parsing ---- */

static void add_property(smf_song_t *s, const char *text) {
    if (s->property_count >= SMF_MAX_PROPERTIES - 1) {
        s->properties_truncated = 1;
        return;
    }
    snprintf(s->properties[s->property_count++], SMF_PROPERTY_LEN, "%s", text);
}

static void text_property(smf_song_t *s, int track, uint32_t tick,
                          const char *label, const uint8_t *text, uint32_t len) {
    char clean[96], row[SMF_PROPERTY_LEN];
    uint32_t n = len < sizeof(clean) - 1 ? len : sizeof(clean) - 1;
    for (uint32_t i = 0; i < n; i++)
        clean[i] = text[i] >= 0x20 && text[i] < 0x7F ? (char)text[i] : ' ';
    if (len > n) clean[n - 1] = '~';
    clean[n] = '\0';
    int written = snprintf(row, sizeof(row), "Track %d @%u %s: %s", track + 1, tick, label, clean);
    if (written >= (int)sizeof(row)) row[sizeof(row) - 2] = '~';
    add_property(s, row);
}

static const char *key_name(int key, int is_minor) {
    const char *major[] = { "Cb", "Gb", "Db", "Ab", "Eb", "Bb", "F", "C", "G", "D", "A", "E", "B", "F#", "C#" };
    const char *minor[] = { "Ab", "Eb", "Bb", "F", "C", "G", "D", "A", "E", "B", "F#", "C#", "G#", "D#", "A#" };
    return key >= -7 && key <= 7 ? (is_minor ? minor[key + 7] : major[key + 7]) : "Invalid";
}

static void parse_track(const uint8_t *p, const uint8_t *end, int track_idx,
                        ev_vec_t *v, smf_song_t *s) {
    uint32_t tick = 0;
    uint8_t running = 0;
    uint8_t trk = (uint8_t)(track_idx > 255 ? 255 : track_idx);
    uint16_t channels = 0;
    uint32_t notes = 0;

    while (p < end) {
        int ok = 1;
        uint32_t delta = rd_vlq(&p, end, &ok);
        if (!ok || p >= end) break;
        tick += delta;

        uint8_t status = *p;
        if (status & 0x80) {
            p++;
        } else {
            if (!running) break;          /* data byte with no status: corrupt */
            status = running;
        }

        if (status == 0xFF) {             /* meta event */
            running = 0;
            if (p >= end) break;
            uint8_t type = *p++;
            uint32_t mlen = rd_vlq(&p, end, &ok);
            if (!ok || mlen > (uint32_t)(end - p)) break;
            if (type == 0x2F) {           /* end of track */
                if (tick > s->end_tick) s->end_tick = tick;
                break;
            }
            if (type == 0x51 && mlen >= 3) {
                uint32_t us = ((uint32_t)p[0] << 16) | ((uint32_t)p[1] << 8) | p[2];
                if (us > 0) {
                    s->tempo_count++;
                    smf_event_t *e = ev_push(v);
                    if (e) {
                        e->tick = tick; e->data = us; e->status = SMF_EV_TEMPO;
                        e->d1 = e->d2 = 0; e->track = trk;
                    }
                }
            } else if (type == 0x03 && !s->title[0] && mlen > 0) {
                /* First sequence/track name in the file becomes the title. */
                uint32_t n = mlen < SMF_TITLE_LEN - 1 ? mlen : SMF_TITLE_LEN - 1;
                uint32_t o = 0;
                for (uint32_t i = 0; i < n; i++) {
                    uint8_t c = p[i];
                    s->title[o++] = (c >= 0x20 && c < 0x7F) ? (char)c : ' ';
                }
                while (o > 0 && s->title[o - 1] == ' ') o--;
                s->title[o] = '\0';
            }
            static const char *labels[] = {
                "Sequence", "Text", "Copyright", "Name", "Instrument", "Lyric", "Marker", "Cue"
            };
            if (type >= 1 && type <= 7)
                text_property(s, track_idx, tick, labels[type], p, mlen);
            else if (type == 0x58 && mlen >= 4) {
                if (!s->time_known) {
                    s->time_known = 1;
                    s->time_numerator = p[0];
                    s->time_power = p[1];
                }
                char row[SMF_PROPERTY_LEN];
                snprintf(row, sizeof(row), "Track %d @%u Time: %u/%u clocks %u 32nds %u",
                         track_idx + 1, tick, p[0], p[1] < 16 ? 1u << p[1] : 0, p[2], p[3]);
                add_property(s, row);
            } else if (type == 0x59 && mlen >= 2) {
                if (!s->key_known) {
                    s->key_known = 1;
                    s->key_signature = (int8_t)p[0];
                    s->key_minor = p[1];
                }
                char row[SMF_PROPERTY_LEN];
                int key = (int)(int8_t)p[0];
                const char *name = key_name(key, p[1]);
                snprintf(row, sizeof(row), "Track %d @%u Key: %s %s (%d accidentals)",
                         track_idx + 1, tick, name, p[1] ? "minor" : "major", key);
                add_property(s, row);
            } else if (type != 0x51 && !(type >= 1 && type <= 7)) {
                char row[SMF_PROPERTY_LEN];
                snprintf(row, sizeof(row), "Track %d @%u Meta 0x%02X: %u bytes",
                         track_idx + 1, tick, type, mlen);
                add_property(s, row);
            }
            p += mlen;
            if (tick > s->end_tick) s->end_tick = tick;
            continue;
        }

        if (status == 0xF0 || status == 0xF7) {  /* inspected only on the loader */
            running = 0;
            uint32_t slen = rd_vlq(&p, end, &ok);
            if (!ok || slen > (uint32_t)(end - p)) break;
            s->sysex_count++;
            if (slen >= 4 && p[0] == 0x7E && p[2] == 9 && (p[3] == 1 || p[3] == 3))
                s->standard = p[3] == 3 ? 2 : 1;
            else if (slen >= 8 && p[0] == 0x41 && p[2] == 0x42 && p[3] == 0x12 &&
                     p[4] == 0x40 && p[5] == 0 && p[6] == 0x7F && p[7] == 0)
                s->standard = 3;
            else if (slen >= 7 && p[0] == 0x43 && (p[1] & 0xF0) == 0x10 &&
                     p[2] == 0x4C && p[3] == 0 && p[4] == 0 && p[5] == 0x7E && p[6] == 0)
                s->standard = 4;
            p += slen;
            continue;
        }

        if (status >= 0xF0) break;        /* system common/realtime: invalid in SMF */

        running = status;
        uint8_t type = status & 0xF0;
        int nd = (type == 0xC0 || type == 0xD0) ? 1 : 2;
        if ((end - p) < nd) break;
        uint8_t d1 = p[0] & 0x7F;
        uint8_t d2 = nd == 2 ? (p[1] & 0x7F) : 0;
        p += nd;

        uint8_t ch = status & 0x0F;
        if (type == 0x90 && d2 == 0) {    /* note-on vel 0 == note-off */
            status = (uint8_t)(0x80 | ch);
            type = 0x80;
            d2 = 64;
        }

        smf_event_t *e = ev_push(v);
        if (!e) { if (v->oom) return; continue; }
        e->tick = tick; e->data = 0; e->status = status;
        e->d1 = d1; e->d2 = d2; e->track = trk;

        s->channel_mask |= (uint16_t)(1u << ch);
        channels |= (uint16_t)(1u << ch);
        if (type == 0x90) {
            s->note_mask |= (uint16_t)(1u << ch);
            s->note_count++;
            notes++;
        }
        if (type == 0xC0 && s->first_program[ch] == 0xFF) s->first_program[ch] = d1;
        if (tick > s->end_tick) s->end_tick = tick;
    }
    if (tick > s->end_tick) s->end_tick = tick;
    char summary[SMF_PROPERTY_LEN];
    snprintf(summary, sizeof(summary), "Track %d: parts mask 0x%04X, %u notes, end tick %u",
             track_idx + 1, channels, notes, tick);
    add_property(s, summary);
}

int smf_parse(const uint8_t *buf, size_t len, smf_song_t *out) {
    if (!buf || !out) return SMF_ERR_NOT_SMF;
    memset(out, 0, sizeof(*out));
    memset(out->first_program, 0xFF, sizeof(out->first_program));

    const uint8_t *p = buf;
    const uint8_t *end = buf + len;

    /* RIFF-wrapped MIDI (.rmi): find the embedded MThd. */
    if (len >= 12 && memcmp(p, "RIFF", 4) == 0 && memcmp(p + 8, "RMID", 4) == 0) {
        const uint8_t *q = p + 12;
        while (q + 8 <= end && memcmp(q, "MThd", 4) != 0) {
            if (memcmp(q, "data", 4) == 0) { q += 8; continue; }
            uint32_t clen = (uint32_t)q[4] | ((uint32_t)q[5] << 8) |
                            ((uint32_t)q[6] << 16) | ((uint32_t)q[7] << 24);
            uint64_t skip = 8u + (uint64_t)clen + (clen & 1u);   /* chunks are word aligned */
            if (skip > (uint64_t)(end - q)) { q = end; break; }
            q += skip;
        }
        p = q;
    }

    if ((size_t)(end - p) < 14 || memcmp(p, "MThd", 4) != 0) return SMF_ERR_NOT_SMF;
    uint32_t hlen = rd_be32(p + 4);
    if (hlen < 6 || hlen > (uint32_t)(end - p) - 8) return SMF_ERR_BAD_HEADER;
    int format = rd_be16(p + 8);
    int ntrk = rd_be16(p + 10);
    uint16_t div = rd_be16(p + 12);
    if (format == 2) return SMF_ERR_FORMAT2;
    if (format != 0 && format != 1) return SMF_ERR_BAD_HEADER;
    if (ntrk == 0) return SMF_ERR_NO_TRACKS;

    out->format = format;
    out->property_count = 7;  /* summary rows filled after parsing */
    if (div & 0x8000) {
        int fps = -(int8_t)(div >> 8);
        int tpf = div & 0xFF;
        if (fps == 29) fps = 30;          /* 30 drop-frame: close enough */
        if (fps <= 0 || tpf <= 0) return SMF_ERR_BAD_HEADER;
        out->smpte_tps = (uint32_t)(fps * tpf);
        out->division = 0;
    } else {
        if (div == 0) return SMF_ERR_BAD_HEADER;
        out->division = div;
    }

    ev_vec_t v = {0};
    p += 8 + hlen;
    int tracks = 0;
    /* Type 0 has exactly one track; tolerate (and play) extras. */
    while (p + 8 <= end && tracks < ntrk) {
        uint32_t clen = rd_be32(p + 4);
        const uint8_t *cstart = p + 8;
        const uint8_t *cend = (clen > (uint32_t)(end - cstart)) ? end : cstart + clen;
        if (memcmp(p, "MTrk", 4) == 0) {
            parse_track(cstart, cend, tracks, &v, out);
            tracks++;
            if (v.oom) { free(v.ev); smf_free(out); return SMF_ERR_NOMEM; }
        }
        /* Unknown chunk types are skipped, per the spec. */
        p = cend;
    }

    if (tracks == 0) { free(v.ev); return SMF_ERR_NO_TRACKS; }
    if (sort_events(v.ev, v.count) != 0) { free(v.ev); smf_free(out); return SMF_ERR_NOMEM; }

    out->ntracks = tracks;
    out->events = v.ev;
    out->event_count = v.count;
    out->initial_tempo = SMF_DEFAULT_TEMPO;
    for (uint32_t i = 0; i < v.count; i++) {
        if (v.ev[i].status == SMF_EV_TEMPO) {
            if (v.ev[i].tick == 0) out->initial_tempo = v.ev[i].data;
            break;
        }
    }
    out->duration_sec = smf_tick_to_seconds(out, out->end_tick);
    const char *standards[] = { "Unknown (no reset)", "GM", "GM2", "GS", "XG" };
    snprintf(out->properties[0], SMF_PROPERTY_LEN, "MIDI Type %d; %s", format, standards[out->standard]);
    snprintf(out->properties[1], SMF_PROPERTY_LEN, "Notes: %u; events: %u; tracks: %d",
             out->note_count, out->event_count, out->ntracks);
    snprintf(out->properties[2], SMF_PROPERTY_LEN, "Original BPM: %.1f; tempo events: %u",
             60e6 / out->initial_tempo, out->tempo_count);
    snprintf(out->properties[3], SMF_PROPERTY_LEN, "Timing: %s %u", out->smpte_tps ? "SMPTE ticks/sec" : "PPQ",
             out->smpte_tps ? out->smpte_tps : out->division);
    snprintf(out->properties[4], SMF_PROPERTY_LEN, "Duration: %.3f sec; end tick: %u",
             out->duration_sec, out->end_tick);
    snprintf(out->properties[5], SMF_PROPERTY_LEN, "SysEx: %u (not transmitted)", out->sysex_count);
    char key_text[32], time_text[32];
    if (out->key_known)
        snprintf(key_text, sizeof(key_text), "%s %s", key_name(out->key_signature, out->key_minor),
                 out->key_minor ? "minor" : "major");
    else snprintf(key_text, sizeof(key_text), "unspecified");
    if (out->time_known)
        snprintf(time_text, sizeof(time_text), "%u/%u", out->time_numerator,
                 out->time_power < 16 ? 1u << out->time_power : 0);
    else snprintf(time_text, sizeof(time_text), "unspecified");
    snprintf(out->properties[6], SMF_PROPERTY_LEN, "First key: %s; first time: %s", key_text, time_text);
    for (int c = 0; c < 16; c++) {
        if (!(out->channel_mask & (1u << c))) continue;
        char row[SMF_PROPERTY_LEN];
        if (out->first_program[c] == 0xFF)
            snprintf(row, sizeof(row), "Part %d: no program recorded", c + 1);
        else
            snprintf(row, sizeof(row), "Part %d: original program %d", c + 1, out->first_program[c] + 1);
        add_property(out, row);
    }
    if (out->properties_truncated)
        snprintf(out->properties[out->property_count++], SMF_PROPERTY_LEN, "Additional metadata omitted (256 row limit)");
    return SMF_OK;
}

int smf_load_file(const char *path, smf_song_t *out) {
    if (!path || !out) return SMF_ERR_IO;
    FILE *f = fopen(path, "rb");
    if (!f) return SMF_ERR_IO;
    if (fseek(f, 0, SEEK_END) != 0) { fclose(f); return SMF_ERR_IO; }
    long sz = ftell(f);
    if (sz < 0) { fclose(f); return SMF_ERR_IO; }
    if ((unsigned long)sz > SMF_MAX_FILE_SIZE) { fclose(f); return SMF_ERR_TOO_BIG; }
    if (sz < 14) { fclose(f); return SMF_ERR_NOT_SMF; }
    rewind(f);
    uint8_t *buf = (uint8_t *)malloc((size_t)sz);
    if (!buf) { fclose(f); return SMF_ERR_NOMEM; }
    size_t got = fread(buf, 1, (size_t)sz, f);
    fclose(f);
    if (got != (size_t)sz) { free(buf); return SMF_ERR_IO; }
    int rc = smf_parse(buf, (size_t)sz, out);
    free(buf);
    return rc;
}

double smf_tick_to_seconds(const smf_song_t *s, uint32_t tick) {
    if (!s) return 0.0;
    if (s->smpte_tps) return (double)tick / (double)s->smpte_tps;
    if (!s->division) return 0.0;
    double sec = 0.0;
    uint32_t last_tick = 0;
    uint32_t tempo = SMF_DEFAULT_TEMPO;
    for (uint32_t i = 0; i < s->event_count; i++) {
        const smf_event_t *e = &s->events[i];
        if (e->tick >= tick) break;
        if (e->status != SMF_EV_TEMPO) continue;
        sec += (double)(e->tick - last_tick) * (double)tempo / (1e6 * s->division);
        last_tick = e->tick;
        tempo = e->data;
    }
    sec += (double)(tick - last_tick) * (double)tempo / (1e6 * s->division);
    return sec;
}
