#define _GNU_SOURCE
#include <errno.h>
#include <inttypes.h>
#include <limits.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

enum { LIMIT_FILES = 256, LIMIT_TABLES = 32, TABLE_WIDTH = 16, LIMIT_ROWS = 1000000 };
typedef struct { char *path; unsigned char *data; size_t length; } Source;
typedef struct { int32_t *data; size_t rows; } Table;
static Source sources[LIMIT_FILES];
static int file_count;
static Table tables[LIMIT_TABLES];
static FILE *sections[2];
static int section;
static bool reporting, muted;

static void die(const char *message) {
    fprintf(stderr, "paper: %s\n", message);
    exit(1);
}

static void io_error(const char *name) {
    fprintf(stderr, "paper: %s: %s\n", name, strerror(errno));
    exit(1);
}

static Source *find_source(int32_t file) {
    if (file < 0 || file >= file_count) die("invalid source handle");
    return &sources[file];
}

void paper_diagnostic_start(int32_t file, int32_t position);

static int32_t load(const char *name, int32_t importer, int32_t location) {
    char *path = realpath(name, NULL);
    if (!path) {
        const int error = errno;
        if (importer < 0) io_error(name);
        paper_diagnostic_start(importer, location);
        fprintf(stderr, "cannot resolve source file '%s': %s\n", name, strerror(error));
        exit(1);
    }
    for (int i = 0; i < file_count; i++) {
        if (!strcmp(path, sources[i].path)) {
            free(path);
            return i;
        }
    }
    if (file_count == LIMIT_FILES) die("too many source modules");
    FILE *file = fopen(path, "rb");
    if (!file) io_error(path);
    if (fseek(file, 0, SEEK_END)) io_error(path);
    long length = ftell(file);
    if (length < 0 || length > 16 * 1024 * 1024) die("source exceeds 16 MiB");
    if (fseek(file, 0, SEEK_SET)) io_error(path);
    unsigned char *data = malloc((size_t)length + 1);
    if (!data) die("out of memory");
    if (fread(data, 1, (size_t)length, file) != (size_t)length) io_error(path);
    if (fclose(file)) io_error(path);
    sources[file_count] = (Source){path, data, (size_t)length};
    return file_count++;
}

int32_t paper_open_root(void) {
    const char *path = getenv("PAPER_BOOT_SOURCE");
    if (!path || !*path) die("PAPER_BOOT_SOURCE must name the entry file");
    return load(path, -1, 0);
}

int32_t paper_open_import(int32_t file, int32_t start, int32_t end) {
    Source *source = find_source(file);
    if (start < 0 || end < start || (size_t)end > source->length) die("invalid import source range");
    size_t size = (size_t)(end - start);
    const char *slash = strrchr(source->path, '/');
    size_t dir = slash ? (size_t)(slash - source->path) + 1 : 0;
    char *name = malloc(dir + size + 7);
    if (!name) die("out of memory");
    memcpy(name, source->path, dir);
    memcpy(name + dir, source->data + start, size);
    bool suffixed = size >= 6 && !memcmp(name + dir + size - 6, ".paper", 6);
    strcpy(name + dir + size, suffixed ? "" : ".paper");
    int32_t result = load(name, file, start - 1);
    free(name);
    return result;
}

int32_t paper_file_count(void) { return file_count; }

int32_t paper_source_byte(int32_t file, int32_t position) {
    Source *source = find_source(file);
    if (position < 0 || (size_t)position >= source->length) return -1;
    return source->data[position];
}

int32_t paper_word(int32_t table, int32_t row, int32_t column) {
    if (table < 0 || table >= LIMIT_TABLES || row < 0 || row >= LIMIT_ROWS || column < 0 || column >= TABLE_WIDTH) {
        die("compiler storage index out of bounds");
    }
    Table *t = &tables[table];
    return (size_t)row < t->rows ? t->data[(size_t)row * TABLE_WIDTH + (size_t)column] : 0;
}

void paper_store(int32_t table, int32_t row, int32_t column, int32_t value) {
    if (table < 0 || table >= LIMIT_TABLES || row < 0 || row >= LIMIT_ROWS || column < 0 || column >= TABLE_WIDTH) {
        die("compiler storage index out of bounds");
    }
    Table *t = &tables[table];
    if ((size_t)row >= t->rows) {
        size_t rows = t->rows ? t->rows * 2 : 32;
        while (rows <= (size_t)row) rows *= 2;
        int32_t *items = realloc(t->data, rows * TABLE_WIDTH * sizeof(*items));
        if (!items) die("out of memory");
        memset(items + t->rows * TABLE_WIDTH, 0, (rows - t->rows) * TABLE_WIDTH * sizeof(*items));
        t->rows = rows;
        t->data = items;
    }
    t->data[(size_t)row * TABLE_WIDTH + (size_t)column] = value;
}

static FILE *output(void) {
    if (reporting) return stderr;
    if (!sections[section]) {
        sections[section] = tmpfile();
        if (!sections[section]) io_error("temporary compiler output");
    }
    return sections[section];
}

void paper_output_section(int32_t number) {
    if (number < 0 || number >= 2) die("invalid output section");
    section = number;
}

void paper_mute_output(int32_t mute) { muted = mute != 0; }

void paper_write(int32_t byte) {
    if (muted && !reporting) return;
    if (fputc(byte, output()) == EOF) io_error("compiler output");
}

void paper_write_unsigned(uint64_t number) {
    if (muted && !reporting) return;
    if (fprintf(output(), "%" PRIu64, number) < 0) io_error("compiler output");
}

void paper_write_span(int32_t file, int32_t start, int32_t end) {
    if (muted && !reporting) return;
    Source *source = find_source(file);
    if (start < 0 || end < start || (size_t)end > source->length) die("invalid output source range");
    size_t size = (size_t)(end - start);
    if (size && fwrite(source->data + start, 1, size, output()) != size) io_error("compiler output");
}

void paper_diagnostic_start(int32_t file, int32_t position) {
    Source *source = find_source(file);
    if (position < 0 || (size_t)position > source->length) die("invalid diagnostic location");
    int line = 1, column = 1;
    for (int i = 0; i < position; i++) {
        if (source->data[i] == '\r' || source->data[i] == '\n') {
            if (source->data[i] != '\n' || i == 0 || source->data[i - 1] != '\r') line++;
            column = 1;
        } else {
            column++;
        }
    }
    fprintf(stderr, "%s:%d:%d: error: ", source->path, line, column);
    reporting = true;
}

void paper_abort(void) { exit(1); }

void paper_commit_output(void) {
    unsigned char buffer[8192];
    for (size_t i = 0; i < 2; i++) {
        FILE *file = sections[i];
        if (!file) continue;
        if (fflush(file) || fseek(file, 0, SEEK_SET)) io_error("temporary compiler output");
        size_t length;
        while ((length = fread(buffer, 1, sizeof(buffer), file))) {
            if (fwrite(buffer, 1, length, stdout) != length) io_error("compiler output");
        }
        if (ferror(file) || fclose(file)) io_error("temporary compiler output");
    }
    if (fflush(stdout)) io_error("compiler output");
}

void paper_write_path(int32_t file) {
    if (muted && !reporting) return;
    const unsigned char *path = (const unsigned char *)find_source(file)->path;
    FILE *stream = output();
    if (fputc('"', stream) == EOF) io_error("compiler output");
    for (; *path; path++) {
        if (fprintf(stream, "\\x%02x", *path) < 0) io_error("compiler output");
    }
    if (fputc('"', stream) == EOF) io_error("compiler output");
}

int32_t paper_ir_stage(void) {
    const char *stage = getenv("PAPER_BOOT_IR");
    if (stage && !strcmp(stage, "hir")) return 1;
    if (stage && !strcmp(stage, "mir")) return 2;
    return 0;
}

void paper_write_json_path(int32_t file) {
    if (muted && !reporting) return;
    const unsigned char *path = (const unsigned char *)find_source(file)->path;
    FILE *stream = output();
    if (fputc('"', stream) == EOF) io_error("compiler output");
    for (; *path; path++) {
        if (*path < 32) {
            if (fprintf(stream, "\\u%04x", (unsigned)*path) < 0) io_error("compiler output");
        } else {
            if ((*path == '"' || *path == '\\') && fputc('\\', stream) == EOF) io_error("compiler output");
            if (fputc(*path, stream) == EOF) io_error("compiler output");
        }
    }
    if (fputc('"', stream) == EOF) io_error("compiler output");
}
