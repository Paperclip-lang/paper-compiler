#ifndef _WIN32
#define _GNU_SOURCE
#endif
#include "child_process.h"

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static void child_error(PaperChildJob *job, const char *operation, const char *message) {
    if (!job->error[0]) snprintf(job->error, sizeof(job->error), "%s: %s", operation, message);
    job->status = -1;
}

static bool append(PaperChildOutput *out, const char *bytes, size_t count) {
    if (count > SIZE_MAX - out->length) return false;
    size_t needed = out->length + count;
    if (needed > out->capacity) {
        size_t capacity = out->capacity ? out->capacity : 4096;
        while (capacity < needed) capacity = capacity <= SIZE_MAX / 2 ? capacity * 2 : needed;
        char *data = realloc(out->data, capacity);
        if (!data) return false;
        out->data = data;
        out->capacity = capacity;
    }
    if (count) memcpy(out->data + out->length, bytes, count);
    out->length = needed;
    return true;
}

#ifdef _WIN32
#include "os_cwd.h"

static void windows_error(PaperChildJob *job, const char *operation, DWORD code) {
    wchar_t text[256];
    DWORD size = FormatMessageW(FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS,
                                NULL, code, 0, text, sizeof(text) / sizeof(*text), NULL);
    while (size && (text[size - 1] == L'\r' || text[size - 1] == L'\n')) text[--size] = 0;
    char *message = size ? paper_os_utf8(text) : NULL;
    if (message) {
        child_error(job, operation, message);
        free(message);
    } else {
        char fallback[48];
        snprintf(fallback, sizeof(fallback), "Win32 error %lu", (unsigned long)code);
        child_error(job, operation, fallback);
    }
}

static void close_handle(HANDLE *handle) {
    if (*handle && *handle != INVALID_HANDLE_VALUE) CloseHandle(*handle);
    *handle = NULL;
}

static bool create_pipe(HANDLE *read_end, HANDLE *write_end, SECURITY_ATTRIBUTES *security) {
    return CreatePipe(read_end, write_end, security, 0) &&
           SetHandleInformation(*read_end, HANDLE_FLAG_INHERIT, 0);
}

// Encode arguments for the Windows CRT command-line parser, including empty
// strings, literal quotes, and runs of backslashes before a quote or the end.
static bool quote_arg(PaperChildOutput *line, const char *arg) {
    if (!append(line, "\"", 1)) return false;
    while (*arg) {
        const char *start = arg;
        while (*arg == '\\') arg++;
        size_t slashes = (size_t)(arg - start);
        if (!append(line, start, slashes)) return false;
        if ((!*arg || *arg == '"') && !append(line, start, slashes)) return false;
        if (*arg == '"' && !append(line, "\\", 1)) return false;
        if (*arg && !append(line, arg++, 1)) return false;
    }
    return append(line, "\"", 1);
}

static wchar_t *wide_command(PaperChildJob *job, PaperChildOutput *line) {
    int length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, line->data, -1, NULL, 0);
    if (!length) {
        windows_error(job, "convert command", GetLastError());
        return NULL;
    }
    if (length > 32767) {
        child_error(job, "spawn", "command line exceeds Windows limit");
        return NULL;
    }
    wchar_t *wide = malloc((size_t)length * sizeof(*wide));
    if (!wide) {
        child_error(job, "spawn", "out of memory");
        return NULL;
    }
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, line->data, -1, wide, length)) {
        windows_error(job, "convert command", GetLastError());
        free(wide);
        return NULL;
    }
    return wide;
}

static char *shell_program(PaperChildJob *job) {
    wchar_t path[32768];
    DWORD length = GetEnvironmentVariableW(L"ComSpec", path, sizeof(path) / sizeof(*path));
    if (!length) {
        UINT limit = sizeof(path) / sizeof(*path) - 8;
        length = GetSystemDirectoryW(path, limit);
        if (!length || length >= limit) {
            windows_error(job, "find command interpreter", GetLastError());
            return NULL;
        }
        memcpy(path + length, L"\\cmd.exe", sizeof(L"\\cmd.exe"));
    } else if (length >= sizeof(path) / sizeof(*path)) {
        child_error(job, "find command interpreter", "ComSpec exceeds Windows limit");
        return NULL;
    }
    char *shell = paper_os_utf8(path);
    if (!shell) child_error(job, "find command interpreter", strerror(errno));
    return shell;
}

static wchar_t *command_line(PaperChildJob *job) {
    PaperChildOutput line = {0};
    bool ok;
    if (job->shell) {
        char *shell = shell_program(job);
        if (!shell) return NULL;
        const char *command = job->argv[0];
        static const char flags[] = " /d /s /c \"";
        ok = quote_arg(&line, shell) && append(&line, flags, sizeof(flags) - 1) &&
             append(&line, command, strlen(command)) && append(&line, "\"", 1);
        free(shell);
    } else {
        ok = quote_arg(&line, job->argv[0]);
        for (size_t i = 1; ok && i < job->argc; i++) {
            ok = append(&line, " ", 1) && quote_arg(&line, job->argv[i]);
        }
    }
    wchar_t *wide = NULL;
    if (ok && append(&line, "", 1)) wide = wide_command(job, &line);
    else child_error(job, "spawn", "out of memory");
    free(line.data);
    return wide;
}

static bool drain_pipe(PaperChildJob *job, HANDLE *pipe, PaperChildOutput *output) {
    if (!*pipe) return false;
    DWORD available;
    if (!PeekNamedPipe(*pipe, NULL, 0, NULL, &available, NULL)) {
        DWORD error = GetLastError();
        if (error != ERROR_BROKEN_PIPE) windows_error(job, "read child output", error);
        close_handle(pipe);
        return true;
    }
    if (!available) return false;
    char buffer[16384];
    DWORD count = available < sizeof(buffer) ? available : sizeof(buffer);
    if (!ReadFile(*pipe, buffer, count, &count, NULL)) {
        DWORD error = GetLastError();
        if (error != ERROR_BROKEN_PIPE) windows_error(job, "read child output", error);
        close_handle(pipe);
    } else if (!append(output, buffer, count)) {
        child_error(job, "capture output", "out of memory");
    }
    return true;
}

static void run_native(PaperChildJob *job) {
    wchar_t *line = command_line(job);
    if (!line) return;
    SECURITY_ATTRIBUTES security = {sizeof(security), NULL, TRUE};
    HANDLE read_ends[2] = {NULL, NULL};
    HANDLE inherited[3] = {NULL, NULL, NULL};
    STARTUPINFOEXW startup = {0};
    STARTUPINFOW *info = &startup.StartupInfo;
    info->cb = sizeof(startup);
    info->dwFlags = STARTF_USESTDHANDLES;
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(NULL, 1, 0, &size);
    LPPROC_THREAD_ATTRIBUTE_LIST attrs = malloc(size);
    PROCESS_INFORMATION process = {0};

    if (!attrs) child_error(job, "spawn", "out of memory");
    else if (!InitializeProcThreadAttributeList(attrs, 1, 0, &size)) {
        windows_error(job, "prepare handle inheritance", GetLastError());
    } else {
        startup.lpAttributeList = attrs;
        inherited[0] = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &security,
                                   OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
        if (inherited[0] == INVALID_HANDLE_VALUE ||
            !create_pipe(&read_ends[0], &inherited[1], &security) ||
            !create_pipe(&read_ends[1], &inherited[2], &security)) {
            windows_error(job, "open child streams", GetLastError());
        } else if (!UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                              inherited, sizeof(inherited), NULL, NULL)) {
            windows_error(job, "prepare handle inheritance", GetLastError());
        } else {
            info->hStdInput = inherited[0];
            info->hStdOutput = inherited[1];
            info->hStdError = inherited[2];
            if (!CreateProcessW(NULL, line, NULL, NULL, TRUE, EXTENDED_STARTUPINFO_PRESENT,
                                NULL, NULL, info, &process)) windows_error(job, "spawn", GetLastError());
        }
        DeleteProcThreadAttributeList(attrs);
    }
    free(attrs);
    free(line);
    for (size_t i = 0; i < 3; i++) close_handle(&inherited[i]);

    if (process.hProcess) {
        close_handle(&process.hThread);
        while (!job->error[0] && (read_ends[0] || read_ends[1])) {
            bool output = drain_pipe(job, &read_ends[0], &job->out);
            bool error = drain_pipe(job, &read_ends[1], &job->err);
            if (!output && !error) Sleep(1);
        }
        if (job->error[0]) TerminateProcess(process.hProcess, 1);
        DWORD status;
        if (WaitForSingleObject(process.hProcess, INFINITE) != WAIT_OBJECT_0 ||
            !GetExitCodeProcess(process.hProcess, &status)) {
            windows_error(job, "wait for child", GetLastError());
        } else if (!job->error[0]) job->status = (int32_t)status;
        close_handle(&process.hProcess);
    }
    for (size_t i = 0; i < 2; i++) close_handle(&read_ends[i]);
}

#else

#include "paper_process.h"
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static void posix_error(PaperChildJob *job, const char *operation, int code) {
    char buffer[256];
    child_error(job, operation, strerror_r(code, buffer, sizeof(buffer)));
}

static void close_fd(int *fd) {
    if (*fd >= 0) close(*fd);
    *fd = -1;
}

static int child_pipe(int ends[2]) {
    if (pipe2(ends, O_CLOEXEC)) return errno;
    for (size_t i = 0; i < 2; i++) {
        if (ends[i] >= 3) continue;
        int fd = fcntl(ends[i], F_DUPFD_CLOEXEC, 3);
        if (fd < 0) return errno;
        close(ends[i]);
        ends[i] = fd;
    }
    return 0;
}

static int start_child(PaperChildJob *job, pid_t *pid, int out_fd, int err_fd) {
    posix_spawn_file_actions_t actions;
    int error = posix_spawn_file_actions_init(&actions);
    if (error) return error;
    error = posix_spawn_file_actions_addopen(&actions, STDIN_FILENO, "/dev/null", O_RDONLY, 0);
    if (!error) error = posix_spawn_file_actions_adddup2(&actions, out_fd, STDOUT_FILENO);
    if (!error) error = posix_spawn_file_actions_adddup2(&actions, err_fd, STDERR_FILENO);
    if (!error) {
        char *shell_args[] = {"/bin/sh", "-c", job->argv[0], NULL};
        paper_process_environment_lock();
        if (job->shell) error = posix_spawn(pid, shell_args[0], &actions, NULL, shell_args, environ);
        else error = posix_spawnp(pid, job->argv[0], &actions, NULL, job->argv, environ);
        paper_process_environment_unlock();
    }
    posix_spawn_file_actions_destroy(&actions);
    return error;
}

static void collect(PaperChildJob *job, int out_fd, int err_fd) {
    struct pollfd fds[] = {{out_fd, POLLIN, 0}, {err_fd, POLLIN, 0}};
    PaperChildOutput *outputs[] = {&job->out, &job->err};
    while (!job->error[0] && (fds[0].fd >= 0 || fds[1].fd >= 0)) {
        if (poll(fds, 2, -1) < 0) {
            if (errno == EINTR) continue;
            posix_error(job, "poll child output", errno);
            break;
        }
        for (size_t i = 0; i < 2; i++) {
            if (!fds[i].revents) continue;
            char buffer[16384];
            ssize_t count = read(fds[i].fd, buffer, sizeof(buffer));
            if (count < 0) {
                if (errno != EINTR) posix_error(job, "read child output", errno);
            } else if (!count) close_fd(&fds[i].fd);
            else if (!append(outputs[i], buffer, (size_t)count)) child_error(job, "capture output", "out of memory");
        }
    }
    close_fd(&fds[0].fd);
    close_fd(&fds[1].fd);
}

static void run_native(PaperChildJob *job) {
    int out[2] = {-1, -1}, err[2] = {-1, -1};
    int error = child_pipe(out);
    if (!error) error = child_pipe(err);
    pid_t pid;
    if (error) posix_error(job, "open child streams", error);
    else {
        error = start_child(job, &pid, out[1], err[1]);
        if (error) posix_error(job, "spawn", error);
    }
    close_fd(&out[1]);
    close_fd(&err[1]);
    if (job->error[0]) {
        close_fd(&out[0]);
        close_fd(&err[0]);
        return;
    }

    collect(job, out[0], err[0]);
    if (job->error[0]) kill(pid, SIGKILL);
    int status;
    pid_t waited;
    do waited = waitpid(pid, &status, 0);
    while (waited < 0 && errno == EINTR);
    if (waited < 0) posix_error(job, "wait for child", errno);
    else if (!job->error[0]) {
        if (WIFEXITED(status)) job->status = WEXITSTATUS(status);
        else if (WIFSIGNALED(status)) job->signal = WTERMSIG(status);
    }
}
#endif

void paper_child_run(void *opaque) {
    PaperChildJob *job = opaque;
    job->status = -1;
    if (job->error[0]) return;
    if (!job->shell && !job->argv[0][0]) {
        child_error(job, "spawn", "executable name is empty");
        return;
    }
    run_native(job);
}

void paper_child_free(void *opaque) {
    PaperChildJob *job = opaque;
    for (size_t i = 0; i < job->argc; i++) free(job->argv[i]);
    free(job->argv);
    free(job->out.data);
    free(job->err.data);
    free(job);
}
