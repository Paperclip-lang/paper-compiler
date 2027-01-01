#ifndef PAPER_TIMEOUT_TARGET_H
#define PAPER_TIMEOUT_TARGET_H

typedef struct {
    Task *child, *timer;
    void *error;
    void *(*make_error)(P_site);
    P_site site;
    _Alignas(max_align_t) unsigned char result[];
} P_timeout_frame;

static inline int P_timeout_step(void *frame, int cancel) {
    P_timeout_frame *pending = frame;
    if (!cancel) {
        int status = paper_task_take_checked(&pending->child, pending->result, &pending->error);
        if (!status) {
            if (!paper_task_take(&pending->timer, NULL)) return 0;
            pending->error = pending->make_error(pending->site);
        }
    }
    P_cleanup_task(&pending->child);
    P_cleanup_task(&pending->timer);
    return 1;
}

static inline Task *P_task_timeout(Task *child, uint64_t milliseconds, size_t size, Drop drop_result,
                                   Drop drop_error, void *(*make_error)(P_site), P_site site) {
    const char *at = P_location(site);
    size_t offset = offsetof(P_timeout_frame, result);
    if (size > SIZE_MAX - offset) P_panic(site, "timeout result exceeds address space");
    Task *task = paper_task_start(offset + size, offset, size, P_timeout_step, drop_result, at);
    P_timeout_frame *pending = paper_task_frame(task);
    pending->child = child;
    pending->timer = P_time_sleep(milliseconds, site, at);
    pending->make_error = make_error;
    pending->site = site;
    paper_task_set_error_slot(task, &pending->error, drop_error);
    return task;
}

#endif
