/*
 * Host-side tests for the G.MIDI Player DSP and SMF loader.
 *
 * Builds the DSP sources straight into this binary with a fake host that
 * records every packet the player sends, then drives it block by block the
 * way the shim does. Run via scripts/test.sh.
 */

#define _GNU_SOURCE   /* before any libc header: the player needs CPU_SET */
#include "../src/dsp/smf.c"
#include "../src/dsp/g_midi_player.c"

#include <assert.h>
#include <unistd.h>

static int g_failures = 0;
static int g_checks = 0;

#define CHECK(cond) do { \
    g_checks++; \
    if (!(cond)) { g_failures++; fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); } \
} while (0)

/* ------------------------------------------------------------------ */
/* Fake host                                                           */
/* ------------------------------------------------------------------ */

typedef struct { uint8_t b[4]; int block; int route; } pkt_t;

#define MAX_PKTS 65536
static pkt_t g_pkts[MAX_PKTS];
static int   g_npkts = 0;
static int   g_block = 0;
static int   g_refuse_every = 0;   /* refuse every Nth send attempt */
static int   g_attempts = 0;
static int   g_sent_this_block = 0;
static int   g_max_per_block = 0;

static int record(const uint8_t *m, int len, int route) {
    g_attempts++;
    if (g_refuse_every && (g_attempts % g_refuse_every) == 0) return 0;
    if (len != 4 || g_npkts >= MAX_PKTS) return 0;
    memcpy(g_pkts[g_npkts].b, m, 4);
    g_pkts[g_npkts].block = g_block;
    g_pkts[g_npkts].route = route;
    g_npkts++;
    g_sent_this_block++;
    if (g_sent_this_block > g_max_per_block) g_max_per_block = g_sent_this_block;
    return 4;
}
static int fake_inject(const uint8_t *m, int len)   { return record(m, len, 0); }
static int fake_external(const uint8_t *m, int len) { return record(m, len, 1); }

static host_api_v1_t g_fake_host;

static void reset_capture(void) {
    g_npkts = 0; g_attempts = 0; g_refuse_every = 0; g_max_per_block = 0;
}

static plugin_api_v2_t *api(void) {
    static plugin_api_v2_t *a = NULL;
    if (!a) {
        memset(&g_fake_host, 0, sizeof(g_fake_host));
        g_fake_host.api_version = 1;
        g_fake_host.sample_rate = 44100;
        g_fake_host.frames_per_block = 128;
        g_fake_host.midi_inject_to_move = fake_inject;
        g_fake_host.midi_send_external = fake_external;
        a = move_plugin_init_v2(&g_fake_host);
    }
    return a;
}

static void run_blocks(void *inst, int n) {
    int16_t buf[256];
    for (int i = 0; i < n; i++) {
        g_sent_this_block = 0;
        api()->render_block(inst, buf, 128);
        g_block++;
    }
}

static int state_status(void *inst) {
    char buf[2048];
    int n = api()->get_param(inst, "ui_state", buf, sizeof(buf));
    if (n <= 0) return -1;
    int st = -1;
    sscanf(buf, "v1|%d|", &st);
    return st;
}

/* Load a file and wait (in real time) for the loader thread. */
static int load_and_wait(void *inst, const char *path) {
    api()->set_param(inst, "file_path", path);
    for (int i = 0; i < 400; i++) {
        run_blocks(inst, 1);
        int st = state_status(inst);
        if (st == ST_READY || st == ST_ERROR) return st;
        usleep(2000);
    }
    return -1;
}

/* Stop the autoplay that follows a load and let the queue empty, so a
 * test's capture starts clean. */
static void settle(void *inst) {
    api()->set_param(inst, "transport", "stop");
    run_blocks(inst, 200);
    reset_capture();
}

/* ------------------------------------------------------------------ */
/* SMF writer                                                          */
/* ------------------------------------------------------------------ */

typedef struct { uint8_t d[65536]; size_t n; } buf_t;

static void put8(buf_t *b, uint8_t v) { b->d[b->n++] = v; }
static void put16(buf_t *b, uint16_t v) { put8(b, (uint8_t)(v >> 8)); put8(b, (uint8_t)v); }
static void put32(buf_t *b, uint32_t v) { put16(b, (uint16_t)(v >> 16)); put16(b, (uint16_t)v); }
static void putvlq(buf_t *b, uint32_t v) {
    uint8_t tmp[5]; int n = 0;
    tmp[n++] = v & 0x7F;
    while ((v >>= 7)) tmp[n++] = (uint8_t)(0x80 | (v & 0x7F));
    while (n) put8(b, tmp[--n]);
}
static void header(buf_t *b, int fmt, int ntrk, uint16_t div) {
    b->n = 0;
    put8(b, 'M'); put8(b, 'T'); put8(b, 'h'); put8(b, 'd');
    put32(b, 6); put16(b, (uint16_t)fmt); put16(b, (uint16_t)ntrk); put16(b, div);
}
static size_t track_begin(buf_t *b) {
    put8(b, 'M'); put8(b, 'T'); put8(b, 'r'); put8(b, 'k');
    put32(b, 0);
    return b->n;
}
static void track_end(buf_t *b, size_t start) {
    putvlq(b, 0); put8(b, 0xFF); put8(b, 0x2F); put8(b, 0);
    uint32_t len = (uint32_t)(b->n - start);
    b->d[start - 4] = (uint8_t)(len >> 24); b->d[start - 3] = (uint8_t)(len >> 16);
    b->d[start - 2] = (uint8_t)(len >> 8);  b->d[start - 1] = (uint8_t)len;
}
static void ev3(buf_t *b, uint32_t delta, uint8_t s, uint8_t d1, uint8_t d2) {
    putvlq(b, delta); put8(b, s); put8(b, d1); put8(b, d2);
}
static void ev2(buf_t *b, uint32_t delta, uint8_t s, uint8_t d1) {
    putvlq(b, delta); put8(b, s); put8(b, d1);
}
static void tempo(buf_t *b, uint32_t delta, uint32_t us) {
    putvlq(b, delta); put8(b, 0xFF); put8(b, 0x51); put8(b, 3);
    put8(b, (uint8_t)(us >> 16)); put8(b, (uint8_t)(us >> 8)); put8(b, (uint8_t)us);
}
static void name(buf_t *b, const char *s) {
    putvlq(b, 0); put8(b, 0xFF); put8(b, 0x03); putvlq(b, (uint32_t)strlen(s));
    for (const char *c = s; *c; c++) put8(b, (uint8_t)*c);
}
static const char *write_tmp(const buf_t *b, const char *tag) {
    static char path[8][256];
    static int slot = 0;
    char *p = path[slot++ & 7];
    snprintf(p, 256, "/tmp/pp_test_%d_%s.mid", (int)getpid(), tag);
    FILE *f = fopen(p, "wb");
    assert(f);
    fwrite(b->d, 1, b->n, f);
    fclose(f);
    return p;
}

/* Type 0: ch1 C4 quarter, ch2 E4 (running status), ch10 drum, tempo 120. */
static void make_type0(buf_t *b) {
    header(b, 0, 1, 480);
    size_t t = track_begin(b);
    name(b, "Type Zero | Song");
    tempo(b, 0, 500000);
    ev2(b, 0, 0xC0, 5);                 /* ch1 program 5 */
    ev3(b, 0, 0xB0, 7, 90);             /* ch1 volume 90 */
    ev3(b, 0, 0x90, 60, 100);           /* ch1 note on */
    ev3(b, 0, 0x91, 64, 90);            /* ch2 note on */
    putvlq(b, 0); put8(b, 0x99); put8(b, 36); put8(b, 120);   /* ch10 kick */
    ev3(b, 480, 0x90, 60, 0);           /* ch1 note off (vel 0) */
    putvlq(b, 0); put8(b, 0x81); put8(b, 64); put8(b, 0);
    putvlq(b, 0); put8(b, 0x89); put8(b, 36); put8(b, 0);
    ev3(b, 480, 0x90, 62, 100);         /* ch1 D4 at tick 960 */
    putvlq(b, 0); put8(b, 64); put8(b, 100);   /* running status: ch1 E4 */
    ev3(b, 480, 0x80, 62, 0);
    putvlq(b, 0); put8(b, 64); put8(b, 0);     /* running status note off */
    track_end(b, t);
}

/* Type 1: tempo track (120 -> 60 BPM at tick 960) + two note tracks. */
static void make_type1(buf_t *b) {
    header(b, 1, 3, 96);
    size_t t = track_begin(b);
    name(b, "Conductor");
    tempo(b, 0, 500000);
    tempo(b, 960, 1000000);
    track_end(b, t);

    t = track_begin(b);
    ev2(b, 0, 0xC2, 40);                 /* ch3 violin */
    ev3(b, 0, 0x92, 67, 80);
    ev3(b, 1920, 0x82, 67, 0);
    track_end(b, t);

    t = track_begin(b);
    ev3(b, 96, 0x93, 48, 70);            /* ch4, tick 96 */
    ev3(b, 96, 0x83, 48, 0);
    track_end(b, t);
}

/* ------------------------------------------------------------------ */
/* Parser tests                                                        */
/* ------------------------------------------------------------------ */

static void test_parse_type0(void) {
    buf_t b; make_type0(&b);
    smf_song_t s;
    int rc = smf_parse(b.d, b.n, &s);
    CHECK(rc == SMF_OK);
    CHECK(s.format == 0);
    CHECK(s.ntracks == 1);
    CHECK(s.division == 480);
    CHECK(strcmp(s.title, "Type Zero | Song") == 0);
    CHECK(s.channel_mask == ((1u << 0) | (1u << 1) | (1u << 9)));
    CHECK(s.note_mask == s.channel_mask);
    CHECK(s.first_program[0] == 5);
    CHECK(s.first_program[1] == 0xFF);
    CHECK(s.end_tick == 1440);
    /* 1 tempo + PC + CC + 3 on + 3 off + 2 on + 2 off */
    CHECK(s.event_count == 13);
    int offs = 0, ons = 0;
    for (uint32_t i = 0; i < s.event_count; i++) {
        if ((s.events[i].status & 0xF0) == 0x80) offs++;
        if ((s.events[i].status & 0xF0) == 0x90) ons++;
        if (i) CHECK(s.events[i].tick >= s.events[i - 1].tick);
    }
    CHECK(ons == 5 && offs == 5);      /* vel-0 note-ons became note-offs */
    CHECK(s.events[11].status == 0x80 && s.events[11].d1 == 62);
    CHECK(s.events[12].status == 0x80 && s.events[12].d1 == 64);  /* running status */
    CHECK(s.duration_sec > 1.49 && s.duration_sec < 1.51);
    smf_free(&s);
    CHECK(s.events == NULL);
}

static void test_note_mask_ignores_controller_only_channels(void) {
    buf_t b;
    header(&b, 0, 1, 480);
    size_t t = track_begin(&b);
    for (int c = 0; c < 16; c++) {
        ev2(&b, 0, (uint8_t)(0xC0 | c), 0);
        ev3(&b, 0, (uint8_t)(0xB0 | c), 7, 100);
        ev3(&b, 0, (uint8_t)(0x90 | c), 60, 0);
        if (c < 3 || c == 9) ev3(&b, 0, (uint8_t)(0x90 | c), 60, 100);
    }
    track_end(&b, t);
    smf_song_t s;
    CHECK(smf_parse(b.d, b.n, &s) == SMF_OK);
    CHECK(s.channel_mask == 0xFFFF);
    CHECK(s.note_mask == ((1u << 0) | (1u << 1) | (1u << 2) | (1u << 9)));
    smf_free(&s);
}

static void test_parse_type1(void) {
    buf_t b; make_type1(&b);
    smf_song_t s;
    CHECK(smf_parse(b.d, b.n, &s) == SMF_OK);
    CHECK(s.format == 1);
    CHECK(s.ntracks == 3);
    CHECK(strcmp(s.title, "Conductor") == 0);
    CHECK(s.channel_mask == ((1u << 2) | (1u << 3)));
    /* merged and sorted across tracks */
    for (uint32_t i = 1; i < s.event_count; i++) CHECK(s.events[i].tick >= s.events[i - 1].tick);
    CHECK(s.events[0].status == SMF_EV_TEMPO);       /* tempo track first at tick 0 */
    CHECK(s.events[3].tick == 96 && s.events[3].status == 0x93);
    /* 960 ticks @120 BPM (10 quarters = 5 s) + 960 ticks @60 BPM (10 s) */
    CHECK(s.end_tick == 1920);
    CHECK(s.duration_sec > 14.99 && s.duration_sec < 15.01);
    CHECK(smf_tick_to_seconds(&s, 960) > 4.99 && smf_tick_to_seconds(&s, 960) < 5.01);
    smf_free(&s);
}

static void test_parse_errors(void) {
    smf_song_t s;
    uint8_t junk[32] = "this is not a midi file at all";
    CHECK(smf_parse(junk, sizeof(junk), &s) == SMF_ERR_NOT_SMF);

    buf_t b;
    header(&b, 2, 1, 96);
    size_t t = track_begin(&b); track_end(&b, t);
    CHECK(smf_parse(b.d, b.n, &s) == SMF_ERR_FORMAT2);

    header(&b, 1, 0, 96);
    CHECK(smf_parse(b.d, b.n, &s) == SMF_ERR_NO_TRACKS);

    /* Truncated track: must not read past the end. */
    make_type0(&b);
    CHECK(smf_parse(b.d, b.n - 9, &s) == SMF_OK);
    CHECK(s.event_count > 0 && s.event_count < 13);
    smf_free(&s);

    CHECK(smf_load_file("/nonexistent/x.mid", &s) == SMF_ERR_IO);
}

static void test_parse_smpte(void) {
    buf_t b;
    /* 25 fps, 40 ticks per frame = 1000 ticks per second */
    header(&b, 0, 1, (uint16_t)(((uint16_t)(uint8_t)(-25) << 8) | 40));
    size_t t = track_begin(&b);
    ev3(&b, 0, 0x90, 60, 100);
    ev3(&b, 2000, 0x80, 60, 0);
    track_end(&b, t);
    smf_song_t s;
    CHECK(smf_parse(b.d, b.n, &s) == SMF_OK);
    CHECK(s.smpte_tps == 1000);
    CHECK(s.duration_sec > 1.99 && s.duration_sec < 2.01);
    smf_free(&s);
}

static void test_parse_rmid_and_alien_chunks(void) {
    buf_t m; make_type0(&m);
    /* Insert an alien chunk between MThd and MTrk. */
    buf_t a; a.n = 0;
    memcpy(a.d, m.d, 14); a.n = 14;
    put8(&a, 'X'); put8(&a, 'Y'); put8(&a, 'Z'); put8(&a, 'W'); put32(&a, 3);
    put8(&a, 1); put8(&a, 2); put8(&a, 3);
    memcpy(a.d + a.n, m.d + 14, m.n - 14); a.n += m.n - 14;
    smf_song_t s;
    CHECK(smf_parse(a.d, a.n, &s) == SMF_OK);
    CHECK(s.event_count == 13);
    smf_free(&s);

    buf_t r; r.n = 0;
    put8(&r, 'R'); put8(&r, 'I'); put8(&r, 'F'); put8(&r, 'F');
    uint32_t total = (uint32_t)(4 + 8 + m.n);
    put8(&r, (uint8_t)total); put8(&r, (uint8_t)(total >> 8)); put8(&r, (uint8_t)(total >> 16)); put8(&r, (uint8_t)(total >> 24));
    put8(&r, 'R'); put8(&r, 'M'); put8(&r, 'I'); put8(&r, 'D');
    put8(&r, 'd'); put8(&r, 'a'); put8(&r, 't'); put8(&r, 'a');
    put8(&r, (uint8_t)m.n); put8(&r, (uint8_t)(m.n >> 8)); put8(&r, 0); put8(&r, 0);
    memcpy(r.d + r.n, m.d, m.n); r.n += m.n;
    CHECK(smf_parse(r.d, r.n, &s) == SMF_OK);
    CHECK(s.event_count == 13);
    smf_free(&s);

    /* RIFF whose last chunk has an odd length that ends exactly at EOF: the
     * pad byte must not walk past the buffer (exact-size heap copy for ASan). */
    static const uint8_t odd[] = { 'R','I','F','F', 0,0,0,0, 'R','M','I','D',
                                   'a','b','c','d', 1,0,0,0, 0x55 };
    uint8_t *h = malloc(sizeof(odd));
    memcpy(h, odd, sizeof(odd));
    CHECK(smf_parse(h, sizeof(odd), &s) == SMF_ERR_NOT_SMF);
    free(h);
}

/* ------------------------------------------------------------------ */
/* Player tests                                                        */
/* ------------------------------------------------------------------ */

static int count_pkts(uint8_t status, int d1, int d2) {
    int n = 0;
    for (int i = 0; i < g_npkts; i++) {
        if (g_pkts[i].b[1] != status) continue;
        if (d1 >= 0 && g_pkts[i].b[2] != d1) continue;
        if (d2 >= 0 && g_pkts[i].b[3] != d2) continue;
        n++;
    }
    return n;
}

static int first_pkt(uint8_t status, int d1) {
    for (int i = 0; i < g_npkts; i++)
        if (g_pkts[i].b[1] == status && (d1 < 0 || g_pkts[i].b[2] == d1)) return i;
    return -1;
}

static void test_player_type0_playback(void) {
    buf_t b; make_type0(&b);
    const char *path = write_tmp(&b, "t0");
    void *inst = api()->create_instance("/tmp", NULL);
    CHECK(inst != NULL);
    CHECK(state_status(inst) == ST_EMPTY);
    api()->set_param(inst, "output", "0");
    reset_capture();
    CHECK(load_and_wait(inst, path) == ST_READY);

    char file[600];
    api()->get_param(inst, "file", file, sizeof(file));
    CHECK(strcmp(file, path) == 0);

    run_blocks(inst, 800);   /* ~2.3 s, song is 1.5 s */
    CHECK(count_pkts(0x90, 60, 100) == 1);
    CHECK(count_pkts(0x91, 64, 90) == 1);
    CHECK(count_pkts(0x99, 36, 120) == 1);
    CHECK(count_pkts(0x90, 62, 100) == 1);
    CHECK(count_pkts(0x90, 64, 100) == 1);
    CHECK(count_pkts(0xC0, 5, -1) == 1);
    CHECK(count_pkts(0xB0, 7, 90) == 1);
    /* every note-on has a note-off */
    CHECK(count_pkts(0x80, 60, -1) == 1 && count_pkts(0x80, 62, -1) == 1);
    CHECK(count_pkts(0x80, 64, -1) == 1 && count_pkts(0x81, 64, -1) == 1);
    /* channel reset at song start precedes the first note */
    CHECK(first_pkt(0xB0, 121) >= 0 && first_pkt(0xB0, 121) < first_pkt(0x90, 60));
    /* every packet is a cable-2 packet with the right CIN, on the Move route */
    for (int i = 0; i < g_npkts; i++) {
        CHECK((g_pkts[i].b[0] >> 4) == 2);
        CHECK((g_pkts[i].b[0] & 0x0F) == (g_pkts[i].b[1] >> 4));
        CHECK(g_pkts[i].route == 0);
    }
    /* pacing */
    CHECK(g_max_per_block <= OUT_PER_BLOCK);
    /* timing: D4 is one second after C4 at 120 BPM / 480 ppq */
    int c4 = first_pkt(0x90, 60), d4 = first_pkt(0x90, 62);
    double sec = (double)(g_pkts[d4].block - g_pkts[c4].block) * 128.0 / 44100.0;
    CHECK(sec > 0.97 && sec < 1.03);
    /* finished without loop */
    char st[2048];
    api()->get_param(inst, "playing", st, sizeof(st));
    CHECK(strcmp(st, "0") == 0);
    api()->destroy_instance(inst);
}

static void test_player_tempo_map_type1(void) {
    buf_t b; make_type1(&b);
    const char *path = write_tmp(&b, "t1");
    void *inst = api()->create_instance("/tmp", NULL);
    reset_capture();
    CHECK(load_and_wait(inst, path) == ST_READY);
    run_blocks(inst, 5600);   /* 16.3 s, song is 15 s */
    int on = first_pkt(0x92, 67), off = first_pkt(0x82, 67);
    CHECK(on >= 0 && off > on);
    double sec = (double)(g_pkts[off].block - g_pkts[on].block) * 128.0 / 44100.0;
    CHECK(sec > 14.95 && sec < 15.05);
    CHECK(count_pkts(0xC2, 40, -1) == 1);
    CHECK(count_pkts(0x93, 48, 70) == 1);

    /* speed 200% halves it */
    reset_capture();
    api()->set_param(inst, "speed", "200");
    api()->set_param(inst, "transport", "play");    /* at end: rewinds */
    run_blocks(inst, 3000);
    on = first_pkt(0x92, 67); off = first_pkt(0x82, 67);
    CHECK(on >= 0 && off > on);
    sec = (double)(g_pkts[off].block - g_pkts[on].block) * 128.0 / 44100.0;
    CHECK(sec > 7.45 && sec < 7.55);
    api()->destroy_instance(inst);
}

static void test_player_mute_solo(void) {
    buf_t b; make_type0(&b);
    const char *path = write_tmp(&b, "ms");
    void *inst = api()->create_instance("/tmp", NULL);
    CHECK(load_and_wait(inst, path) == ST_READY);
    settle(inst);
    api()->set_param(inst, "ch.1.mode", "1");            /* mute ch2 */
    api()->set_param(inst, "transport", "play");
    run_blocks(inst, 800);
    CHECK(count_pkts(0x91, 64, -1) == 0);
    CHECK(count_pkts(0x90, 60, -1) == 1);
    CHECK(count_pkts(0x99, 36, -1) == 1);

    reset_capture();
    api()->set_param(inst, "ch.1.mode", "0");
    api()->set_param(inst, "ch.9.mode", "2");            /* solo drums */
    api()->set_param(inst, "transport", "play");
    run_blocks(inst, 800);
    CHECK(count_pkts(0x99, 36, -1) == 1);
    CHECK(count_pkts(0x90, 60, -1) == 0);
    CHECK(count_pkts(0x91, 64, -1) == 0);
    /* program/volume still flow to muted channels */
    CHECK(count_pkts(0xC0, 5, -1) == 1);

    /* muting a channel mid-note sends its note-off */
    api()->set_param(inst, "ch.9.mode", "0");
    settle(inst);
    api()->set_param(inst, "transport", "play");
    run_blocks(inst, 50);                                 /* C4 is held */
    CHECK(count_pkts(0x90, 60, -1) == 1 && count_pkts(0x80, 60, -1) == 0);
    api()->set_param(inst, "ch.0.mode", "1");
    run_blocks(inst, 5);
    CHECK(count_pkts(0x80, 60, -1) == 1);

    char st[2048];
    api()->get_param(inst, "ui_state", st, sizeof(st));
    char *chans = strchr(st, '#');
    CHECK(chans && strncmp(chans + 1, "1,", 2) == 0);
    api()->destroy_instance(inst);
}

static void test_player_key_shift_and_overrides(void) {
    buf_t b; make_type0(&b);
    const char *path = write_tmp(&b, "ks");
    void *inst = api()->create_instance("/tmp", NULL);
    CHECK(load_and_wait(inst, path) == ST_READY);
    settle(inst);
    api()->set_param(inst, "ch.0.key", "2");
    api()->set_param(inst, "ch.9.key", "5");              /* drums: ignored */
    api()->set_param(inst, "ch.0.volume", "50");
    CHECK(count_pkts(0xB0, 7, 50) == 0);                  /* queued, not yet sent */
    run_blocks(inst, 1);
    CHECK(count_pkts(0xB0, 7, 50) == 1);
    api()->set_param(inst, "ch.0.program", "33");
    api()->set_param(inst, "transport", "play");
    run_blocks(inst, 50);
    CHECK(count_pkts(0xC0, 33, -1) >= 1);                 /* re-asserted at song start */
    CHECK(count_pkts(0x90, 62, 100) == 1);                /* 60 + 2 */
    CHECK(count_pkts(0x99, 36, -1) == 1);                 /* not transposed */
    /* change the shift while C4 is held: its note-off must still match */
    api()->set_param(inst, "ch.0.key", "-3");
    run_blocks(inst, 800);
    CHECK(count_pkts(0x80, 62, -1) == 1);                 /* the held one */
    CHECK(count_pkts(0x90, 59, 100) == 1);                /* D4 62 - 3 */
    CHECK(count_pkts(0x90, 61, 100) == 1);                /* E4 64 - 3 */
    /* file's program and volume were suppressed by the overrides */
    CHECK(count_pkts(0xC0, 5, -1) == 0);
    CHECK(count_pkts(0xB0, 7, 90) == 0);

    char st[2048];
    api()->get_param(inst, "ui_state", st, sizeof(st));
    char *chans = strchr(st, '#');
    int mode, key, ovr, prog, vol;
    CHECK(chans && sscanf(chans + 1, "%d,%d,%d,%d,%d", &mode, &key, &ovr, &prog, &vol) == 5);
    CHECK(key == -3 && prog == 33 && vol == 50);
    CHECK(ovr == ((1 << F_PROGRAM) | (1 << F_VOLUME)));
    /* Hand a real snapshot to tests/test_ui.mjs so the JS decoder is
     * checked against what the DSP actually writes. */
    const char *dump = getenv("PP_UI_STATE_OUT");
    if (dump) {
        FILE *f = fopen(dump, "w");
        if (f) { fputs(st, f); fclose(f); }
    }

    /* reset restores the file's values */
    reset_capture();
    api()->set_param(inst, "ch.0.reset", "1");
    run_blocks(inst, 4);
    CHECK(count_pkts(0xC0, 5, -1) == 1);
    CHECK(count_pkts(0xB0, 7, 90) == 1);
    api()->get_param(inst, "ui_state", st, sizeof(st));
    chans = strchr(st, '#');
    CHECK(chans && sscanf(chans + 1, "%d,%d,%d,%d,%d", &mode, &key, &ovr, &prog, &vol) == 5);
    CHECK(key == 0 && ovr == 0 && prog == 5 && vol == 90);
    api()->destroy_instance(inst);
}

static void test_player_pacing_and_retry(void) {
    /* 64 simultaneous notes on one tick, with a host that refuses often. */
    buf_t b;
    header(&b, 0, 1, 96);
    size_t t = track_begin(&b);
    for (int i = 0; i < 64; i++) ev3(&b, 0, (uint8_t)(0x90 | (i & 15)), (uint8_t)(30 + i), 100);
    for (int i = 0; i < 64; i++) ev3(&b, i ? 0 : 96, (uint8_t)(0x80 | (i & 15)), (uint8_t)(30 + i), 0);
    track_end(&b, t);
    const char *path = write_tmp(&b, "burst");
    void *inst = api()->create_instance("/tmp", NULL);
    CHECK(load_and_wait(inst, path) == ST_READY);
    settle(inst);
    g_refuse_every = 3;
    api()->set_param(inst, "transport", "play");
    run_blocks(inst, 400);
    int ons = 0, offs = 0;
    for (int i = 0; i < g_npkts; i++) {
        if ((g_pkts[i].b[1] & 0xF0) == 0x90) ons++;
        if ((g_pkts[i].b[1] & 0xF0) == 0x80) offs++;
    }
    CHECK(ons == 64 && offs == 64);          /* nothing lost to refusals */
    CHECK(g_max_per_block <= OUT_PER_BLOCK);
    api()->destroy_instance(inst);
}

static void test_player_overload_keeps_note_offs(void) {
    /* Notes, then a flood of controllers while the host accepts nothing:
     * the queue overflows, but every note that went out must still end. */
    buf_t b;
    header(&b, 0, 1, 96);
    size_t t = track_begin(&b);
    for (int i = 0; i < 100; i++) ev3(&b, 0, (uint8_t)(0x90 | (i & 15)), (uint8_t)(20 + i / 2), 100);
    for (int i = 0; i < 6000; i++) ev3(&b, 0, 0xB1, 1, (uint8_t)(i & 0x7F));
    for (int i = 0; i < 100; i++) ev3(&b, i ? 0 : 96, (uint8_t)(0x80 | (i & 15)), (uint8_t)(20 + i / 2), 0);
    track_end(&b, t);
    const char *path = write_tmp(&b, "flood");
    void *inst = api()->create_instance("/tmp", NULL);
    CHECK(load_and_wait(inst, path) == ST_READY);
    settle(inst);
    run_blocks(inst, 1600);                  /* the autoplay's flood is still queued */
    reset_capture();
    g_refuse_every = 1;                      /* host refuses everything */
    api()->set_param(inst, "transport", "play");
    run_blocks(inst, 300);                   /* past the note-offs at tick 96 */
    CHECK(g_npkts == 0);
    g_refuse_every = 0;
    run_blocks(inst, 1600);                  /* drain a full queue */
    int ons = 0, offs = 0;
    for (int i = 0; i < g_npkts; i++) {
        if ((g_pkts[i].b[1] & 0xF0) == 0x90) ons++;
        if ((g_pkts[i].b[1] & 0xF0) == 0x80) offs++;
    }
    CHECK(ons == 100);
    CHECK(offs == ons);
    api()->destroy_instance(inst);
}

static void test_player_seek_chase_and_loop(void) {
    buf_t b;
    header(&b, 0, 1, 96);
    size_t t = track_begin(&b);
    ev3(&b, 0, 0xB0, 0, 1);              /* bank 1 */
    ev2(&b, 0, 0xC0, 10);
    ev3(&b, 0, 0x90, 60, 100);
    ev3(&b, 96, 0x80, 60, 0);
    ev2(&b, 96, 0xC0, 20);               /* tick 192 */
    ev3(&b, 0, 0xB0, 10, 30);            /* pan */
    ev3(&b, 0, 0xE0, 0, 80);             /* pitch bend */
    ev3(&b, 96, 0x90, 62, 100);          /* tick 288 */
    ev3(&b, 96, 0x80, 62, 0);
    track_end(&b, t);
    const char *path = write_tmp(&b, "seek");
    void *inst = api()->create_instance("/tmp", NULL);
    CHECK(load_and_wait(inst, path) == ST_READY);
    settle(inst);
    api()->set_param(inst, "seek_beats", "2");     /* tick 192: nothing before it chases past PC 20 */
    run_blocks(inst, 50);
    CHECK(count_pkts(0xB0, 0, 1) == 1);
    CHECK(count_pkts(0xC0, 10, -1) == 1);
    CHECK(count_pkts(0xC0, 20, -1) == 0);
    CHECK(count_pkts(0x90, 60, -1) == 0);           /* notes are not chased */
    CHECK(first_pkt(0xB0, 0) < first_pkt(0xC0, 10)); /* bank before program */

    reset_capture();
    api()->set_param(inst, "seek_beats", "1");     /* tick 288: past PC 20, pan, bend */
    run_blocks(inst, 50);
    CHECK(count_pkts(0xC0, 20, -1) == 1);
    CHECK(count_pkts(0xB0, 10, 30) == 1);
    CHECK(count_pkts(0xE0, 0, 80) == 1);
    api()->set_param(inst, "transport", "play");
    run_blocks(inst, 300);
    CHECK(count_pkts(0x90, 62, -1) == 1);
    CHECK(count_pkts(0x90, 60, -1) == 0);

    /* backwards seek rescans from the top */
    reset_capture();
    api()->set_param(inst, "seek_beats", "-100");
    run_blocks(inst, 20);
    CHECK(count_pkts(0xC0, 20, -1) == 0);

    /* loop: the song repeats */
    settle(inst);
    api()->set_param(inst, "loop", "1");
    api()->set_param(inst, "transport", "play");
    run_blocks(inst, 1600);    /* song is 1.92 s at 120 BPM / 96 ppq -> ~2.4 loops in 4.6 s */
    CHECK(count_pkts(0x90, 60, -1) >= 2);
    CHECK(count_pkts(0x90, 62, -1) >= 2);
    api()->destroy_instance(inst);
}

static void test_player_output_usb(void) {
    buf_t b; make_type0(&b);
    const char *path = write_tmp(&b, "usb");
    void *inst = api()->create_instance("/tmp", NULL);
    CHECK(load_and_wait(inst, path) == ST_READY);
    api()->set_param(inst, "output", "0");
    api()->set_param(inst, "output", "1");   /* pedal-offs go out on the OLD route */
    settle(inst);
    api()->set_param(inst, "transport", "play");
    run_blocks(inst, 800);
    CHECK(g_npkts > 0);
    for (int i = 0; i < g_npkts; i++) CHECK(g_pkts[i].route == 1);
    api()->destroy_instance(inst);
}

static void test_player_preview_pad_notes(void) {
    player_t *p = api()->create_instance("/tmp", NULL);
    CHECK(p != NULL);
    if (!p) return;
    api()->set_param(p, "ch.0.key", "2");
    reset_capture();
    api()->set_param(p, "preview_on.0.60", "100");
    run_blocks(p, 1);
    CHECK(count_pkts(0x90, 62, 100) == 1);
    CHECK(g_npkts == 1 && g_pkts[0].route == 1);

    api()->set_param(p, "preview_on.0.60", "100");
    run_blocks(p, 1);
    CHECK(count_pkts(0x90, 62, 100) == 1);
    api()->set_param(p, "preview_off.0.60", "0");
    run_blocks(p, 1);
    CHECK(count_pkts(0x80, 62, -1) == 0);
    api()->set_param(p, "preview_off.0.60", "0");
    run_blocks(p, 1);
    CHECK(count_pkts(0x80, 62, -1) == 1);

    api()->set_param(p, "output", "0");
    api()->set_param(p, "preview_on.0.61", "200");
    run_blocks(p, 1);
    CHECK(count_pkts(0x90, 63, 127) == 1);
    CHECK(g_pkts[g_npkts - 1].route == 0);
    api()->set_param(p, "ch.0.mode", "1");
    run_blocks(p, 1);
    CHECK(count_pkts(0x80, 63, -1) == 1);
    api()->set_param(p, "preview_on.0.62", "100");
    run_blocks(p, 1);
    CHECK(count_pkts(0x90, 64, 100) == 0);
    api()->set_param(p, "preview_off.0.62", "0");

    api()->set_param(p, "preview_on.0.bad", "100");
    api()->set_param(p, "preview_on.16.60", "100");
    api()->set_param(p, "preview_off.0.128", "0");
    run_blocks(p, 1);
    CHECK(count_pkts(0x90, -1, -1) == 2);
    api()->destroy_instance(p);
}

static void test_player_load_errors(void) {
    void *inst = api()->create_instance("/tmp", NULL);
    CHECK(load_and_wait(inst, "/nonexistent/song.mid") == ST_ERROR);
    char st[2048];
    api()->get_param(inst, "ui_state", st, sizeof(st));
    CHECK(strstr(st, "Cannot read file") != NULL);

    buf_t b;
    header(&b, 2, 1, 96);
    size_t t = track_begin(&b); track_end(&b, t);
    CHECK(load_and_wait(inst, write_tmp(&b, "fmt2")) == ST_ERROR);
    api()->get_param(inst, "ui_state", st, sizeof(st));
    CHECK(strstr(st, "Type 2 not supported") != NULL);

    /* A good file after a bad one recovers. */
    make_type0(&b);
    CHECK(load_and_wait(inst, write_tmp(&b, "good")) == ST_READY);
    api()->get_param(inst, "ui_state", st, sizeof(st));
    /* title sanitised: '|' would break the field split */
    CHECK(strstr(st, "|Type Zero   Song|") != NULL);
    api()->destroy_instance(inst);
}

static void test_ab_loop(void) {
    buf_t b; make_type0(&b);
    player_t *p = api()->create_instance("/tmp", NULL);
    char value[2048];
    api()->get_param(p, "output", value, sizeof(value));
    CHECK(strcmp(value, "1") == 0);
    api()->set_param(p, "ab_loop", "mark");
    CHECK(p->ab_loop == 0);
    const char *path = write_tmp(&b, "ab");
    CHECK(load_and_wait(p, path) == ST_READY);
    settle(p);
    seek_to(p, 480);
    api()->set_param(p, "ab_loop", "mark");
    CHECK(p->ab_loop == 1 && p->ab_a == 480);
    api()->set_param(p, "ab_loop", "mark");
    CHECK(p->ab_loop == 1);
    seek_to(p, 240);
    api()->set_param(p, "ab_loop", "mark");
    CHECK(p->ab_loop == 1);
    seek_to(p, 960);
    api()->set_param(p, "ab_loop", "mark");
    CHECK(p->ab_loop == 2 && p->ab_b == 960 && p->pos == 480);
    api()->get_param(p, "ab_times", value, sizeof(value));
    CHECK(strcmp(value, "500|1000") == 0);
    api()->get_param(p, "ab_ticks", value, sizeof(value));
    CHECK(strcmp(value, "480|960|480") == 0);
    api()->get_param(p, "ui_state", value, sizeof(value));
    CHECK(strstr(value, "|2#") != NULL);
    reset_capture();
    api()->set_param(p, "transport", "play");
    run_blocks(p, 1000);
    CHECK(p->playing && p->pos >= 480 && p->pos < 960);
    CHECK(count_pkts(0x90, 62, -1) == 0); /* B's note must not be sent */
    CHECK(p->song_sec >= 0.5 && p->song_sec < 1.0);
    CHECK(g_max_per_block <= OUT_PER_BLOCK);
    api()->set_param(p, "transport", "pause");
    double pos = p->pos;
    run_blocks(p, 100);
    CHECK(p->pos == pos && p->ab_loop == 2);
    api()->set_param(p, "transport", "stop");
    api()->set_param(p, "transport", "play");
    CHECK(p->pos == 480);
    api()->set_param(p, "speed", "200");
    run_blocks(p, 200);
    CHECK(p->playing && p->pos >= 480 && p->pos < 960);
    api()->set_param(p, "ab_loop", "clear");
    run_blocks(p, 1000);
    CHECK(!p->playing && p->ab_loop == 0);
    api()->set_param(p, "ab_loop", "mark"); /* cannot set A at EOF */
    CHECK(p->ab_loop == 0);
    seek_to(p, 0);
    api()->set_param(p, "ab_loop", "mark");
    seek_to(p, 1);
    api()->set_param(p, "ab_loop", "mark");
    api()->set_param(p, "transport", "play");
    run_blocks(p, 100);
    CHECK(p->playing && p->pos < 1);
    api()->set_param(p, "ab_loop", "clear");
    api()->set_param(p, "transport", "pause");
    run_blocks(p, OUTQ_CAP / OUT_PER_BLOCK + 1); /* drain the deliberately overloaded tiny loop */
    seek_to(p, 960);
    api()->set_param(p, "ab_loop", "mark");
    seek_to(p, 1440);
    api()->set_param(p, "ab_loop", "mark");
    settle(p);
    api()->set_param(p, "transport", "play");
    run_blocks(p, 1000);
    CHECK(count_pkts(0x90, 62, 100) >= 3);
    CHECK(count_pkts(0x90, 60, 100) == 0);
    CHECK(count_pkts(0x80, 62, -1) >= 2);
    CHECK(count_pkts(0xC0, 5, -1) >= 2); /* controller/program chase each wrap */
    CHECK(g_max_per_block <= OUT_PER_BLOCK);
    int previous = -1;
    for (int i = 0; i < g_npkts; i++) {
        if (g_pkts[i].b[1] != 0x90 || g_pkts[i].b[2] != 62) continue;
        if (previous >= 0) {
            double elapsed = (g_pkts[i].block - previous) * 128.0 / 44100.0;
            CHECK(elapsed > 0.245 && elapsed < 0.255); /* 0.5s section at 200% */
        }
        previous = g_pkts[i].block;
    }
    CHECK(load_and_wait(p, path) == ST_READY);
    CHECK(p->ab_loop == 0);
    api()->destroy_instance(p);
}

static void test_ab_loop_tempo_and_smpte(void) {
    for (int smpte = 0; smpte < 2; smpte++) {
        buf_t b;
        if (smpte) {
            header(&b, 0, 1, (uint16_t)((0xE7u << 8) | 40)); /* 1000 ticks/s */
            size_t t = track_begin(&b);
            ev3(&b, 0, 0x90, 60, 100);
            ev3(&b, 2000, 0x80, 60, 0);
            track_end(&b, t);
        } else make_type1(&b);
        player_t *p = api()->create_instance("/tmp", NULL);
        CHECK(load_and_wait(p, write_tmp(&b, smpte ? "ab_smpte" : "ab_tempo")) == ST_READY);
        settle(p);
        api()->set_param(p, "speed", "200");
        seek_to(p, 500);
        api()->set_param(p, "ab_loop", "mark");
        seek_to(p, 1500);
        api()->set_param(p, "ab_loop", "mark");
        char times[64];
        api()->get_param(p, "ab_times", times, sizeof(times));
        long a_ms = 0, b_ms = 0, pos_tick = 0;
        CHECK(sscanf(times, "%ld|%ld", &a_ms, &b_ms) == 2);
        CHECK(a_ms == (long)(smf_tick_to_seconds(&p->song->smf, 500) * 1000.0));
        CHECK(b_ms == (long)(smf_tick_to_seconds(&p->song->smf, 1500) * 1000.0));
        api()->get_param(p, "ab_ticks", times, sizeof(times));
        CHECK(sscanf(times, "%ld|%ld|%ld", &a_ms, &b_ms, &pos_tick) == 3);
        CHECK(a_ms == 500 && b_ms == 1500 && pos_tick == 500);
        api()->set_param(p, "loop", "1");
        api()->set_param(p, "transport", "play");
        run_blocks(p, 6000);
        CHECK(p->playing && p->pos >= 500 && p->pos < 1500);
        CHECK(p->song_sec >= smf_tick_to_seconds(&p->song->smf, 500));
        CHECK(p->song_sec < smf_tick_to_seconds(&p->song->smf, 1500));
        api()->set_param(p, "transport", "pause");
        seek_to(p, p->song->smf.end_tick);
        api()->set_param(p, "transport", "play");
        CHECK(p->pos == 500);
        api()->destroy_instance(p);
    }
}

static void test_ui_state_format(void) {
    void *inst = api()->create_instance("/tmp", NULL);
    char st[4096];
    int n = api()->get_param(inst, "ui_state", st, sizeof(st));
    CHECK(n > 0);
    CHECK(strncmp(st, "v1|0|0|", 7) == 0);
    char *chans = strchr(st, '#');
    CHECK(chans != NULL);
    int semis = 0;
    for (char *c = chans; *c; c++) if (*c == ';') semis++;
    CHECK(semis == 15);
    /* too small a buffer fails cleanly */
    CHECK(api()->get_param(inst, "ui_state", st, 20) == -1);
    CHECK(api()->get_param(inst, "nope", st, sizeof(st)) == -1);
    api()->destroy_instance(inst);
}

static void test_properties_and_note_reader(void) {
    buf_t b;
    make_type0(&b);
    player_t *p = api()->create_instance("/tmp", NULL);
    CHECK(load_and_wait(p, write_tmp(&b, "properties")) == ST_READY);
    settle(p);
    CHECK(p->song->smf.note_count == 5);
    CHECK(p->song->smf.tempo_count == 1);
    char buf[256];
    CHECK(api()->get_param(p, "property.0", buf, sizeof(buf)) > 0);
    CHECK(strstr(buf, "MIDI Type 0") != NULL);
    CHECK(strstr(buf, "Unknown") != NULL);
    CHECK(api()->get_param(p, "notes.0", buf, sizeof(buf)) == 32);
    CHECK(strcmp(buf, "00000000000000000000000000000000") == 0);
    CHECK(api()->get_param(p, "notes.16", buf, sizeof(buf)) == -1);
    CHECK(api()->get_param(p, "notes.0junk", buf, sizeof(buf)) == -1);
    CHECK(api()->get_param(p, "property.-1", buf, sizeof(buf)) == -1);
    CHECK(api()->get_param(p, "property.999", buf, sizeof(buf)) == -1);
    api()->set_param(p, "ch.0.key", "3");
    api()->set_param(p, "transport", "play");
    run_blocks(p, 1);
    CHECK(api()->get_param(p, "notes.0", buf, sizeof(buf)) == 32);
    CHECK(strcmp(buf, "00000000800000000000000000000000") == 0); /* output pitch 63 */
    dispatch_channel(p, 0xB0, 64, 127, 0);
    dispatch_channel(p, 0x80, 60, 0, 0);
    CHECK(api()->get_param(p, "notes.0", buf, sizeof(buf)) == 32);
    CHECK(strcmp(buf, "00000000800000000000000000000000") == 0); /* pedal holds 63 */
    dispatch_channel(p, 0xB0, 64, 0, 0);
    CHECK(api()->get_param(p, "notes.0", buf, sizeof(buf)) == 32);
    CHECK(strcmp(buf, "00000000000000000000000000000000") == 0);
    dispatch_channel(p, 0x90, 60, 100, 0);
    api()->set_param(p, "ch.0.mode", "1");
    CHECK(api()->get_param(p, "notes.0", buf, sizeof(buf)) == 32);
    CHECK(strcmp(buf, "00000000000000000000000000000000") == 0);
    api()->set_param(p, "ch.0.program", "99");
    int found = 0;
    for (int i = 0; i < p->song->smf.property_count; i++) {
        snprintf(buf, sizeof(buf), "property.%d", i);
        char row[256];
        CHECK(api()->get_param(p, buf, row, sizeof(row)) > 0);
        if (strstr(row, "Part 1: original program 6")) found = 1;
    }
    CHECK(found);
    api()->destroy_instance(p);

    header(&b, 1, 1, 480);
    size_t t = track_begin(&b);
    name(&b, "Named part");
    putvlq(&b, 0); put8(&b, 0xF0); put8(&b, 5);
    put8(&b, 0x7E); put8(&b, 0x7F); put8(&b, 9); put8(&b, 3); put8(&b, 0xF7);
    putvlq(&b, 0); put8(&b, 0xFF); put8(&b, 0x58); put8(&b, 4);
    put8(&b, 3); put8(&b, 2); put8(&b, 24); put8(&b, 8);
    putvlq(&b, 0); put8(&b, 0xFF); put8(&b, 0x59); put8(&b, 2);
    put8(&b, 0xFF); put8(&b, 1);
    for (int i = 0; i < 300; i++) name(&b, "More metadata");
    track_end(&b, t);
    smf_song_t song;
    CHECK(smf_parse(b.d, b.n, &song) == SMF_OK);
    CHECK(song.standard == 2);
    CHECK(song.sysex_count == 1);
    CHECK(song.properties_truncated);
    CHECK(song.property_count == SMF_MAX_PROPERTIES);
    CHECK(strstr(song.properties[SMF_MAX_PROPERTIES - 1], "omitted") != NULL);
    CHECK(strstr(song.properties[8], "3/4") != NULL);
    CHECK(strstr(song.properties[9], "minor") != NULL);
    CHECK(strstr(song.properties[6], "D minor") != NULL);
    CHECK(strstr(song.properties[6], "3/4") != NULL);
    smf_free(&song);

    const uint8_t resets[][10] = {
        { 0x7E, 0x7F, 9, 1, 0xF7 },
        { 0x41, 0x10, 0x42, 0x12, 0x40, 0, 0x7F, 0, 0x41, 0xF7 },
        { 0x43, 0x10, 0x4C, 0, 0, 0x7E, 0, 0xF7 },
    };
    const int lengths[] = { 5, 10, 8 }, standards[] = { 1, 3, 4 };
    for (int i = 0; i < 3; i++) {
        header(&b, 0, 1, 480);
        t = track_begin(&b);
        putvlq(&b, 0); put8(&b, 0xF0); put8(&b, (uint8_t)lengths[i]);
        for (int j = 0; j < lengths[i]; j++) put8(&b, resets[i][j]);
        track_end(&b, t);
        CHECK(smf_parse(b.d, b.n, &song) == SMF_OK);
        CHECK(song.standard == standards[i]);
        smf_free(&song);
    }
}

static void test_display_readers_preserve_playback_packets(void) {
    buf_t b;
    make_type1(&b);
    const char *path = write_tmp(&b, "reader_equivalence");
    static pkt_t baseline[MAX_PKTS];
    int count = 0;
    for (int readers = 0; readers < 2; readers++) {
        player_t *p = api()->create_instance("/tmp", NULL);
        CHECK(load_and_wait(p, path) == ST_READY);
        settle(p);
        g_block = 0;
        api()->set_param(p, "transport", "play");
        for (int block = 0; block < 6000; block++) {
            run_blocks(p, 1);
            if (readers) {
                char snapshot[2048], row[128], notes[64];
                CHECK(api()->get_param(p, "ui_state", snapshot, sizeof(snapshot)) > 0);
                CHECK(api()->get_param(p, "notes.2", notes, sizeof(notes)) == 32);
                CHECK(api()->get_param(p, "property.0", row, sizeof(row)) > 0);
            }
        }
        if (!readers) {
            count = g_npkts;
            memcpy(baseline, g_pkts, (size_t)count * sizeof(pkt_t));
        } else {
            CHECK(g_npkts == count);
            CHECK(memcmp(baseline, g_pkts, (size_t)count * sizeof(pkt_t)) == 0);
        }
        api()->destroy_instance(p);
    }
}

static void test_loader_unavailable(void) {
    player_t *p = api()->create_instance("/tmp", NULL);
    CHECK(p != NULL);
    if (!p) return;
    CHECK(p->thread_ok);
    if (p->thread_ok) {
        __atomic_store_n(&p->quit, 1, __ATOMIC_RELEASE);
        pthread_join(p->thread, NULL);
        p->thread_ok = 0;
    }
    api()->set_param(p, "file_path", "/tmp/song.mid");
    CHECK(state_status(p) == ST_ERROR);
    char buf[2048];
    CHECK(api()->get_error(p, buf, sizeof(buf)) > 0);
    CHECK(strcmp(buf, "Loader unavailable") == 0);
    CHECK(api()->get_param(p, "ui_state", buf, sizeof(buf)) > 0);
    CHECK(strstr(buf, "|Loader unavailable|0#") != NULL);
    api()->destroy_instance(p);
}

int main(void) {
    test_parse_type0();
    test_note_mask_ignores_controller_only_channels();
    test_parse_type1();
    test_parse_errors();
    test_parse_smpte();
    test_parse_rmid_and_alien_chunks();
    test_player_type0_playback();
    test_player_tempo_map_type1();
    test_player_mute_solo();
    test_player_key_shift_and_overrides();
    test_player_pacing_and_retry();
    test_player_overload_keeps_note_offs();
    test_player_seek_chase_and_loop();
    test_player_output_usb();
    test_player_preview_pad_notes();
    test_player_load_errors();
    test_ui_state_format();
    test_properties_and_note_reader();
    test_display_readers_preserve_playback_packets();
    test_ab_loop();
    test_ab_loop_tempo_and_smpte();
    test_loader_unavailable();

    char cmd[128];
    snprintf(cmd, sizeof(cmd), "rm -f /tmp/pp_test_%d_*.mid", (int)getpid());
    if (system(cmd) != 0) { /* best effort */ }

    if (g_failures) {
        fprintf(stderr, "%d of %d checks FAILED\n", g_failures, g_checks);
        return 1;
    }
    printf("test_dsp: all %d checks passed\n", g_checks);
    return 0;
}
