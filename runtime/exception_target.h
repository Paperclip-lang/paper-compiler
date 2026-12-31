#ifndef PAPER_EXCEPTION_TARGET_H
#define PAPER_EXCEPTION_TARGET_H

static inline void P_exception_frame(P_exception *error, const char *function, P_site site) {
#ifdef P_NO_STACK_TRACE
    (void)error;
    (void)function;
    (void)site;
#else
    P_string previous = error->P_EXCEPTION_TRACE_FIELD;
    const uint64_t length = P_text_length(previous);
    if (length >= 65536) return;
    const char *separator = length ? "\n" : "";
    const char *format = "%s  at %s (%s:%d:%d)";
    int bytes = snprintf(NULL, 0, format, separator, function, site.path, site.line, site.column);
    if (bytes < 0) P_panic(site, "cannot format exception frame");
    char *frame = P_allocate((size_t)bytes + 1, site);
    snprintf(frame, (size_t)bytes + 1, format, separator, function, site.path, site.line, site.column);
    PaperDomain *home = paper_domain_of(error);
    P_string text = P_text(frame, (uint64_t)bytes, home, site);
    free(frame);
    error->P_EXCEPTION_TRACE_FIELD = P_text_concat(previous, text, home, site);
    P_drop14(previous);
    P_drop14(text);
#endif
}

static inline void P_exception_start(P_exception *error, const char *function, P_site site) {
    if (!P_text_length(error->P_EXCEPTION_TRACE_FIELD)) P_exception_frame(error, function, site);
}

#endif
