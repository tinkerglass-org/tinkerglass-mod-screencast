// SPDX-License-Identifier: AGPL-3.0-or-later
/* keys.c — see keys.h. */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <errno.h>
#include <fcntl.h>
#include <linux/input.h>
#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

#include "keys.h"
#include "tg_contract.h"

#define HOLD_US 100000       /* as tinkerglass's own presses: key_hold_ms in its contract/device.json */
#define GAP_US  100000       /* between two presses */
#define QUEUE   4            /* more would still be pressed long after the hand stopped */

const char *keys_dir = TG_PATH_INPUT_DIR;

/* the contract's names: the joystick's codes are mirrored, so never raw codes here */
static const struct { const char *dev; unsigned short code; } KEYS[] = {
    [KEYS_UP]    = { TG_KEY_UP_DEV, TG_KEY_UP_CODE },
    [KEYS_DOWN]  = { TG_KEY_DOWN_DEV, TG_KEY_DOWN_CODE },
    [KEYS_LEFT]  = { TG_KEY_LEFT_DEV, TG_KEY_LEFT_CODE },
    [KEYS_RIGHT] = { TG_KEY_RIGHT_DEV, TG_KEY_RIGHT_CODE },
    [KEYS_OK]    = { TG_KEY_OK_DEV, TG_KEY_OK_CODE },
    [KEYS_BACK]  = { TG_KEY_BACK_DEV, TG_KEY_BACK_CODE },
};

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_cond = PTHREAD_COND_INITIALIZER;
static pthread_t g_thread;
static int g_running, g_stopping;
static uint32_t g_queue[QUEUE];
static int g_n;
static char g_why[128];

static int emit(int fd, unsigned short code, int value) {
    struct input_event ev[2];
    memset(ev, 0, sizeof ev);
    ev[0].type = EV_KEY;
    ev[0].code = code;
    ev[0].value = value;
    ev[1].type = EV_SYN;
    ev[1].code = SYN_REPORT;
    ssize_t w = write(fd, ev, sizeof ev);
    if (w == (ssize_t)sizeof ev) return 0;
    if (w >= 0) errno = EIO;
    return -1;
}

/* 0, or the errno. Opened for each press: DJI's UI makes the joystick's device anew when it restarts. */
static int press(uint32_t key) {
    char path[128];
    snprintf(path, sizeof path, "%s/%s", keys_dir, KEYS[key].dev);
    int fd = open(path, O_WRONLY | O_CLOEXEC);
    if (fd < 0) return errno;
    int err = emit(fd, KEYS[key].code, 1) < 0 ? errno : 0;
    usleep(HOLD_US);
    /* also after a press that failed: it may have gone in without its report */
    if (emit(fd, KEYS[key].code, 0) < 0 && !err) err = errno;
    close(fd);
    return err;
}

static void *run(void *unused) {
    (void)unused;
    pthread_mutex_lock(&g_mu);
    for (;;) {
        while (!g_n && !g_stopping) pthread_cond_wait(&g_cond, &g_mu);
        if (g_stopping) break;
        uint32_t key = g_queue[0];
        memmove(g_queue, g_queue + 1, (size_t)--g_n * sizeof g_queue[0]);
        pthread_mutex_unlock(&g_mu);
        int err = press(key);
        if (!err) usleep(GAP_US);
        pthread_mutex_lock(&g_mu);
        if (err) snprintf(g_why, sizeof g_why, "cannot press a button (%s): %s", KEYS[key].dev, strerror(err));
    }
    pthread_mutex_unlock(&g_mu);
    return NULL;
}

int keys_press(uint32_t key, char *why, size_t n) {
    if (key < KEYS_UP || key > KEYS_BACK) {
        snprintf(why, n, "no button %u", key);
        return -1;
    }
    int r = -1;
    pthread_mutex_lock(&g_mu);
    if (!g_running) {
        g_stopping = g_n = 0;
        g_why[0] = 0;
        g_running = pthread_create(&g_thread, NULL, run, NULL) == 0;
    }
    if (!g_running) snprintf(why, n, "cannot start the thread that presses buttons");
    else if (g_n == QUEUE) snprintf(why, n, "too many button presses at once: some were left out");
    else {
        g_queue[g_n++] = key;
        pthread_cond_signal(&g_cond);
        r = 0;
    }
    pthread_mutex_unlock(&g_mu);
    return r;
}

int keys_failed(char *why, size_t n) {
    pthread_mutex_lock(&g_mu);
    int r = g_why[0] != 0;
    if (r) snprintf(why, n, "%s", g_why);
    g_why[0] = 0;
    pthread_mutex_unlock(&g_mu);
    return r;
}

void keys_stop(void) {
    pthread_mutex_lock(&g_mu);
    int running = g_running;
    g_stopping = 1;
    g_n = 0;
    pthread_cond_signal(&g_cond);
    pthread_mutex_unlock(&g_mu);
    if (!running) return;
    pthread_join(g_thread, NULL);
    g_running = 0;
}
