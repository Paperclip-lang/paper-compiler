#ifndef PAPER_CHILD_PROCESS_H
#define PAPER_CHILD_PROCESS_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef struct {
    char *data;
    size_t length, capacity;
} PaperChildOutput;

typedef struct {
    char **argv;
    size_t argc;
    bool shell;
    PaperChildOutput out, err;
    int32_t status, signal;
    char error[512];
} PaperChildJob;

void paper_child_run(void *job);
void paper_child_free(void *job);

#endif
