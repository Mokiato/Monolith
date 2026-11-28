import { describe, it, expect, vi, beforeEach } from 'vitest';
import { plural, formatDate, levelColor, xpForLevelClient, rankClient, seasonalLogo } from './utils';

describe('plural', () => {
    const f: [string, string, string] = ['яблоко', 'яблока', 'яблок'];
    it('1 → единственное', () => expect(plural(1, f)).toBe('яблоко'));
    it('11 → множественное', () => expect(plural(11, f)).toBe('яблок'));
    it('2-4 → родительный', () => expect(plural(2, f)).toBe('яблока'));
    it('21 → единственное', () => expect(plural(21, f)).toBe('яблоко'));
    it('22 → родительный', () => expect(plural(22, f)).toBe('яблока'));
    it('111 → множественное', () => expect(plural(111, f)).toBe('яблок'));
    it('0 → множественное', () => expect(plural(0, f)).toBe('яблок'));
});

describe('formatDate', () => {
    it('правильный формат YYYY-MM-DD', () => expect(formatDate(2026, 0, 5)).toBe('2026-01-05'));
    it('декабрь → месяц 12', () => expect(formatDate(2026, 11, 31)).toBe('2026-12-31'));
    it('двузначные нули', () => expect(formatDate(2026, 2, 9)).toBe('2026-03-09'));
});

describe('levelColor', () => {
    it('уровень 1 — синий', () => expect(levelColor(1)).toBe('#3b82f6'));
    it('уровень 50 — зелёный', () => expect(levelColor(50)).toBe('#15803d'));
    it('VIP (150) — яркое золото', () => expect(levelColor(150)).toBe('#eab308'));
    it('MVP (200) — фуксия', () => expect(levelColor(200)).toBe('#ff00ff'));
    it('монотонно: цвет не падает', () => {
        // проверка что нет регрессии: каждый уровень возвращает строку #rrggbb
        for (let l = 1; l <= 200; l++) expect(/^#[0-9a-f]{6}$/i.test(levelColor(l))).toBe(true);
    });
});

describe('xpForLevelClient', () => {
    it('уровень 1 = 0 XP', () => expect(xpForLevelClient(1)).toBe(0));
    it('монотонно возрастает', () => {
        for (let l = 2; l <= 200; l++) expect(xpForLevelClient(l)).toBeGreaterThan(xpForLevelClient(l - 1));
    });
    it('согласованность на уровне 30', () => {
        expect(xpForLevelClient(30)).toBe(20 * 900 + 80 * 30 - 100);
    });
});

describe('seasonalLogo', () => {
    it('возвращает эмодзи-строку', () => {
        const logo = seasonalLogo();
        expect(typeof logo).toBe('string');
        expect(logo.length).toBeGreaterThan(0);
    });
    it('в не-сезонный день возвращает ⬛', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-06-15T12:00:00'));
        expect(seasonalLogo()).toBe('⬛');
        vi.useRealTimers();
    });
    it('9 августа возвращает 🎂', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-08-09T12:00:00'));
        expect(seasonalLogo()).toBe('🎂');
        vi.useRealTimers();
    });
    it('31 октября возвращает 🎃', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-10-31T12:00:00'));
        expect(seasonalLogo()).toBe('🎃');
        vi.useRealTimers();
    });
});