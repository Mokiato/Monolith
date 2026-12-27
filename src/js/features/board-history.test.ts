import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    createBoardHistory,
    parseBoardSnapshot,
} from './board-history';
import type { BoardItem } from '../types';

function item(id: string): BoardItem {
    return {
        id,
        type: 'sticky',
        x: 0,
        y: 0,
        w: 100,
        h: 100,
        color: '#fbbf24',
        text: id,
    };
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe('board-history: безопасные undo/redo', () => {
    it('возвращает предыдущее состояние и повторяет его', () => {
        const history = createBoardHistory(50);
        const first = [item('a')];
        const second = [item('a'), item('b')];

        history.push(first);
        const undone = history.undo(second);
        expect(undone).toEqual({ ok: true, items: first });

        const redone = history.redo(first);
        expect(redone).toEqual({ ok: true, items: second });
    });

    it('пропускает повреждённый снимок и сообщает corrupted', () => {
        const stringifySpy = vi.spyOn(JSON, 'stringify');
        stringifySpy.mockReturnValueOnce('{broken');
        const history = createBoardHistory(50);

        history.push([item('corrupted')]);
        stringifySpy.mockRestore();
        history.push([item('valid')]);

        const firstUndo = history.undo([]);
        expect(firstUndo).toEqual({ ok: true, items: [item('valid')] });

        const secondUndo = history.undo([]);
        expect(secondUndo).toEqual({ ok: false, corrupted: true });
    });

    it('parseBoardSnapshot отклоняет не-массив и некорректный JSON', () => {
        expect(parseBoardSnapshot('{broken')).toBeNull();
        expect(parseBoardSnapshot('{"a":1}')).toBeNull();
        expect(parseBoardSnapshot('')).toBeNull();
        expect(parseBoardSnapshot('[]')).toEqual([]);
    });
});
