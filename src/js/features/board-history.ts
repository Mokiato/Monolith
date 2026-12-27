// История undo/redo доски: повреждённый снимок не должен ронять обработчик.
import type { BoardItem } from '../types';

export type BoardHistoryResult =
    | { ok: true; items: BoardItem[] }
    | { ok: false; corrupted: boolean };

export function parseBoardSnapshot(snapshot: unknown): BoardItem[] | null {
    if (typeof snapshot !== 'string' || !snapshot) return null;
    try {
        const parsed = JSON.parse(snapshot);
        return Array.isArray(parsed) ? (parsed as BoardItem[]) : null;
    } catch (_) {
        return null;
    }
}

export interface BoardHistory {
    push: (items: BoardItem[]) => void;
    undo: (current: BoardItem[]) => BoardHistoryResult;
    redo: (current: BoardItem[]) => BoardHistoryResult;
    clear: () => void;
    canUndo: () => boolean;
    canRedo: () => boolean;
}

export function createBoardHistory(limit: number = 50): BoardHistory {
    let undoStack: string[] = [];
    let redoStack: string[] = [];

    return {
        push(items: BoardItem[]) {
            undoStack.push(JSON.stringify(items));
            if (undoStack.length > limit) undoStack.shift();
            redoStack = [];
        },
        undo(current: BoardItem[]): BoardHistoryResult {
            let corrupted = false;
            while (undoStack.length) {
                const snapshot = undoStack.pop()!;
                const parsed = parseBoardSnapshot(snapshot);
                if (!parsed) {
                    corrupted = true;
                    continue;
                }
                redoStack.push(JSON.stringify(current));
                return { ok: true, items: parsed };
            }
            return { ok: false, corrupted };
        },
        redo(current: BoardItem[]): BoardHistoryResult {
            let corrupted = false;
            while (redoStack.length) {
                const snapshot = redoStack.pop()!;
                const parsed = parseBoardSnapshot(snapshot);
                if (!parsed) {
                    corrupted = true;
                    continue;
                }
                undoStack.push(JSON.stringify(current));
                return { ok: true, items: parsed };
            }
            return { ok: false, corrupted };
        },
        clear() {
            undoStack = [];
            redoStack = [];
        },
        canUndo: () => undoStack.length > 0,
        canRedo: () => redoStack.length > 0
    };
}
