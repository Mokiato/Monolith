'use strict';

// Планировщик напоминаний о задачах.
// Ключ уведомления включает дату/время/задержку, а изменение/удаление задачи
// сбрасывает связанные ключи. Интервал хранится внутри и очищается через stop().

function localDateStr(date) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function parseTimeMinutes(value) {
    if (typeof value !== 'string') return null;
    const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
    if (!m) return null;
    return Number(m[1]) * 60 + Number(m[2]);
}

function reminderKey(task) {
    const id = task && task.id != null ? String(task.id) : '';
    const date = task && task.date != null ? String(task.date) : '';
    const start = task && task.start != null ? String(task.start) : '';
    const remind = Number(task && task.remind) || 0;
    return `${id}|${date}|${start}|${remind}`;
}

function idPrefix(id) {
    return `${String(id)}|`;
}

function forgetTaskReminder(notified, id) {
    const prefix = idPrefix(id);
    let removed = false;
    for (const key of Array.from(notified)) {
        if (key.startsWith(prefix)) {
            notified.delete(key);
            removed = true;
        }
    }
    return removed;
}

function forgetTasksReminders(notified, ids) {
    let removed = false;
    for (const id of ids || []) {
        if (forgetTaskReminder(notified, id)) removed = true;
    }
    return removed;
}

function findDueReminders(tasks, now, notified) {
    const today = localDateStr(now);
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    const due = [];
    for (const task of Array.isArray(tasks) ? tasks : []) {
        if (!task) continue;
        const remind = Number(task.remind) || 0;
        if (!remind || task.done === 1 || task.done === true || !task.start) continue;
        if (String(task.date || '') !== today) continue;
        const taskMinutes = parseTimeMinutes(String(task.start));
        if (taskMinutes === null) continue;
        const diff = taskMinutes - nowMinutes;
        if (diff < 0 || diff > remind) continue;
        const key = reminderKey(task);
        if (notified.has(key)) continue;
        due.push({ task, key, diff });
    }
    return due;
}

function createReminderScheduler(options) {
    const opts = options || {};
    const intervalMs = Number(opts.intervalMs) > 0 ? Number(opts.intervalMs) : 15000;
    const getTasks = typeof opts.getTasks === 'function' ? opts.getTasks : () => [];
    const notify = typeof opts.notify === 'function' ? opts.notify : () => {};
    const nowFn = typeof opts.now === 'function' ? opts.now : () => new Date();
    const setIntervalFn =
        typeof opts.setIntervalFn === 'function' ? opts.setIntervalFn : (fn, ms) => setInterval(fn, ms);
    const clearIntervalFn =
        typeof opts.clearIntervalFn === 'function' ? opts.clearIntervalFn : (handle) => clearInterval(handle);
    const log = opts.log || console;

    const notified = new Set();
    let timer = null;

    function tick(currentDate) {
        const date = currentDate instanceof Date ? currentDate : nowFn();
        const dateStr = localDateStr(date);
        const tasks = getTasks(dateStr);
        const due = findDueReminders(tasks, date, notified);
        for (const item of due) {
            notified.add(item.key);
            notify(item.task, item.diff, item.key, date);
        }
        return due;
    }

    function start() {
        if (timer !== null) return false;
        timer = setIntervalFn(() => {
            try {
                tick();
            } catch (err) {
                try {
                    if (log && typeof log.error === 'function') log.error('[Reminder Error]', err);
                    else console.error('[Reminder Error]', err);
                } catch (_) {}
            }
        }, intervalMs);
        return true;
    }

    function stop() {
        if (timer === null) return false;
        clearIntervalFn(timer);
        timer = null;
        return true;
    }

    return {
        notified,
        start,
        stop,
        tick,
        clear: () => notified.clear(),
        forget: (id) => forgetTaskReminder(notified, id),
        forgetMany: (ids) => forgetTasksReminders(notified, ids),
        isRunning: () => timer !== null,
        timerHandle: () => timer,
    };
}

module.exports = {
    localDateStr,
    parseTimeMinutes,
    reminderKey,
    forgetTaskReminder,
    forgetTasksReminders,
    findDueReminders,
    createReminderScheduler,
};
