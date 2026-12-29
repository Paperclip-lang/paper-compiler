#ifndef PAPER_HTTP_H
#define PAPER_HTTP_H

#include "paper_net.h"

enum { PAPER_HTTP_LINE_LIMIT = 8192, PAPER_HTTP_BODY_LIMIT = 16 * 1024 * 1024 };

typedef struct {
    char *data;
    size_t length, capacity;
} PaperHttpBytes;

typedef struct {
    char *method, *target;
    PaperHttpBytes headers, body;
    const char *error;
    int status;
} PaperHttpMessage;

PaperHttpMessage paper_http_request(const char *method, const char *url, const char *body, size_t length,
                                    char *const *headers, size_t count, const char *at);
PaperHttpMessage paper_http_read_request(PaperSocket *socket, const char *at);
const char *paper_http_respond(PaperSocket *socket, int status, const char *body, size_t length,
                               char *const *headers, size_t count, const char *at);
bool paper_http_header(const char *headers, const char *name, const char **value, size_t *length);
void paper_http_free(PaperHttpMessage message);

#endif
