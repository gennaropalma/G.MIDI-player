/*
 * G.MIDI Player -- Schwung tool DSP.
 *
 * Plays Standard MIDI Files (type 0 and 1) on all 16 MIDI channels, with a
 * traditional file-player mixer on top: per-channel mute / solo, instrument,
 * volume, pan, reverb and chorus overrides, and a key shift.
 *
 * OUTPUT. Every message is a 4-byte USB-MIDI packet on cable 2:
 *   output 0  host->midi_inject_to_move -- Move routes it BY CHANNEL to its
 *             tracks and to any Schwung slot whose Receive channel matches,
 *             and echoes it out of USB-A.
 *   output 1  host->midi_send_external -- USB-A only (an external GM module).
 * Both paths are bounded rings shared with the rest of the system, so
 * messages go through our own queue and are paced (OUT_PER_BLOCK per 128-frame
 * block); a refused packet is retried on the next block, never dropped.
 *
 * THREADING. Every plugin entry point runs on the SPI audio callback (see
 * include/plugin_api_v1.h). Nothing below that is reachable from an entry
 * point allocates, logs, locks or touches a file. Loading a .mid is done by
 * a loader thread created at instance creation: set_param("file_path") writes the
 * path under a seqlock, the loader parses it into a fresh song, and
 * render_block picks the finished song up through an atomic pointer swap.
 * The song it replaces is handed back to the loader to free.
 */

#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <pthread.h>
#include <sched.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "plugin_api_v1.h"
#include "smf.h"

#define NUM_CH            16
#define DRUM_CH           9          /* MIDI channel 10 */
#define PATH_LEN          512
#define OUTQ_CAP          8192       /* power of two */
/* Three tiers so an overloaded queue sheds the right things. Note-ons,
 * aftertouch and bends stop at OUTQ_LOW_PRIO_MAX; other controller traffic
 * at OUTQ_CTRL_MAX. Only note-offs for notes we started may use the rest,
 * and there can never be more of those than 16 x 128, so a note-off is
 * never dropped and no note is ever left hanging. */
#define OUTQ_LOW_PRIO_MAX 3840
#define OUTQ_CTRL_MAX     (OUTQ_CAP - NUM_CH * 128 - 256)
enum { PRIO_LOW = 0, PRIO_CTRL = 1, PRIO_OFF = 2 };
#define OUT_PER_BLOCK     6
#define MAX_EVENTS_PER_BLOCK 1024
#define ACT_FLASH_MS      90
#define KEY_MIN           -24
#define KEY_MAX           24
#define SPEED_MIN         25
#define SPEED_MAX         200
#define CABLE             2

enum { MODE_ALL = 0, MODE_MUTE = 1, MODE_SOLO = 2 };
enum { OUT_MOVE = 0, OUT_USB = 1 };
enum { ST_EMPTY = 0, ST_LOADING = 1, ST_READY = 2, ST_ERROR = 3 };

/* Mixer fields. FIELD_CC[F_PROGRAM] is unused: program is a Program Change. */
enum { F_PROGRAM = 0, F_VOLUME, F_PAN, F_REVERB, F_CHORUS, F_COUNT };
static const uint8_t FIELD_CC[F_COUNT]      = { 0, 7, 10, 91, 93 };
static const uint8_t FIELD_DEFAULT[F_COUNT] = { 0, 100, 64, 40, 0 };
static const char   *FIELD_NAME[F_COUNT]    = { "program", "volume", "pan", "reverb", "chorus" };

typedef struct {
    smf_song_t smf;
    uint32_t   seq;                  /* load request this answers */
    char       path[PATH_LEN];
} song_t;

typedef struct {
    uint8_t  mode;                   /* MODE_* */
    int8_t   key;                    /* semitones, not applied to DRUM_CH */
    uint8_t  ovr;                    /* bit F_*: user override active */
    uint8_t  user[F_COUNT];          /* user values */
    uint8_t  file[F_COUNT];          /* latest values the file asked for */
    uint8_t  sounding[128];          /* source note -> output note + 1 (0 = off) */
    uint8_t  preview_count[128];     /* held UI preview pads for each source note */
    uint8_t  preview_pitch[128];     /* preview output note + 1 (0 = off) */
    uint16_t held;                   /* notes currently sounding */
    uint16_t flash;                  /* blocks of activity flash left */
    uint8_t  pedal;                  /* UI-only sustain state */
    uint32_t sustained[4];           /* output pitches released under CC64 */
} chan_t;

typedef struct {
    const host_api_v1_t *host;
    int      sample_rate;

    /* Song + transport (audio thread only) */
    song_t  *song;
    uint32_t cursor;                 /* next event index */
    double   pos;                    /* playhead, ticks */
    uint32_t tempo;                  /* us per quarter note */
    double   song_sec;               /* elapsed song time at 100% speed */
    int      playing;
    int      need_reset;             /* send channel resets before next play */
    int      loop;
    int      speed;                  /* percent */
    int      output;                 /* OUT_* */
    int      autoplay;
    int      ab_loop;                /* 0 = off, 1 = A set, 2 = A/B active */
    uint32_t ab_a, ab_b;
    double   ab_a_sec, ab_b_sec;

    chan_t   ch[NUM_CH];

    /* Controller chase state (seek) */
    int16_t  chase_cc[NUM_CH][128];
    int16_t  chase_prog[NUM_CH];
    int32_t  chase_pb[NUM_CH];

    /* Output queue: packed packets, see pack() */
    uint32_t q[OUTQ_CAP];
    uint32_t qh, qt;

    /* Loader handoff */
    pthread_t thread;
    int       thread_ok;
    int       quit;                  /* atomic */
    uint32_t  req_seq;               /* atomic seqlock: odd while writing */
    char      req_path[PATH_LEN];
    uint32_t  done_seq;              /* atomic: last request the loader finished */
    int       done_rc;               /* result of done_seq, published before it */
    song_t   *pending;               /* atomic: loader -> audio */
    song_t   *retired;               /* atomic: audio -> loader (to free) */
} player_t;

static const host_api_v1_t *g_host = NULL;

/* =====================================================================
 * Loader thread (SCHED_OTHER, cores 0-2). The ONLY place that allocates
 * songs, frees them or does file I/O.
 * ===================================================================== */

static void free_song(song_t *s) {
    if (!s) return;
    smf_free(&s->smf);
    free(s);
}

static void *loader_main(void *arg) {
    player_t *p = (player_t *)arg;

    /* Threads inherit the callback's SCHED_FIFO; demote before anything. */
    struct sched_param sp = { .sched_priority = 0 };
    sched_setscheduler(0, SCHED_OTHER, &sp);
    cpu_set_t set;
    CPU_ZERO(&set);
    CPU_SET(0, &set); CPU_SET(1, &set); CPU_SET(2, &set);
    sched_setaffinity(0, sizeof(set), &set);

    uint32_t handled = 0;
    char path[PATH_LEN];
    const struct timespec nap = { 0, 5 * 1000 * 1000 };   /* 5 ms */

    while (!__atomic_load_n(&p->quit, __ATOMIC_ACQUIRE)) {
        song_t *old = __atomic_exchange_n(&p->retired, NULL, __ATOMIC_ACQ_REL);
        if (old) free_song(old);

        uint32_t s1 = __atomic_load_n(&p->req_seq, __ATOMIC_ACQUIRE);
        if (!(s1 & 1u) && s1 != handled) {
            memcpy(path, p->req_path, sizeof(path));
            __atomic_thread_fence(__ATOMIC_ACQUIRE);
            uint32_t s2 = __atomic_load_n(&p->req_seq, __ATOMIC_ACQUIRE);
            if (s1 == s2) {
                path[PATH_LEN - 1] = '\0';
                handled = s1;
                int rc = SMF_ERR_NOMEM;
                song_t *s = (song_t *)calloc(1, sizeof(*s));
                if (s) {
                    rc = smf_load_file(path, &s->smf);
                    if (rc == SMF_OK) {
                        s->seq = s1;
                        snprintf(s->path, sizeof(s->path), "%s", path);
                        song_t *prev = __atomic_exchange_n(&p->pending, s, __ATOMIC_ACQ_REL);
                        if (prev) free_song(prev);
                    } else {
                        free(s);
                    }
                }
                p->done_rc = rc;
                __atomic_store_n(&p->done_seq, s1, __ATOMIC_RELEASE);
                continue;
            }
        }
        nanosleep(&nap, NULL);
    }
    return NULL;
}

/* =====================================================================
 * Output queue (audio thread)
 * ===================================================================== */

/* Packet: bits 0-7 d2, 8-15 d1, 16-23 status, 24-27 CIN, 28 route. */
static void out_push(player_t *p, uint8_t status, uint8_t d1, uint8_t d2, int priority) {
    uint32_t used = p->qt - p->qh;
    if (used >= OUTQ_CAP) return;
    if (priority == PRIO_LOW && used >= OUTQ_LOW_PRIO_MAX) return;
    if (priority == PRIO_CTRL && used >= OUTQ_CTRL_MAX) return;
    uint32_t cin = (uint32_t)(status >> 4) & 0x0F;
    uint32_t pkt = ((uint32_t)(p->output & 1) << 28) | (cin << 24) |
                   ((uint32_t)status << 16) | ((uint32_t)(d1 & 0x7F) << 8) | (d2 & 0x7F);
    p->q[p->qt & (OUTQ_CAP - 1)] = pkt;
    p->qt++;
}

static void out_drain(player_t *p) {
    const host_api_v1_t *h = p->host;
    for (int n = 0; n < OUT_PER_BLOCK && p->qh != p->qt; n++) {
        uint32_t pkt = p->q[p->qh & (OUTQ_CAP - 1)];
        uint8_t msg[4] = {
            (uint8_t)((CABLE << 4) | ((pkt >> 24) & 0x0F)),
            (uint8_t)(pkt >> 16), (uint8_t)(pkt >> 8), (uint8_t)pkt
        };
        int route = (int)((pkt >> 28) & 1);
        int sent = 0;
        if (h) {
            if (route == OUT_USB) {
                if (h->midi_send_external) sent = h->midi_send_external(msg, 4);
                else sent = 4;   /* no such route: discard rather than wedge */
            } else {
                if (h->midi_inject_to_move) sent = h->midi_inject_to_move(msg, 4);
                else sent = 4;
            }
        } else {
            sent = 4;
        }
        if (sent <= 0) break;    /* ring full: retry next block */
        p->qh++;
    }
}

/* =====================================================================
 * Channel helpers (audio thread)
 * ===================================================================== */

static int any_solo(const player_t *p) {
    for (int c = 0; c < NUM_CH; c++) if (p->ch[c].mode == MODE_SOLO) return 1;
    return 0;
}

static int audible(const player_t *p, int c, int solo) {
    const chan_t *ch = &p->ch[c];
    if (solo) return ch->mode == MODE_SOLO;
    return ch->mode != MODE_MUTE;
}

static uint8_t effective(const chan_t *ch, int f) {
    return (ch->ovr & (1u << f)) ? ch->user[f] : ch->file[f];
}

static void send_field(player_t *p, int c, int f) {
    uint8_t v = effective(&p->ch[c], f);
    if (f == F_PROGRAM) out_push(p, (uint8_t)(0xC0 | c), v, 0, 1);
    else                out_push(p, (uint8_t)(0xB0 | c), FIELD_CC[f], v, 1);
}

static void release_channel(player_t *p, int c) {
    chan_t *ch = &p->ch[c];
    memset(ch->sustained, 0, sizeof(ch->sustained));
    ch->pedal = 0;
    for (int n = 0; n < 128; n++) {
        if (ch->preview_count[n]) {
            out_push(p, (uint8_t)(0x80 | c), (uint8_t)(ch->preview_pitch[n] - 1), 64, PRIO_OFF);
            ch->preview_count[n] = 0;
            ch->preview_pitch[n] = 0;
        }
    }
    if (!ch->held) return;
    for (int n = 0; n < 128; n++) {
        if (ch->sounding[n]) {
            out_push(p, (uint8_t)(0x80 | c), (uint8_t)(ch->sounding[n] - 1), 64, PRIO_OFF);
            ch->sounding[n] = 0;
        }
    }
    ch->held = 0;
}

/* Note-offs for everything we started, plus sustain off. */
static void release_all(player_t *p, int with_pedal) {
    uint16_t mask = p->song ? (uint16_t)(p->song->smf.channel_mask) : 0;
    for (int c = 0; c < NUM_CH; c++) {
        release_channel(p, c);
        if (with_pedal && (mask & (1u << c))) out_push(p, (uint8_t)(0xB0 | c), 64, 0, 1);
    }
}

static void apply_audibility(player_t *p) {
    int solo = any_solo(p);
    for (int c = 0; c < NUM_CH; c++)
        if (!audible(p, c, solo)) release_channel(p, c);
}

static void reset_channel_state(player_t *p) {
    for (int c = 0; c < NUM_CH; c++) {
        chan_t *ch = &p->ch[c];
        memset(ch, 0, sizeof(*ch));
        memcpy(ch->file, FIELD_DEFAULT, sizeof(ch->file));
        memcpy(ch->user, FIELD_DEFAULT, sizeof(ch->user));
        if (p->song && p->song->smf.first_program[c] != 0xFF)
            ch->file[F_PROGRAM] = ch->user[F_PROGRAM] = p->song->smf.first_program[c];
    }
}

/* What a GM player sends at the top of a song: reset controllers and put
 * the mixer fields back to GM defaults (or the user's override). */
static void send_channel_resets(player_t *p) {
    if (!p->song) return;
    uint16_t mask = p->song->smf.channel_mask;
    for (int c = 0; c < NUM_CH; c++) {
        if (!(mask & (1u << c))) continue;
        chan_t *ch = &p->ch[c];
        out_push(p, (uint8_t)(0xB0 | c), 121, 0, 1);
        for (int f = F_VOLUME; f < F_COUNT; f++) {
            ch->file[f] = FIELD_DEFAULT[f];
            send_field(p, c, f);
        }
        /* Program is left to the file's own Program Change (or the chase). */
        if (ch->ovr & (1u << F_PROGRAM)) send_field(p, c, F_PROGRAM);
    }
}

/* =====================================================================
 * Event dispatch (audio thread)
 * ===================================================================== */

static int field_for_cc(uint8_t cc) {
    for (int f = F_VOLUME; f < F_COUNT; f++) if (FIELD_CC[f] == cc) return f;
    return -1;
}

static void chase_clear(player_t *p) {
    memset(p->chase_cc, 0xFF, sizeof(p->chase_cc));       /* -1 */
    for (int c = 0; c < NUM_CH; c++) { p->chase_prog[c] = -1; p->chase_pb[c] = -1; }
}

static void chase_note(player_t *p, uint8_t status, uint8_t d1, uint8_t d2) {
    int c = status & 0x0F;
    switch (status & 0xF0) {
        case 0xB0:
            if (d1 >= 120) {
                if (d1 == 121) {          /* reset all controllers */
                    for (int n = 0; n < 120; n++) {
                        if (n == 0 || n == 32 || field_for_cc((uint8_t)n) >= 0) continue;
                        p->chase_cc[c][n] = -1;
                    }
                    p->chase_pb[c] = -1;
                }
                break;
            }
            p->chase_cc[c][d1] = d2;
            break;
        case 0xC0: p->chase_prog[c] = d1; break;
        case 0xE0: p->chase_pb[c] = (int32_t)d1 | ((int32_t)d2 << 7); break;
        default: break;
    }
}

static void note_on(player_t *p, int c, uint8_t note, uint8_t vel, int solo) {
    chan_t *ch = &p->ch[c];
    ch->flash = (uint16_t)((ACT_FLASH_MS * p->sample_rate) / (1000 * MOVE_FRAMES_PER_BLOCK) + 1);
    if (!audible(p, c, solo)) return;
    int out = note;
    if (c != DRUM_CH) out += ch->key;
    if (out < 0 || out > 127) return;
    if (ch->sounding[note]) {             /* retrigger: close the old one */
        out_push(p, (uint8_t)(0x80 | c), (uint8_t)(ch->sounding[note] - 1), 64, PRIO_OFF);
        ch->sounding[note] = 0;
        if (ch->held) ch->held--;
    }
    if ((p->qt - p->qh) >= OUTQ_LOW_PRIO_MAX) return;   /* overloaded: skip */
    out_push(p, (uint8_t)(0x90 | c), (uint8_t)out, vel, 0);
    ch->sounding[note] = (uint8_t)(out + 1);
    ch->held++;
}

static void note_off(player_t *p, int c, uint8_t note, uint8_t vel) {
    chan_t *ch = &p->ch[c];
    if (!ch->sounding[note]) return;
    if (ch->pedal) {
        int pitch = ch->sounding[note] - 1;
        ch->sustained[pitch / 32] |= 1u << (pitch % 32);
    }
    out_push(p, (uint8_t)(0x80 | c), (uint8_t)(ch->sounding[note] - 1), vel, PRIO_OFF);
    ch->sounding[note] = 0;
    if (ch->held) ch->held--;
}

/* A channel message from the file (or replayed by a seek). */
static void dispatch_channel(player_t *p, uint8_t status, uint8_t d1, uint8_t d2, int solo) {
    int c = status & 0x0F;
    chan_t *ch = &p->ch[c];
    switch (status & 0xF0) {
        case 0x80: note_off(p, c, d1, d2); break;
        case 0x90: note_on(p, c, d1, d2, solo); break;
        case 0xA0:
            if (ch->sounding[d1])
                out_push(p, status, (uint8_t)(ch->sounding[d1] - 1), d2, 0);
            break;
        case 0xB0: {
            if (d1 == 64) {
                ch->pedal = d2 >= 64;
                if (!ch->pedal) memset(ch->sustained, 0, sizeof(ch->sustained));
            } else if (d1 == 121) {
                ch->pedal = 0;
                memset(ch->sustained, 0, sizeof(ch->sustained));
            }
            int f = field_for_cc(d1);
            if (f >= 0) {
                ch->file[f] = d2;
                if (ch->ovr & (1u << f)) break;   /* user owns it */
            }
            if (d1 == 120 || d1 == 123)          /* file silenced the channel */
                release_channel(p, c);           /* explicit offs cannot be dropped */
            out_push(p, status, d1, d2, 1);
            break;
        }
        case 0xC0:
            ch->file[F_PROGRAM] = d1;
            if (ch->ovr & (1u << F_PROGRAM)) break;
            out_push(p, status, d1, 0, 1);
            break;
        case 0xD0: out_push(p, status, d1, 0, 0); break;
        case 0xE0: out_push(p, status, d1, d2, 0); break;
        default: break;
    }
}

/* =====================================================================
 * Transport (audio thread)
 * ===================================================================== */

static double ticks_per_sample(const player_t *p) {
    const smf_song_t *s = &p->song->smf;
    double rate = (double)p->speed / 100.0;
    if (s->smpte_tps) return (double)s->smpte_tps * rate / (double)p->sample_rate;
    return (double)s->division * 1e6 / (double)p->tempo * rate / (double)p->sample_rate;
}

static void rewind_song(player_t *p) {
    p->cursor = 0;
    p->pos = 0.0;
    p->tempo = SMF_DEFAULT_TEMPO;
    p->song_sec = 0.0;
    chase_clear(p);
}

/* Move the playhead to `target` ticks and replay the controller state the
 * file establishes before it, so a seek lands with the right instruments. */
static void seek_to(player_t *p, uint32_t target) {
    if (!p->song) return;
    const smf_song_t *s = &p->song->smf;
    if (target > s->end_tick) target = s->end_tick;
    release_all(p, 1);

    if ((double)target < p->pos) rewind_song(p);
    while (p->cursor < s->event_count && s->events[p->cursor].tick < target) {
        const smf_event_t *e = &s->events[p->cursor++];
        if (e->status == SMF_EV_TEMPO) p->tempo = e->data;
        else chase_note(p, e->status, e->d1, e->d2);
    }
    p->pos = (double)target;
    p->song_sec = smf_tick_to_seconds(s, target);

    /* Re-establish the channel state: reset, then the chased values in an
     * order synths expect (bank select first, RPN/NRPN select before data). */
    send_channel_resets(p);
    int solo = any_solo(p);
    static const uint8_t first[] = { 0, 32 };
    static const uint8_t last[]  = { 101, 100, 99, 98, 6, 38 };
    for (int c = 0; c < NUM_CH; c++) {
        if (!(s->channel_mask & (1u << c))) continue;
        for (unsigned i = 0; i < sizeof(first); i++)
            if (p->chase_cc[c][first[i]] >= 0)
                dispatch_channel(p, (uint8_t)(0xB0 | c), first[i], (uint8_t)p->chase_cc[c][first[i]], solo);
        if (p->chase_prog[c] >= 0)
            dispatch_channel(p, (uint8_t)(0xC0 | c), (uint8_t)p->chase_prog[c], 0, solo);
        for (int n = 1; n < 120; n++) {
            if (n == 32 || n == 6 || n == 38 || (n >= 98 && n <= 101)) continue;
            if (p->chase_cc[c][n] >= 0)
                dispatch_channel(p, (uint8_t)(0xB0 | c), (uint8_t)n, (uint8_t)p->chase_cc[c][n], solo);
        }
        for (unsigned i = 0; i < sizeof(last); i++)
            if (p->chase_cc[c][last[i]] >= 0)
                dispatch_channel(p, (uint8_t)(0xB0 | c), last[i], (uint8_t)p->chase_cc[c][last[i]], solo);
        if (p->chase_pb[c] >= 0)
            dispatch_channel(p, (uint8_t)(0xE0 | c), (uint8_t)(p->chase_pb[c] & 0x7F),
                             (uint8_t)((p->chase_pb[c] >> 7) & 0x7F), solo);
    }
    p->need_reset = 0;
}

static void start_playing(player_t *p) {
    if (!p->song) return;
    const smf_song_t *s = &p->song->smf;
    if (p->cursor >= s->event_count && p->pos >= (double)s->end_tick) {
        rewind_song(p);
        p->need_reset = 1;
    }
    if (p->ab_loop == 2 && (p->pos < p->ab_a || p->pos >= p->ab_b))
        seek_to(p, p->ab_a);
    if (p->need_reset) {
        if (p->pos <= 0.0) send_channel_resets(p);
        else seek_to(p, (uint32_t)p->pos);
        p->need_reset = 0;
    }
    p->playing = 1;
}

static void pause_playing(player_t *p) {
    if (!p->playing) return;
    p->playing = 0;
    release_all(p, 1);
}

static void stop_playing(player_t *p) {
    pause_playing(p);
    if (p->song) { rewind_song(p); p->need_reset = 1; }
}

static void advance(player_t *p, int frames) {
    const smf_song_t *s = &p->song->smf;
    double left = (double)frames;
    const double seconds_per_sample = (double)p->speed / 100.0 / (double)p->sample_rate;
    int budget = MAX_EVENTS_PER_BLOCK;
    int wrapped = 0;
    int solo = any_solo(p);

    while (left > 0.0) {
        double tps = ticks_per_sample(p);
        if (p->ab_loop == 2) {
            double boundary = ((double)p->ab_b - p->pos) / tps;
            double next_tick = p->cursor < s->event_count ?
                (double)s->events[p->cursor].tick : (double)s->end_tick;
            if (boundary <= left && next_tick >= p->ab_b) {
                /* Half-open [A,B): never dispatch notes at B. Limit chases
                 * for sub-block loops; otherwise preserve leftover frames. */
                p->pos = (double)p->ab_b; /* force a rewind even if A and B share a block */
                seek_to(p, p->ab_a);
                if (wrapped++) return;
                left -= boundary > 0.0 ? boundary : 0.0;
                continue;
            }
        }
        if (p->cursor >= s->event_count) {
            p->pos += left * tps;
            p->song_sec += left * seconds_per_sample;
            if (p->pos >= (double)s->end_tick) {
                if (p->loop) {
                    release_all(p, 1);
                    rewind_song(p);
                    send_channel_resets(p);
                } else {
                    p->pos = (double)s->end_tick;
                    pause_playing(p);
                }
            }
            break;
        }
        const smf_event_t *e = &s->events[p->cursor];
        double need = ((double)e->tick - p->pos) / tps;
        if (need < 0.0) need = 0.0;
        if (need > left) {
            p->pos += left * tps;
            p->song_sec += left * seconds_per_sample;
            break;
        }
        if (budget-- <= 0) break;        /* resume next block */
        left -= need;
        p->song_sec += need * seconds_per_sample;
        if ((double)e->tick > p->pos) p->pos = (double)e->tick;
        if (e->status == SMF_EV_TEMPO) {
            p->tempo = e->data;
        } else {
            chase_note(p, e->status, e->d1, e->d2);
            dispatch_channel(p, e->status, e->d1, e->d2, solo);
        }
        p->cursor++;
    }
}

static void pickup_song(player_t *p) {
    if (!__atomic_load_n(&p->pending, __ATOMIC_ACQUIRE)) return;
    if (__atomic_load_n(&p->retired, __ATOMIC_ACQUIRE)) return;   /* loader busy freeing */
    song_t *n = __atomic_exchange_n(&p->pending, NULL, __ATOMIC_ACQ_REL);
    if (!n) return;
    release_all(p, 1);
    song_t *old = p->song;
    p->song = n;
    if (old) __atomic_store_n(&p->retired, old, __ATOMIC_RELEASE);
    p->playing = 0;
    reset_channel_state(p);
    rewind_song(p);
    p->need_reset = 1;
    if (p->autoplay) start_playing(p);
}

/* =====================================================================
 * Plugin API
 * ===================================================================== */

static void request_load(player_t *p, const char *path) {
    if (!path || !path[0]) return;
    pause_playing(p);
    p->ab_loop = 0;
    p->ab_a_sec = p->ab_b_sec = 0.0;
    p->autoplay = 1;
    uint32_t s = __atomic_load_n(&p->req_seq, __ATOMIC_RELAXED);
    __atomic_store_n(&p->req_seq, s + 1, __ATOMIC_RELAXED);       /* odd: writing */
    __atomic_thread_fence(__ATOMIC_RELEASE);
    snprintf(p->req_path, sizeof(p->req_path), "%s", path);
    __atomic_store_n(&p->req_seq, s + 2, __ATOMIC_RELEASE);       /* even: done */
}

static void *create_instance(const char *module_dir, const char *json_defaults) {
    (void)module_dir; (void)json_defaults;
    player_t *p = (player_t *)calloc(1, sizeof(*p));
    if (!p) return NULL;
    p->host = g_host;
    p->sample_rate = (g_host && g_host->sample_rate > 0) ? g_host->sample_rate : MOVE_SAMPLE_RATE;
    p->speed = 100;
    p->loop = 0;
    p->output = OUT_USB;
    p->tempo = SMF_DEFAULT_TEMPO;
    reset_channel_state(p);
    chase_clear(p);
    p->thread_ok = (pthread_create(&p->thread, NULL, loader_main, p) == 0);
    return p;
}

static void destroy_instance(void *instance) {
    player_t *p = (player_t *)instance;
    if (!p) return;
    /* Best effort: whatever fits in the host ring right now. */
    pause_playing(p);
    for (int c = 0; c < NUM_CH; c++) out_push(p, (uint8_t)(0xB0 | c), 123, 0, 1);
    for (int i = 0; i < 16; i++) out_drain(p);
    if (p->thread_ok) {
        __atomic_store_n(&p->quit, 1, __ATOMIC_RELEASE);
        pthread_join(p->thread, NULL);
    }
    free_song(p->song);
    free_song(__atomic_exchange_n(&p->pending, NULL, __ATOMIC_ACQ_REL));
    free_song(__atomic_exchange_n(&p->retired, NULL, __ATOMIC_ACQ_REL));
    free(p);
}

static void on_midi(void *instance, const uint8_t *msg, int len, int source) {
    (void)instance; (void)msg; (void)len; (void)source;
}

static int clampi(int v, int lo, int hi) { return v < lo ? lo : (v > hi ? hi : v); }

static void set_channel_param(player_t *p, int c, const char *field, const char *val) {
    chan_t *ch = &p->ch[c];
    int v = val ? atoi(val) : 0;
    if (strcmp(field, "mode") == 0) {
        ch->mode = (uint8_t)clampi(v, MODE_ALL, MODE_SOLO);
        apply_audibility(p);
        return;
    }
    if (strcmp(field, "key") == 0) {
        ch->key = (int8_t)clampi(v, KEY_MIN, KEY_MAX);
        return;
    }
    if (strcmp(field, "reset") == 0) {
        ch->ovr = 0;
        ch->key = 0;
        for (int f = 0; f < F_COUNT; f++) send_field(p, c, f);
        return;
    }
    if (strncmp(field, "reset.", 6) == 0) {
        const char *name = field + 6;
        if (strcmp(name, "key") == 0) {
            ch->key = 0;
            return;
        }
        for (int f = 0; f < F_COUNT; f++) {
            if (strcmp(name, FIELD_NAME[f]) == 0) {
                ch->ovr &= (uint8_t)~(1u << f);
                send_field(p, c, f);
                return;
            }
        }
        return;
    }
    for (int f = 0; f < F_COUNT; f++) {
        if (strcmp(field, FIELD_NAME[f]) == 0) {
            ch->user[f] = (uint8_t)clampi(v, 0, 127);
            ch->ovr |= (uint8_t)(1u << f);
            send_field(p, c, f);
            return;
        }
    }
}

static int parse_preview_key(const char *key, const char *prefix, int *channel, int *note) {
    size_t prefix_len = strlen(prefix);
    if (strncmp(key, prefix, prefix_len) != 0) return 0;
    char *end = NULL;
    long c = strtol(key + prefix_len, &end, 10);
    if (!end || *end != '.') return 0;
    char *note_end = NULL;
    long n = strtol(end + 1, &note_end, 10);
    if (!note_end || *note_end || c < 0 || c >= NUM_CH || n < 0 || n > 127) return 0;
    *channel = (int)c;
    *note = (int)n;
    return 1;
}

static void preview_note_on(player_t *p, int c, int note, int velocity) {
    chan_t *ch = &p->ch[c];
    if (ch->preview_count[note]) {
        if (ch->preview_count[note] < UINT8_MAX) ch->preview_count[note]++;
        return;
    }
    if (!audible(p, c, any_solo(p))) return;
    int pitch = note + (c == DRUM_CH ? 0 : ch->key);
    if (pitch < 0 || pitch > 127) return;
    ch->preview_pitch[note] = (uint8_t)(pitch + 1);
    ch->preview_count[note] = 1;
    out_push(p, (uint8_t)(0x90 | c), (uint8_t)pitch, (uint8_t)clampi(velocity, 1, 127), PRIO_LOW);
}

static void preview_note_off(player_t *p, int c, int note) {
    chan_t *ch = &p->ch[c];
    if (!ch->preview_count[note]) return;
    if (--ch->preview_count[note]) return;
    out_push(p, (uint8_t)(0x80 | c), (uint8_t)(ch->preview_pitch[note] - 1), 64, PRIO_OFF);
    ch->preview_pitch[note] = 0;
}

static void set_param(void *instance, const char *key, const char *val) {
    player_t *p = (player_t *)instance;
    if (!p || !key) return;

    if (strncmp(key, "ch.", 3) == 0) {
        char *end = NULL;
        long c = strtol(key + 3, &end, 10);
        if (!end || *end != '.' || c < 0 || c >= NUM_CH) return;
        set_channel_param(p, (int)c, end + 1, val);
        return;
    }
    int preview_channel, preview_note;
    if (parse_preview_key(key, "preview_on.", &preview_channel, &preview_note)) {
        preview_note_on(p, preview_channel, preview_note, val ? atoi(val) : 100);
        return;
    }
    if (parse_preview_key(key, "preview_off.", &preview_channel, &preview_note)) {
        preview_note_off(p, preview_channel, preview_note);
        return;
    }
    if (strcmp(key, "load") == 0 || strcmp(key, "file_path") == 0) {
        request_load(p, val);
    } else if (strcmp(key, "transport") == 0 && val) {
        if      (strcmp(val, "play") == 0)   start_playing(p);
        else if (strcmp(val, "pause") == 0)  pause_playing(p);
        else if (strcmp(val, "toggle") == 0) { if (p->playing) pause_playing(p); else start_playing(p); }
        else if (strcmp(val, "stop") == 0)   stop_playing(p);
    } else if (strcmp(key, "seek_beats") == 0 && val && p->song) {
        const smf_song_t *s = &p->song->smf;
        double unit = s->smpte_tps ? (double)s->smpte_tps : (double)s->division;
        double t = p->pos + (double)atoi(val) * unit;
        if (t < 0.0) t = 0.0;
        seek_to(p, (uint32_t)t);
    } else if (strcmp(key, "ab_loop") == 0 && val) {
        if (strcmp(val, "clear") == 0) {
            p->ab_loop = 0;
            p->ab_a_sec = p->ab_b_sec = 0.0;
        }
        else if (strcmp(val, "mark") == 0 && p->song) {
            uint32_t tick = (uint32_t)p->pos;
            if (p->ab_loop == 0 && tick < p->song->smf.end_tick) {
                p->ab_a = tick;
                p->ab_a_sec = smf_tick_to_seconds(&p->song->smf, tick);
                p->ab_loop = 1;
            } else if (p->ab_loop == 1 && tick > p->ab_a) {
                p->ab_b = tick;
                p->ab_b_sec = smf_tick_to_seconds(&p->song->smf, tick);
                p->ab_loop = 2;
                seek_to(p, p->ab_a);
            }
        }
    } else if (strcmp(key, "loop") == 0) {
        p->loop = val && atoi(val) ? 1 : 0;
    } else if (strcmp(key, "speed") == 0) {
        p->speed = clampi(val ? atoi(val) : 100, SPEED_MIN, SPEED_MAX);
    } else if (strcmp(key, "output") == 0) {
        int o = clampi(val ? atoi(val) : 0, OUT_MOVE, OUT_USB);
        if (o != p->output) {
            release_all(p, 1);           /* queued on the old route */
            p->output = o;
            if (p->song) p->need_reset = 1;
            if (p->playing) { p->playing = 0; start_playing(p); }
        }
    } else if (strcmp(key, "panic") == 0) {
        release_all(p, 0);
        for (int c = 0; c < NUM_CH; c++) {
            out_push(p, (uint8_t)(0xB0 | c), 64, 0, 1);
            out_push(p, (uint8_t)(0xB0 | c), 120, 0, 1);
            out_push(p, (uint8_t)(0xB0 | c), 123, 0, 1);
        }
    }
}

static int load_status(const player_t *p) {
    uint32_t req = __atomic_load_n(&p->req_seq, __ATOMIC_ACQUIRE);
    uint32_t done = __atomic_load_n(&p->done_seq, __ATOMIC_ACQUIRE);
    if (req != 0 && !p->thread_ok) return ST_ERROR;
    if (req != done) return ST_LOADING;
    if (req != 0 && p->done_rc != SMF_OK) return ST_ERROR;
    if (p->song) return ST_READY;
    if (__atomic_load_n(&p->pending, __ATOMIC_ACQUIRE)) return ST_LOADING;
    return ST_EMPTY;
}

static const char *load_error(const player_t *p) {
    return p->thread_ok ? smf_strerror(p->done_rc) : "Loader unavailable";
}

/* Compact snapshot for the UI -- one read per poll instead of dozens:
 *   v1|status|playing|pos_ms|len_ms|bpm_x10|speed|loop|output|ch_mask|note_mask|title|error|ab_loop
 *   #mode,key,ovr,program,volume,pan,reverb,chorus,activity;... (16 channels)
 * activity: 2 = note-on just now, 1 = notes held, 0 = idle. */
static int write_ui_state(player_t *p, char *buf, int len) {
    int st = load_status(p);
    const smf_song_t *s = p->song ? &p->song->smf : NULL;
    double bpm = 60e6 / (double)(p->tempo ? p->tempo : SMF_DEFAULT_TEMPO) * p->speed / 100.0;
    char title[SMF_TITLE_LEN];
    title[0] = '\0';
    if (s) {
        int i = 0;
        for (; s->title[i] && i < SMF_TITLE_LEN - 1; i++) {
            char c = s->title[i];
            title[i] = (c == '|' || c == '#' || c == ';' || c == ',') ? ' ' : c;
        }
        title[i] = '\0';
    }
    const char *err = (st == ST_ERROR) ? load_error(p) : "";

    int n = snprintf(buf, (size_t)len, "v1|%d|%d|%ld|%ld|%d|%d|%d|%d|%u|%u|%s|%s|%d#",
                     st, p->playing,
                     (long)(p->song_sec * 1000.0),
                     s ? (long)(s->duration_sec * 1000.0) : 0L,
                     s && s->smpte_tps ? 0 : (int)(bpm * 10.0 + 0.5),
                     p->speed, p->loop, p->output,
                     s ? (unsigned)s->channel_mask : 0u,
                     s ? (unsigned)s->note_mask : 0u,
                     title, err, p->ab_loop);
    if (n < 0 || n >= len) return -1;
    for (int c = 0; c < NUM_CH; c++) {
        const chan_t *ch = &p->ch[c];
        int sustained = (ch->sustained[0] | ch->sustained[1] | ch->sustained[2] | ch->sustained[3]) != 0;
        int act = ch->flash ? 2 : (ch->held || sustained ? 1 : 0);
        int w = snprintf(buf + n, (size_t)(len - n), "%s%d,%d,%d,%d,%d,%d,%d,%d,%d",
                         c ? ";" : "", ch->mode, ch->key, ch->ovr,
                         effective(ch, F_PROGRAM), effective(ch, F_VOLUME),
                         effective(ch, F_PAN), effective(ch, F_REVERB),
                         effective(ch, F_CHORUS), act);
        if (w < 0 || w >= len - n) return -1;
        n += w;
    }
    return n;
}

static int get_param(void *instance, const char *key, char *buf, int buf_len) {
    player_t *p = (player_t *)instance;
    if (!p || !key || !buf || buf_len <= 0) return -1;
    if (strcmp(key, "ui_state") == 0) return write_ui_state(p, buf, buf_len);
    if (strncmp(key, "notes.", 6) == 0) {
        int c = -1, used = 0;
        if (sscanf(key + 6, "%d%n", &c, &used) != 1 || key[6 + used] || c < 0 || c >= NUM_CH)
            return -1;
        uint32_t bits[4];
        memcpy(bits, p->ch[c].sustained, sizeof(bits));
        for (int n = 0; n < 128; n++) {
            int out = p->ch[c].sounding[n];
            if (out) bits[(out - 1) / 32] |= 1u << ((out - 1) % 32);
        }
        return snprintf(buf, (size_t)buf_len, "%08x%08x%08x%08x", bits[0], bits[1], bits[2], bits[3]);
    }
    if (strcmp(key, "properties") == 0)
        return snprintf(buf, (size_t)buf_len, "%u", p->song ? p->song->smf.property_count : 0);
    if (strncmp(key, "property.", 9) == 0) {
        int i = -1, used = 0;
        if (!p->song || sscanf(key + 9, "%d%n", &i, &used) != 1 ||
            key[9 + used] || i < 0 || i >= p->song->smf.property_count)
            return -1;
        return snprintf(buf, (size_t)buf_len, "%s", p->song->smf.properties[i]);
    }
    if (strcmp(key, "file") == 0)
        return snprintf(buf, (size_t)buf_len, "%s", p->song ? p->song->path : "");
    if (strcmp(key, "playing") == 0) return snprintf(buf, (size_t)buf_len, "%d", p->playing);
    if (strcmp(key, "loop") == 0)    return snprintf(buf, (size_t)buf_len, "%d", p->loop);
    if (strcmp(key, "speed") == 0)   return snprintf(buf, (size_t)buf_len, "%d", p->speed);
    if (strcmp(key, "output") == 0)  return snprintf(buf, (size_t)buf_len, "%d", p->output);
    if (strcmp(key, "ab_loop") == 0) return snprintf(buf, (size_t)buf_len, "%d", p->ab_loop);
    if (strcmp(key, "ab_times") == 0)
        return snprintf(buf, (size_t)buf_len, "%ld|%ld",
                        (long)(p->ab_a_sec * 1000.0), (long)(p->ab_b_sec * 1000.0));
    if (strcmp(key, "ab_ticks") == 0)
        return snprintf(buf, (size_t)buf_len, "%u|%u|%u",
                        p->ab_a, p->ab_b, (uint32_t)p->pos);
    return -1;
}

static int get_error(void *instance, char *buf, int buf_len) {
    player_t *p = (player_t *)instance;
    if (!buf || buf_len <= 0) return 0;
    buf[0] = '\0';
    if (p && load_status(p) == ST_ERROR)
        return snprintf(buf, (size_t)buf_len, "%s", load_error(p));
    return 0;
}

static void render_block(void *instance, int16_t *out, int frames) {
    player_t *p = (player_t *)instance;
    if (out && frames > 0) memset(out, 0, (size_t)frames * 2 * sizeof(int16_t));
    if (!p) return;

    pickup_song(p);
    if (p->playing && p->song) advance(p, frames);
    for (int c = 0; c < NUM_CH; c++) if (p->ch[c].flash) p->ch[c].flash--;
    out_drain(p);
}

static plugin_api_v2_t g_api = {
    .api_version      = MOVE_PLUGIN_API_VERSION_2,
    .create_instance  = create_instance,
    .destroy_instance = destroy_instance,
    .on_midi          = on_midi,
    .set_param        = set_param,
    .get_param        = get_param,
    .get_error        = get_error,
    .render_block     = render_block,
};

plugin_api_v2_t *move_plugin_init_v2(const host_api_v1_t *host) {
    g_host = host;
    return &g_api;
}
