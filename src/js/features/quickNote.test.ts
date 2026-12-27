import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../ui', () => ({
    showToast: vi.fn(),
}));

import { showToast } from '../ui';
import { store } from '../state';
import { initQuickNote } from './quickNote';

function setupDom() {
    document.body.innerHTML = `
        <div id="quickNoteModal" class="modal hidden">
            <input id="qnTitle">
            <textarea id="qnText"></textarea>
            <button id="qnSaveBtn"></button>
            <button id="qnCancelBtn"></button>
            <button class="close-qn-modal"></button>
        </div>
    `;
}

describe('quickNote: готовность данных вместо currentUser', () => {
    let ready = false;
    let saved = 0;

    beforeEach(() => {
        setupDom();
        vi.clearAllMocks();
        ready = false;
        saved = 0;
        store.set({
            data: { categories: [], notes: [] },
            tasks: [],
            boards: [],
            currentUser: null,
        });
    });

    it('блокирует открытие до готовности данных, не требуя авторизации', () => {
        const bridge = initQuickNote({
            saveNotes: async () => {},
            track: vi.fn(),
            isDataReady: () => ready,
        });

        bridge.openQuickNote();
        expect(document.getElementById('quickNoteModal')!.classList.contains('hidden')).toBe(true);
        expect(showToast).toHaveBeenCalledWith('Данные ещё загружаются, попробуйте позже', true);

        ready = true;
        bridge.openQuickNote();
        expect(document.getElementById('quickNoteModal')!.classList.contains('hidden')).toBe(false);
    });

    it('сохраняет быструю заметку без currentUser и вызывает saveNotes', async () => {
        ready = true;
        const saveNotes = vi.fn(async () => {
            saved += 1;
        });
        const bridge = initQuickNote({
            saveNotes,
            track: vi.fn(),
            isDataReady: () => ready,
        });

        bridge.openQuickNote();
        (document.getElementById('qnTitle') as HTMLInputElement).value = 'Заголовок';
        (document.getElementById('qnText') as HTMLTextAreaElement).value = 'Текст <b>заметки</b>';
        document.getElementById('qnSaveBtn')!.click();
        await Promise.resolve();
        await Promise.resolve();

        expect(saveNotes).toHaveBeenCalledTimes(1);
        expect(saved).toBe(1);
        const notes = store.get().data.notes;
        expect(notes).toHaveLength(1);
        expect(notes[0].title).toBe('Заголовок');
        expect(notes[0].content).toContain('&lt;b&gt;');
        expect(document.getElementById('quickNoteModal')!.classList.contains('hidden')).toBe(true);
    });

    it('не падает и не сохраняет, если массив заметок ещё не готов', async () => {
        ready = true;
        const saveNotes = vi.fn(async () => {});
        store.set({ data: { categories: [], notes: undefined as any } });
        const bridge = initQuickNote({
            saveNotes,
            track: vi.fn(),
            isDataReady: () => ready,
        });

        bridge.openQuickNote();
        (document.getElementById('qnText') as HTMLTextAreaElement).value = 'Текст';
        document.getElementById('qnSaveBtn')!.click();
        await Promise.resolve();
        await Promise.resolve();

        expect(saveNotes).not.toHaveBeenCalled();
        expect(showToast).toHaveBeenCalledWith('Данные ещё не готовы, попробуйте позже', true);
    });
});
