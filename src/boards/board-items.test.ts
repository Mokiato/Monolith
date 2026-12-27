// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { parseBoardItemRow, parseBoardItems, parseJsonField } from './board-items';

function row(overrides: Record<string, unknown> = {}) {
    return {
        id: 'item-1',
        board_id: 'board-1',
        type: 'draw',
        x: 1,
        y: 2,
        w: 3,
        h: 4,
        color: '#60a5fa',
        text: '',
        src: null,
        font_size: 16,
        points: '[1,2,3,4]',
        frame_id: null,
        rot: null,
        sw: null,
        from_id: null,
        to_id: null,
        align: null,
        note_id: null,
        meta: '{"desc":"ok"}',
        ...overrides,
    };
}

describe('board-items: безопасный разбор JSON', () => {
    it('пустые поля не считаются повреждением', () => {
        expect(parseJsonField(null)).toEqual({ present: false, ok: true, value: undefined });
        expect(parseJsonField(undefined)).toEqual({ present: false, ok: true, value: undefined });
        expect(parseJsonField('')).toEqual({ present: false, ok: true, value: undefined });
    });

    it('корректные points и meta декодируются', () => {
        const parsed = parseBoardItemRow(row());
        expect(parsed.points).toEqual([1, 2, 3, 4]);
        expect(parsed.meta).toEqual({ desc: 'ok' });
        expect(parsed.frameId).toBeUndefined();
    });

    it('повреждённый JSON одной строки не ломает загрузку и логируется', () => {
        const warn = vi.fn();
        const rows = [
            row({ id: 'bad', points: '{broken', meta: 'not-json' }),
            row({ id: 'good', type: 'sticky', points: null, meta: null }),
        ];

        const parsed = parseBoardItems(rows, warn);

        expect(parsed).toHaveLength(2);
        expect(parsed[0].points).toBeUndefined();
        expect(parsed[0].meta).toBeUndefined();
        expect(parsed[1].points).toBeUndefined();
        expect(parsed[1].meta).toBeUndefined();
        expect(warn).toHaveBeenCalledTimes(2);
        expect(warn.mock.calls[0][0]).toContain('points');
        expect(warn.mock.calls[0][0]).toContain('bad');
        expect(warn.mock.calls[1][0]).toContain('meta');
        expect(warn.mock.calls[1][0]).toContain('board-1');
    });

    it('отклоняет JSON неверного типа (points не числа, meta не объект)', () => {
        const warn = vi.fn();
        const parsed = parseBoardItemRow(
            row({ points: '[1,"2",3]', meta: '["array"]' }),
            warn
        );
        expect(parsed.points).toBeUndefined();
        expect(parsed.meta).toBeUndefined();
        expect(warn).toHaveBeenCalledTimes(2);
    });
});
