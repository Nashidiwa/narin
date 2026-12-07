/*
 * narin_nondumpable.c - Preload constructor enforcing PR_SET_DUMPABLE=0 on Linux
 * Copyright (C) 2026 narin contributors (AGPL-3.0-or-later)
 *
 * Build on Linux VPS:
 *   gcc -shared -fPIC -O2 -Wall -Wextra -o /opt/narin/deploy/libnarin_nondumpable.so /opt/narin/deploy/narin_nondumpable.c
 */
#define _GNU_SOURCE
#include <stdio.h>
#include <sys/prctl.h>
#include <unistd.h>

__attribute__((constructor)) static void narin_enforce_nondumpable(void) {
  if (prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) != 0) {
    perror("narin: prctl(PR_SET_DUMPABLE, 0) failed");
    _exit(78);
  }
  if (prctl(PR_GET_DUMPABLE, 0, 0, 0, 0) != 0) {
    fprintf(stderr, "narin: prctl(PR_GET_DUMPABLE) did not return 0\n");
    _exit(78);
  }
}
