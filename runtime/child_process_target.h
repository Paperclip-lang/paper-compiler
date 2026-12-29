#ifndef PAPER_CHILD_PROCESS_TARGET_H
#define PAPER_CHILD_PROCESS_TARGET_H

#include "child_process.h"

typedef struct {
    P_string captured_out, captured_err, error;
    int32_t status, signal;
} PaperChildResult;

static inline char *P_child_argument(PaperChildJob *job, P_string value, P_site site) {
    uint64_t length = P_text_length(value);
    if (length >= SIZE_MAX) P_panic(site, "child process argument is too large");
    char *text = P_allocate((size_t)length + 1, site);
    if (length) P_text_read(value, 0, text, (size_t)length, site);
    if (memchr(text, 0, (size_t)length)) {
        snprintf(job->error, sizeof(job->error), "spawn: argument contains a NUL byte");
    }
    return text;
}

static inline PaperChildJob *P_child_job(bool shell, P_string command, PaperSequence *args, P_site site) {
    uint64_t count = args ? args->length : 0;
    if (count > SIZE_MAX / sizeof(char *) - 2) P_panic(site, "too many child process arguments");
    PaperChildJob *job = P_allocate(sizeof(*job), site);
    job->shell = shell;
    job->argc = (size_t)count + 1;
    job->argv = P_allocate((job->argc + 1) * sizeof(*job->argv), site);
    job->argv[0] = P_child_argument(job, command, site);
    if (args) {
        PaperDomain *home = paper_domain_of(args);
        for (size_t i = 0; i < count; i++) {
            P_string arg;
            paper_buffer_read(args->buffer, home, i * sizeof(arg), &arg, sizeof(arg), P_location(site));
            job->argv[i + 1] = P_child_argument(job, arg, site);
        }
    }
    return job;
}

static inline PaperChildResult *P_child_result(PaperChildJob *job, PaperDomain *home, P_site site) {
    PaperChildResult *value = paper_domain_alloc(home, sizeof(*value), P_location(site));
    *value = (PaperChildResult){
        .captured_out = P_text(job->out.data ? job->out.data : "", job->out.length, home, site),
        .captured_err = P_text(job->err.data ? job->err.data : "", job->err.length, home, site),
        .error = P_text(job->error, strlen(job->error), home, site),
        .status = job->status,
        .signal = job->signal,
    };
    paper_child_free(job);
    return value;
}

static inline PaperChildResult *P_child_sync(PaperChildJob *job, PaperDomain *home, P_site site) {
    paper_child_run(job);
    return P_child_result(job, home, site);
}

#ifdef P_CHILD_ASYNC
static inline void P_child_finish(void *job, void *out, PaperDomain *home, P_site site) {
    *(PaperChildResult **)out = P_child_result(job, home, site);
}

static inline Task *P_child_start(PaperChildJob *job, Drop drop, P_site site) {
    return P_worker_start(job, paper_child_run, P_child_finish, paper_child_free,
                          sizeof(PaperChildResult *), drop, site);
}
#endif

#endif
