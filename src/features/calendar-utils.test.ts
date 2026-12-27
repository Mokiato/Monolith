import { describe, it, expect } from 'vitest';
import {
    parseLocalDate, toLocalDateStr, mondayOfWeek,
    completionPercent, heroLabels,
} from './calendar-utils';

describe('calendar-utils', () => {
    it('parseLocalDate / toLocalDateStr roundtrip', () => {
        expect(toLocalDateStr(parseLocalDate('2026-12-27'))).toBe('2026-12-27');
    });

    it('mondayOfWeek for Sunday returns previous Monday', () => {
        // 2026-12-27 is Sunday → Monday is 2026-12-21.
        expect(toLocalDateStr(mondayOfWeek(parseLocalDate('2026-12-27')))).toBe('2026-12-21');
    });

    it('mondayOfWeek on Monday returns the same day', () => {
        expect(toLocalDateStr(mondayOfWeek(parseLocalDate('2026-12-21')))).toBe('2026-12-21');
    });

    it('completionPercent: 0 when there are no tasks for the day', () => {
        expect(completionPercent([], '2026-12-27')).toBe(0);
        expect(completionPercent([{ date: '2026-12-26', done: true }], '2026-12-27')).toBe(0);
    });

    it('completionPercent rounds to integer', () => {
        expect(completionPercent([
            { date: '2026-12-27', done: true },
            { date: '2026-12-27', done: false },
            { date: '2026-12-27', done: false },
        ], '2026-12-27')).toBe(33);
    });

    it('heroLabels for 2026-12-27', () => {
        expect(heroLabels('2026-12-27')).toEqual({
            weekday: 'Воскресенье',
            dateText: '27 Декабря · Выходной',
        });
    });
});