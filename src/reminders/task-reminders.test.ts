import { describe, expect, it, vi } from 'vitest';
import {
    createReminderScheduler,
    findDueReminders,
    forgetTaskReminder,
    forgetTasksReminders,
    reminderKey,
} from './task-reminders';

function task(overrides: Record<string, unknown> = {}) {
    return {
        id: 't1',
        title: 'Задача',
        date: '2026-12-27',
        start: '10:00',
        remind: 10,
        done: 0,
        ...overrides,
    };
}

describe('task-reminders: ключи и фильтрация', () => {
    it('включает id, дату, время и remind в ключ уведомления', () => {
        expect(reminderKey(task())).toBe('t1|2026-12-27|10:00|10');
        expect(reminderKey(task({ start: '10:15' }))).not.toBe(reminderKey(task()));
        expect(reminderKey(task({ date: '2026-12-28' }))).not.toBe(reminderKey(task()));
        expect(reminderKey(task({ remind: 5 }))).not.toBe(reminderKey(task()));
    });

    it('сбрасывает ключи только указанной задачи', () => {
        const notified = new Set(['t1|a|10:00|10', 't10|a|10:00|10', 't2|a|10:00|10']);
        expect(forgetTaskReminder(notified, 't1')).toBe(true);
        expect(Array.from(notified)).toEqual(['t10|a|10:00|10', 't2|a|10:00|10']);
        expect(forgetTasksReminders(notified, ['t2', 'missing'])).toBe(true);
        expect(Array.from(notified)).toEqual(['t10|a|10:00|10']);
    });

    it('находит только подходящие задачи и не повторяет отправленные', () => {
        const now = new Date(2026, 11, 27, 9, 55, 0);
        const notified = new Set<string>();

        const due = findDueReminders(
            [
                task(),
                task({ id: 'done', done: 1 }),
                task({ id: 'late', start: '10:30' }),
                task({ id: 'past', start: '09:00' }),
                task({ id: 'invalid', start: '25:99' }),
                task({ id: 'tomorrow', date: '2026-12-28' }),
            ],
            now,
            notified
        );

        expect(due.map((d) => d.task.id)).toEqual(['t1']);
        expect(due[0].diff).toBe(5);

        notified.add(due[0].key);
        expect(findDueReminders([task()], now, notified)).toEqual([]);
    });
});

describe('task-reminders: планировщик', () => {
    it('срабатывает один раз, повторяет после изменения задачи/даты и очищает интервал', () => {
        let now = new Date(2026, 11, 27, 9, 55, 0);
        let tasks = [task()];
        let intervalFn: (() => void) | null = null;
        const handle = { id: 'interval-1' } as unknown as ReturnType<typeof setInterval>;
        let cleared: unknown = null;
        const notify = vi.fn();

        const scheduler = createReminderScheduler({
            intervalMs: 15000,
            getTasks: (date: string) => tasks.filter((t) => t.date === date),
            notify,
            now: () => now,
            setIntervalFn: (fn: () => void) => {
                intervalFn = fn;
                return handle;
            },
            clearIntervalFn: (h: unknown) => {
                cleared = h;
            },
            log: { error: vi.fn() },
        });

        expect(scheduler.start()).toBe(true);
        expect(scheduler.start()).toBe(false);
        expect(scheduler.isRunning()).toBe(true);
        expect(scheduler.timerHandle()).toBe(handle);
        expect(intervalFn).toBeTypeOf('function');

        intervalFn!();
        expect(notify).toHaveBeenCalledTimes(1);
        expect(notify.mock.calls[0][0].id).toBe('t1');
        expect(notify.mock.calls[0][1]).toBe(5);

        // Повторный тик в то же окно не дублирует уведомление.
        intervalFn!();
        expect(notify).toHaveBeenCalledTimes(1);

        // Перенос времени в тот же день: ключ сбрасывается при изменении задачи.
        now = new Date(2026, 11, 27, 10, 10, 0);
        tasks = [task({ start: '10:20' })];
        expect(scheduler.forget('t1')).toBe(true);
        intervalFn!();
        expect(notify).toHaveBeenCalledTimes(2);
        expect(notify.mock.calls[1][0].start).toBe('10:20');

        // Следующий день снова срабатывает без ручного сброса.
        now = new Date(2026, 11, 28, 9, 55, 0);
        tasks = [task({ date: '2026-12-28' })];
        intervalFn!();
        expect(notify).toHaveBeenCalledTimes(3);

        // Удалённая задача больше не напоминает.
        tasks = [];
        scheduler.forget('t1');
        intervalFn!();
        expect(notify).toHaveBeenCalledTimes(3);

        expect(scheduler.stop()).toBe(true);
        expect(cleared).toBe(handle);
        expect(scheduler.stop()).toBe(false);
        expect(scheduler.isRunning()).toBe(false);
    });

    it('clear очищает все отправленные ключи', () => {
        const scheduler = createReminderScheduler({
            getTasks: () => [],
            notify: vi.fn(),
            setIntervalFn: () => 1 as any,
            clearIntervalFn: vi.fn(),
        });
        scheduler.notified.add('t1|2026-12-27|10:00|10');
        scheduler.clear();
        expect(scheduler.notified.size).toBe(0);
    });
});
