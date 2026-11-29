/*
 * Standard MIDI File (SMF) loader.
 *
 * Parses type 0 and type 1 files into a single, time-sorted event list that
 * the player walks in order. Type 2 (independent sequences) is rejected.
 *
 * Everything in here allocates and (for smf_load_file) performs file I/O, so
 * it must only ever be called from the loader worker thread or from tests --
 * never from a plugin entry point (see the threading contract in
 * include/plugin_api_v1.h).
 */

#ifndef SMF_H
#define SMF_H

#include <stddef.h>
#include <stdint.h>

#define SMF_MAX_EVENTS     (1u << 20)   /* hard cap: ~1M events (12 MB) */
#define SMF_MAX_FILE_SIZE  (16u * 1024u * 1024u)
#define SMF_TITLE_LEN      64
#define SMF_MAX_PROPERTIES 256
#define SMF_PROPERTY_LEN   128

/* Event status values. 0x80-0xEF are channel-voice messages exactly as in
 * MIDI; SMF_EV_TEMPO is the only meta event the player needs. */
#define SMF_EV_TEMPO       0xFF

#define SMF_DEFAULT_TEMPO  500000u      /* us per quarter note = 120 BPM */

typedef struct {
    uint32_t tick;      /* absolute tick */
    uint32_t data;      /* SMF_EV_TEMPO: microseconds per quarter note */
    uint8_t  status;    /* 0x80-0xEF channel message, or SMF_EV_TEMPO */
    uint8_t  d1;
    uint8_t  d2;
    uint8_t  track;     /* source track (clamped to 255) */
} smf_event_t;

typedef struct {
    int          format;          /* 0 or 1 */
    int          ntracks;         /* MTrk chunks actually read */
    uint16_t     division;        /* ticks per quarter note (metrical) */
    uint32_t     smpte_tps;       /* >0: SMPTE timing, ticks per second */
    smf_event_t *events;
    uint32_t     event_count;
    uint32_t     end_tick;        /* tick of the last event (incl. end-of-track) */
    uint16_t     channel_mask;    /* bit n set: channel n carries any event */
    uint16_t     note_mask;       /* bit n set: channel n plays notes */
    uint8_t      first_program[16]; /* first program change per channel, 0xFF none */
    uint32_t     initial_tempo;   /* first tempo (us/qn) */
    double       duration_sec;    /* playing time at 100% speed */
    char         title[SMF_TITLE_LEN]; /* first track/sequence name, may be "" */
    uint32_t     note_count;
    uint32_t     tempo_count;
    uint32_t     sysex_count;
    uint16_t     property_count;
    uint8_t      properties_truncated;
    uint8_t      standard;        /* 0 unknown, 1 GM, 2 GM2, 3 GS, 4 XG */
    uint8_t      key_known, key_minor, time_known, time_numerator, time_power;
    int8_t       key_signature;
    char         properties[SMF_MAX_PROPERTIES][SMF_PROPERTY_LEN];
} smf_song_t;

/* Error codes */
#define SMF_OK               0
#define SMF_ERR_IO          -1
#define SMF_ERR_TOO_BIG     -2
#define SMF_ERR_NOMEM       -3
#define SMF_ERR_NOT_SMF     -4
#define SMF_ERR_FORMAT2     -5
#define SMF_ERR_BAD_HEADER  -6
#define SMF_ERR_NO_TRACKS   -7

/* Parse an in-memory SMF image. On success fills *out (which must be zeroed
 * or freshly released) and returns SMF_OK. */
int  smf_parse(const uint8_t *buf, size_t len, smf_song_t *out);

/* Read and parse a file. */
int  smf_load_file(const char *path, smf_song_t *out);

/* Release everything owned by *s and zero it. Safe on a zeroed struct. */
void smf_free(smf_song_t *s);

/* Human-readable message for an error code. */
const char *smf_strerror(int err);

/* Seconds from the start of the song to `tick` at 100% speed, following the
 * tempo map. O(number of events before tick). */
double smf_tick_to_seconds(const smf_song_t *s, uint32_t tick);

#endif
