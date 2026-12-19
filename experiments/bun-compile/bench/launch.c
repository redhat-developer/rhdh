// Minimal CPU-affinity launcher for the container benchmarks.
#define _GNU_SOURCE
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static void set_affinity(const char *spec) {
  cpu_set_t set;
  CPU_ZERO(&set);
  char *copy = strdup(spec);
  char *token = strtok(copy, ",");
  while (token) {
    int first = atoi(token);
    int last = first;
    char *dash = strchr(token, '-');
    if (dash) last = atoi(dash + 1);
    for (int cpu = first; cpu <= last && cpu < CPU_SETSIZE; cpu++) {
      CPU_SET(cpu, &set);
    }
    token = strtok(NULL, ",");
  }
  free(copy);
  if (sched_setaffinity(0, sizeof(set), &set) != 0) {
    perror("sched_setaffinity");
    exit(1);
  }
}

int main(int argc, char **argv) {
  if (argc < 3) {
    fprintf(stderr, "usage: launch <cpu-list> <command> [args...]\n");
    return 2;
  }
  set_affinity(argv[1]);
  execvp(argv[2], &argv[2]);
  perror("execvp");
  return 127;
}
