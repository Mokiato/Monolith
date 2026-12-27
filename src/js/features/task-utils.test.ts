// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
    DEFAULT_TASK_COLOR,
    TASK_COLOR_PALETTE,
    isRealTaskDate,
    isSafeTaskColor,
    isTaskOverdue,
    isValidTaskTime,
    newTaskId,
    normalizeTaskColor,
    normalizeTaskId,
    normalizeTaskRemind,
    parseTaskTime,
    safeTaskColor,
    sameTaskId,
    validateTaskInput,
} from './task-utils';

describe('task-utils: строковые ID задач', () => {
    it('нормализует ID к строке и сравнивает без учёта исходного типа', () => {
        expect(normalizeTaskId(123)).toBe('123');
        expect(normalizeTaskId(null)).toBe('');
        expect(sameTaskId(123, '123')).toBe(true);
        expect(sameTaskId('abc', 'abc')).toBe(true);
        expect(sameTaskId('abc', 'abd')).toBe(false);
        expect(sameTaskId(null, 'null')).toBe(false);
    });

    it('генерирует непустой уникальный строковый ID', () => {
        const a = newTaskId();
        const b = newTaskId();
        expect(typeof a).toBe('string');
        expect(a.length).toBeGreaterThan(0);
        expect(a).not.toBe(b);
    });
});

describe('task-utils: цвета задач', () => {
    it('принимает только палитру/безопасный hex и подменяет остальное', () => {
        for (const color of TASK_COLOR_PALETTE) {
            expect(normalizeTaskColor(color)).toBe(color);
            expect(isSafeTaskColor(color)).toBe(true);
        }
        expect(safeTaskColor('#abc')).toBe('#abc');
        expect(safeTaskColor('#A1B2C3')).toBe('#A1B2C3');
        expect(safeTaskColor('red')).toBe(DEFAULT_TASK_COLOR);
        expect(safeTaskColor('red;background:url(javascript:alert(1))')).toBe(DEFAULT_TASK_COLOR);
        expect(safeTaskColor('"><img src=x onerror=alert(1)>')).toBe(DEFAULT_TASK_COLOR);
        expect(normalizeTaskColor(null)).toBe(DEFAULT_TASK_COLOR);
    });
});

describe('task-utils: время, дата и напоминания', () => {
    it('разбирает время только в формате HH:MM', () => {
        expect(isValidTaskTime('09:05')).toBe(true);
        expect(parseTaskTime('09:05')).toBe(545);
        expect(isValidTaskTime('24:00')).toBe(false);
        expect(isValidTaskTime('9:05')).toBe(false);
        expect(parseTaskTime('25:99')).toBeNull();
        expect(parseTaskTime('')).toBeNull();
        expect(parseTaskTime(null)).toBeNull();
    });

    it('проверяет реальную календарную дату', () => {
        expect(isRealTaskDate('2026-12-27')).toBe(true);
        expect(isRealTaskDate('2024-02-29')).toBe(true);
        expect(isRealTaskDate('2026-02-29')).toBe(false);
        expect(isRealTaskDate('2026-02-31')).toBe(false);
        expect(isRealTaskDate('2026-13-01')).toBe(false);
        expect(isRealTaskDate('27.12.2026')).toBe(false);
    });

    it('ограничивает remind диапазоном 0..720', () => {
        expect(normalizeTaskRemind(15)).toBe(15);
        expect(normalizeTaskRemind(-5)).toBe(0);
        expect(normalizeTaskRemind(9999)).toBe(720);
        expect(normalizeTaskRemind('abc')).toBe(0);
    });

    it('определяет просроченную задачу только на сегодня и с валидным временем', () => {
        const now = new Date(2026, 11, 27, 10, 0, 0);
        expect(isTaskOverdue({ date: '2026-12-27', start: '09:00', done: false }, now)).toBe(true);
        expect(isTaskOverdue({ date: '2026-12-27', start: '10:00', done: false }, now)).toBe(false);
        expect(isTaskOverdue({ date: '2026-12-27', start: '09:00', done: true }, now)).toBe(false);
        expect(isTaskOverdue({ date: '2026-12-26', start: '09:00', done: false }, now)).toBe(false);
        expect(isTaskOverdue({ date: '2026-12-27', start: '25:99', done: false }, now)).toBe(false);
    });

    it('валидирует форму задачи и нормализует цвет/напоминание', () => {
        const good = validateTaskInput({
            title: '  Задача  ',
            date: '2026-12-27',
            start: '10:00',
            end: '11:00',
            desc: '<b>desc</b>',
            color: 'url(javascript:alert(1))',
            remind: 10,
            hasTime: true,
        });
        expect(good).toEqual({
            ok: true,
            value: {
                title: 'Задача',
                date: '2026-12-27',
                start: '10:00',
                end: '11:00',
                desc: '<b>desc</b>',
                color: DEFAULT_TASK_COLOR,
                remind: 10,
            },
        });

        expect(
            validateTaskInput({
                title: '',
                date: '2026-12-27',
                start: '10:00',
                end: '',
                desc: '',
                color: '#e74c3c',
                remind: 0,
                hasTime: true,
            })
        ).toEqual({ ok: false, error: 'title_required' });

        expect(
            validateTaskInput({
                title: 'X',
                date: '2026-02-31',
                start: '10:00',
                end: '',
                desc: '',
                color: '#e74c3c',
                remind: 0,
                hasTime: true,
            })
        ).toEqual({ ok: false, error: 'invalid_date' });

        expect(
            validateTaskInput({
                title: 'X',
                date: '2026-12-27',
                start: '10:00',
                end: '09:00',
                desc: '',
                color: '#e74c3c',
                remind: 0,
                hasTime: true,
            })
        ).toEqual({ ok: false, error: 'end_before_start' });

        const withoutTime = validateTaskInput({
            title: 'Весь день',
            date: '2026-12-27',
            start: 'bad',
            end: 'bad',
            desc: '',
            color: '#2ecc71',
            remind: 0,
            hasTime: false,
        });
        expect(withoutTime).toMatchObject({
            ok: true,
            value: { title: 'Весь день', start: '', end: '', color: '#2ecc71' },
        });
    });
});
