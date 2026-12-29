#ifndef PAPER_HTTP_TARGET_H
#define PAPER_HTTP_TARGET_H

#include "paper_http.h"

typedef struct { P_string method, target, headers, body, error; } P_HttpRequest;
typedef struct { int32_t status; P_string headers, body, error; } P_HttpResponse;

static inline char *P_http_input(P_string input, size_t limit, bool binary, P_site site) {
    uint64_t size = input ? P_text_length(input) : 0;
    if (size > limit) P_panic(site, "HTTP input exceeds size limit");
    char *result = P_allocate((size_t)size + 1, site);
    if (size) P_text_read(input, 0, result, (size_t)size, site);
    if (!binary && memchr(result, 0, (size_t)size)) P_panic(site, "HTTP input contains a NUL byte");
    return result;
}

static inline char **P_http_headers(PaperSequence *headers, P_site site) {
    if (!headers || !headers->length) return NULL;
    if (headers->length > 256) P_panic(site, "too many outgoing HTTP headers");
    char **lines = P_allocate((size_t)headers->length * sizeof(*lines), site);
    PaperDomain *home = paper_domain_of(headers);
    for (size_t i = 0; i < headers->length; i++) {
        P_string text;
        paper_buffer_read(headers->buffer, home, i * sizeof(text), &text, sizeof(text), P_location(site));
        lines[i] = P_http_input(text, PAPER_HTTP_LINE_LIMIT, false, site);
    }
    return lines;
}

static inline void P_http_free_headers(char **lines, size_t count) {
    for (size_t i = 0; i < count; i++) free(lines[i]);
    free(lines);
}

static inline P_string P_http_text(const char *text, PaperDomain *home, P_site site) {
    if (!text) text = "";
    return P_text(text, strlen(text), home, site);
}

static inline P_string P_http_bytes(PaperHttpBytes bytes, PaperDomain *home, P_site site) {
    return P_text(bytes.data ? bytes.data : "", bytes.length, home, site);
}

static inline P_HttpResponse *P_http_fetch(const char *method, P_string url, P_string body,
                                          PaperSequence *headers, PaperDomain *home, P_site site) {
    char *address = P_http_input(url, PAPER_HTTP_LINE_LIMIT, false, site);
    char *data = P_http_input(body, PAPER_HTTP_BODY_LIMIT, true, site);
    char **lines = P_http_headers(headers, site);
    size_t count = headers ? headers->length : 0;
    PaperHttpMessage message = paper_http_request(method, address, data, body ? P_text_length(body) : 0,
                                                  lines, count, P_location(site));
    free(address);
    free(data);
    P_http_free_headers(lines, count);
    P_HttpResponse *result = paper_domain_alloc(home, sizeof(*result), P_location(site));
    result->status = message.status;
    result->headers = P_http_bytes(message.headers, home, site);
    result->body = P_http_bytes(message.body, home, site);
    result->error = P_http_text(message.error, home, site);
    paper_http_free(message);
    return result;
}

static inline P_HttpResponse *P_http_get(P_string url, PaperDomain *home, P_site site) {
    return P_http_fetch("GET", url, NULL, NULL, home, site);
}

static inline P_HttpResponse *P_http_request(P_string method, P_string url, P_string body,
                                             PaperSequence *headers, PaperDomain *home, P_site site) {
    char *verb = P_http_input(method, PAPER_HTTP_LINE_LIMIT, false, site);
    P_HttpResponse *result = P_http_fetch(verb, url, body, headers, home, site);
    free(verb);
    return result;
}

static inline P_HttpRequest *P_http_read(P_NetSocket *socket, PaperDomain *home, P_site site) {
    PaperHttpMessage message = paper_http_read_request(socket->socket, P_location(site));
    P_HttpRequest *result = paper_domain_alloc(home, sizeof(*result), P_location(site));
    result->method = P_http_text(message.method, home, site);
    result->target = P_http_text(message.target, home, site);
    result->headers = P_http_bytes(message.headers, home, site);
    result->body = P_http_bytes(message.body, home, site);
    result->error = P_http_text(message.error, home, site);
    paper_http_free(message);
    return result;
}

static inline void P_http_respond(P_NetSocket *socket, int32_t status, P_string body, PaperSequence *headers, P_site site) {
    char *data = P_http_input(body, PAPER_HTTP_BODY_LIMIT, true, site);
    char **lines = P_http_headers(headers, site);
    size_t count = headers ? headers->length : 0;
    const char *error = paper_http_respond(socket->socket, status, data, P_text_length(body),
                                          lines, count, P_location(site));
    P_http_free_headers(lines, count);
    free(data);
    if (error) P_panic(site, error);
}

static inline P_string P_http_header(P_string headers, P_string name, PaperDomain *home, P_site site) {
    char *block = P_http_input(headers, 65536, false, site);
    char *key = P_http_input(name, PAPER_HTTP_LINE_LIMIT, false, site);
    const char *value;
    size_t size;
    P_string result;
    if (paper_http_header(block, key, &value, &size)) result = P_text(value, size, home, site);
    else result = P_text("", 0, home, site);
    free(block);
    free(key);
    return result;
}

#ifdef P_HTTP_STREAM
typedef struct { P_string method, target, headers; P_IoStream *body; P_string error; } P_HttpStreamRequest;
typedef struct { int32_t status; P_string headers; P_IoStream *body; P_string error; } P_HttpStreamResponse;

static const PaperIoBackend P_http_reader = {.read = paper_http_stream_read, .drop = paper_http_input_drop};
static const PaperIoBackend P_http_writer = {
    .write = paper_http_stream_write, .end = paper_http_stream_end, .drop = paper_http_output_drop,
};

static inline P_IoStream *P_http_body(PaperHttpInput *input, PaperDomain *home, P_site site) {
    const char *at = P_location(site);
    return P_io_owner(paper_io_backend(&P_http_reader, input, at), home, site);
}

static inline P_HttpStreamResponse *P_http_stream_response(PaperHttpMessage message, PaperHttpInput *body,
                                                            PaperDomain *home, P_site site) {
    P_HttpStreamResponse *result = paper_domain_alloc(home, sizeof(*result), P_location(site));
    *result = (P_HttpStreamResponse){
        .status = message.status,
        .headers = P_http_bytes(message.headers, home, site),
        .body = P_http_body(body, home, site),
        .error = P_http_text(message.error, home, site),
    };
    paper_http_free(message);
    return result;
}

static inline P_HttpStreamResponse *P_http_get_stream(P_string url, PaperSequence *headers, PaperDomain *home, P_site site) {
    char *address = P_http_input(url, PAPER_HTTP_LINE_LIMIT, false, site);
    char **lines = P_http_headers(headers, site);
    size_t count = headers ? headers->length : 0;
    PaperHttpInput *body = NULL;
    PaperHttpMessage message = paper_http_get_stream(address, lines, count, &body, P_location(site));
    free(address);
    P_http_free_headers(lines, count);
    return P_http_stream_response(message, body, home, site);
}

static inline P_IoStream *P_http_open_request(P_string method, P_string url, PaperSequence *headers,
                                               PaperDomain *home, P_site site) {
    char *verb = P_http_input(method, PAPER_HTTP_LINE_LIMIT, false, site);
    char *address = P_http_input(url, PAPER_HTTP_LINE_LIMIT, false, site);
    char **lines = P_http_headers(headers, site);
    size_t count = headers ? headers->length : 0;
    const char *at = P_location(site);
    PaperHttpOutput *output = paper_http_open_request(verb, address, lines, count, at);
    free(verb);
    free(address);
    P_http_free_headers(lines, count);
    return P_io_owner(paper_io_backend(&P_http_writer, output, at), home, site);
}

typedef struct { PaperHttpMessage message; PaperHttpInput *body; } P_HttpIncoming;

static inline void P_http_read_upload_result(void *output, void *context, const char *at) {
    P_HttpIncoming *incoming = context;
    incoming->message = paper_http_read_response_stream(output, &incoming->body, at);
}

static inline P_HttpStreamResponse *P_http_read_response(P_IoStream *upload, PaperDomain *home, P_site site) {
    P_HttpIncoming incoming = {0};
    paper_io_use_backend(upload->native, &P_http_writer, P_http_read_upload_result, &incoming, P_location(site));
    return P_http_stream_response(incoming.message, incoming.body, home, site);
}

static inline P_HttpStreamRequest *P_http_read_request_stream(P_NetSocket *socket, PaperDomain *home, P_site site) {
    paper_domain_export(socket, home, P_location(site));
    PaperHttpInput *body = NULL;
    PaperHttpMessage message = paper_http_read_request_stream(socket->socket, &body, P_location(site));
    P_HttpStreamRequest *result = paper_domain_alloc(home, sizeof(*result), P_location(site));
    *result = (P_HttpStreamRequest){
        .method = P_http_text(message.method, home, site),
        .target = P_http_text(message.target, home, site),
        .headers = P_http_bytes(message.headers, home, site),
        .body = P_http_body(body, home, site),
        .error = P_http_text(message.error, home, site),
    };
    paper_http_free(message);
    return result;
}

static inline P_IoStream *P_http_respond_stream(P_NetSocket *socket, int32_t status, PaperSequence *headers,
                                                PaperDomain *home, P_site site) {
    const char *at = P_location(site);
    paper_domain_export(socket, home, at);
    char **lines = P_http_headers(headers, site);
    size_t count = headers ? headers->length : 0;
    PaperHttpOutput *output = paper_http_respond_stream(socket->socket, status, lines, count, at);
    P_http_free_headers(lines, count);
    return P_io_owner(paper_io_backend(&P_http_writer, output, at), home, site);
}
#endif

#endif
