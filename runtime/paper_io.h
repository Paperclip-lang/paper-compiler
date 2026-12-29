#ifndef PAPER_IO_H
#define PAPER_IO_H

#include "paper_net.h"
#include <stdint.h>

typedef struct PaperIoStream PaperIoStream;
typedef struct PaperIoPipe PaperIoPipe;

enum { PAPER_IO_DEFAULT_CHUNK = 65536, PAPER_IO_MAX_CHUNK = 16 * 1024 * 1024 };

PaperIoStream *paper_io_memory(char *data, size_t length, const char *at);
PaperIoStream *paper_io_open(const char *path, bool writing, const char *at);
PaperIoStream *paper_io_socket(PaperSocket *socket, const char *at);
PaperIoStream *paper_io_child_pipe(intptr_t end, bool writing, const char *at);
void paper_io_retain(PaperIoStream *stream);
void paper_io_release(PaperIoStream *stream);

size_t paper_io_read(PaperIoStream *stream, char *data, size_t limit, const char *at);
void paper_io_write(PaperIoStream *stream, const char *data, size_t length, const char *at);
void paper_io_end(PaperIoStream *stream, const char *at);
void paper_io_close(PaperIoStream *stream, const char *at);

PaperIoPipe *paper_io_pipe(PaperIoStream *source, PaperIoStream *sink, size_t chunk, const char *at);
void paper_io_pipe_run(void *job);
void paper_io_pipe_cancel(void *job);
void paper_io_pipe_free(void *job);
uint64_t paper_io_pipe_count(const PaperIoPipe *job);

#endif
