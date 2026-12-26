// SPDX-License-Identifier: AGPL-3.0-or-later
/*
 * keys.h — presses the goggles' buttons for the PC (the KEY record, bridge.h): the events of the
 * hardware buttons, written into the same input devices.
 */
#ifndef TG_SCREENCAST_KEYS_H
#define TG_SCREENCAST_KEYS_H

#include <stddef.h>
#include <stdint.h>

/* The KEY record's numbers (web/wire.ts has the same). */
enum { KEYS_UP = 1, KEYS_DOWN, KEYS_LEFT, KEYS_RIGHT, KEYS_OK, KEYS_BACK };

/* Queue one press and release. A thread of its own does them, so a video write that stalls never
 * holds a button down. 0; -1 with the reason in why: no such key, or too many are waiting. */
int  keys_press(uint32_t key, char *why, size_t n);
/* 1 with the reason in why when a queued press has failed since the last call, else 0 */
int  keys_failed(char *why, size_t n);
/* Drop what waits, finish the press under way (its release too) and end the thread. */
void keys_stop(void);

/* where the input devices are (host tests change it) */
extern const char *keys_dir;

#endif
