import { store } from '../state';
import { showToast } from '../ui';
import { escapeHtml } from '../escape';

export interface QuickNoteDeps {
    saveNotes: () => Promise<void>;
    track: (event: string, payload?: string) => void;
    isDataReady?: () => boolean;
}

export function initQuickNote(deps: QuickNoteDeps) {
    const { saveNotes, track, isDataReady } = deps;
    const modal = document.getElementById('quickNoteModal');
    const titleInput = document.getElementById('qnTitle') as HTMLInputElement | null;
    const textInput = document.getElementById('qnText') as HTMLTextAreaElement | null;
    const saveBtn = document.getElementById('qnSaveBtn');
    const cancelBtn = document.getElementById('qnCancelBtn');
    const closeBtn = document.querySelector('.close-qn-modal');

    function openQuickNote() {
        if (!modal || !textInput || !titleInput) return;
        if (isDataReady && !isDataReady()) {
            showToast('Данные ещё загружаются, попробуйте позже', true);
            return;
        }
        titleInput.value = '';
        textInput.value = '';
        modal.classList.remove('hidden');
        textInput.focus();
    }
    function close() { if (modal) modal.classList.add('hidden'); }

    async function save() {
        if (!textInput || !titleInput) return;
        const text = textInput.value.trim();
        if (!text) { showToast('Заметка пустая', true); return; }
        const now = new Date();
        const title = titleInput.value.trim() ||
            `Быстрая заметка ${now.toLocaleDateString('ru-RU')} ${now.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`;
        const content = '<p>' + escapeHtml(text).replace(/\n/g, '<br>') + '</p>';
        const notes = store.get().data && store.get().data.notes;
        if (!Array.isArray(notes)) {
            showToast('Данные ещё не готовы, попробуйте позже', true);
            return;
        }
        notes.push({
            id: crypto.randomUUID(),
            title, content,
            categoryId: 'system_uncategorized', icon: '⚡', color: '#f1c40f'
        });
        await saveNotes();
        track('quick_note');
        showToast('Быстрая заметка сохранена ⚡');
        close();
    }

    saveBtn?.addEventListener('click', save);
    cancelBtn?.addEventListener('click', close);
    closeBtn?.addEventListener('click', close);
    textInput?.addEventListener('keydown', (e) => { if (e.ctrlKey && e.key === 'Enter') save(); });

    return { openQuickNote, close };
}