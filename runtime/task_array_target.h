#ifndef PAPER_TASK_ARRAY_TARGET_H
#define PAPER_TASK_ARRAY_TARGET_H

typedef struct {
    Task **items;
    uint64_t length, capacity;
} PaperTaskArray;

static inline PaperTaskArray *P_task_array_new(P_site site) {
    return P_allocate(sizeof(PaperTaskArray), site);
}

static inline void P_task_array_push(PaperTaskArray *array, Task *task, P_site site) {
    if (array->length == array->capacity) {
        array->items = P_grow(array->items, &array->capacity, sizeof(*array->items), site);
    }
    array->items[array->length++] = task;
}

static inline void P_task_array_insert(PaperTaskArray *array, uint64_t index, Task *task, P_site site) {
    uint64_t last = array->length;
    P_task_array_push(array, task, site);
    memmove(array->items + index + 1, array->items + index, (last - index) * sizeof(*array->items));
    array->items[index] = task;
}

static inline Task *P_task_array_take(PaperTaskArray *array, uint64_t index) {
    Task *result = array->items[index];
    array->length--;
    memmove(array->items + index, array->items + index + 1, (array->length - index) * sizeof(*array->items));
    array->items[array->length] = NULL;
    return result;
}

static inline void P_task_array_drop(PaperTaskArray *array) {
    if (!array) return;
    for (uint64_t i = array->length; i > 0; i--) paper_task_drop(array->items[i - 1]);
    free(array->items);
    free(array);
}

static inline void P_task_array_extend(PaperTaskArray *result, PaperTaskArray *input, P_site site) {
    for (uint64_t i = 0; i < input->length; i++) P_task_array_push(result, input->items[i], site);
    input->length = 0;
    P_task_array_drop(input);
}

static inline PaperTaskArray *P_take_task_array(PaperTaskArray **slot) {
    PaperTaskArray *array = *slot;
    *slot = NULL;
    return array;
}

static inline void P_cleanup_task_array(PaperTaskArray **slot) {
    P_task_array_drop(P_take_task_array(slot));
}

typedef struct {
    PaperTaskArray *tasks;
    PaperSequence *result;
    unsigned char *cells;
    void *error;
    uint64_t remaining, stride;
    Drop drop_result;
} P_TaskAll;

static inline int P_task_all_step(void *frame, int cancel) {
    P_TaskAll *all = frame;
    if (!cancel) {
        for (uint64_t i = 0; all->remaining && i < all->tasks->length; i++) {
            Task **child = &all->tasks->items[i];
            if (!*child) continue;
            void *result = all->stride ? all->cells + i * all->stride : NULL;
            int status = paper_task_take_checked(child, result, &all->error);
            if (status == 0) continue;
            all->remaining--;
            if (status == 2) break;
        }
        if (all->remaining && !all->error) return 0;
    }
    P_cleanup_task_array(&all->tasks);
    if ((cancel || all->error) && all->drop_result) {
        all->drop_result(&all->result);
        all->result = NULL;
    }
    return 1;
}

static inline Task *P_task_all(PaperTaskArray *tasks, size_t stride, Drop drop_result,
                               Drop drop_error, const char *site) {
    Task *task = paper_task_start(sizeof(P_TaskAll), offsetof(P_TaskAll, result),
                                 stride ? sizeof(PaperSequence *) : 0,
                                 P_task_all_step, drop_result, site);
    P_TaskAll *all = paper_task_frame(task);
    all->tasks = tasks;
    all->remaining = tasks->length;
    all->stride = stride;
    all->drop_result = drop_result;
    if (stride) {
        all->result = paper_sequence_new(NULL, tasks->length, stride, site);
        all->result->length = tasks->length;
        if (tasks->length) {
            all->cells = paper_buffer_direct(all->result->buffer, NULL, 0,
                                              tasks->length * all->stride, site);
        }
    }
    if (drop_error) paper_task_set_error_slot(task, &all->error, drop_error);
    return task;
}

#endif
