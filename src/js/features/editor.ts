import { plural, sizedSpan, makeBlockToolbar } from '../utils';
import { sanitizeNoteHtml } from '../sanitize';
import { showToast, confirmDialog, promptDialog } from '../ui';
import { FORMAT_KEYS } from '../constants';
import { store } from '../state';
import { escapeHtml, escapeAttr } from '../escape';
import type { Note } from '../types';

export interface EditorDeps {
    saveNotes: () => Promise<void>;
    moveToTrash: (noteId: number | string) => void;
    checkEmptyFolder: (catId: string | null | undefined) => void;
    openEditModal: (type: string, id: number | string) => void;
    reopenCurrentFolder: () => void;
    track: (event: string, payload?: string) => void;
    api: any;
    isElectron: boolean;
}

export interface EditorApi {
    openNoteEditor: (noteId: number | string) => Promise<void>;
    closeEditor: () => Promise<void>;
    saveCurrentNoteIfOpen: () => void;
    getEditingId: () => number | string | null;
    saveEditorSelection: () => void;
    restoreEditorSelection: () => void;
    triggerAutoSave: () => void;
    exitZen: () => void;
}

export function initEditor(deps: EditorDeps): EditorApi {
    const { saveNotes, moveToTrash, checkEmptyFolder, openEditModal, reopenCurrentFolder, track, api, isElectron } = deps;

    // DOM
    const editorTitle = document.getElementById('noteEditorTitle') as HTMLInputElement;
    const editorContent = document.getElementById('noteEditorContent')!;
    const saveNoteBtn = document.getElementById('saveNoteBtn')!;
    const closeEditorBtn = document.getElementById('closeEditorBtn')!;
    const editNoteBtn = document.getElementById('editNoteBtn')!;
    const deleteNoteBtn = document.getElementById('deleteNoteBtn')!;
    const editorStatus = document.getElementById('editorStatus')!;
    const editorBackBtn = document.getElementById('editorBackBtn');
    const editorCount = document.getElementById('editorCount');
    const fontSizeSelect = document.getElementById('fontSizeSelect') as HTMLSelectElement | null;
    const zenModeBtn = document.getElementById('zenModeBtn');
    const zenExitBtn = document.getElementById('zenExitBtn');

    // приватное состояние
    let currentEditingId: number | string | null = null;
    let saveTimeout: ReturnType<typeof setTimeout> | null = null;
    let editorSelection: Range | null = null;
    let currentTypeSize: number | null = null;
    let suppressWrap = false;

    function getNotes(): Note[] { return store.get().data.notes; }

    // --- ОТКРЫТИЕ / ЗАКРЫТИЕ / СОХРАНЕНИЕ ---
    async function openNoteEditor(noteId: number | string) {
        // Сохраняем текущую заметку ДО смены currentEditingId.
        // Иначе отложенный saveTimeout сработает уже для новой заметки и
        // запишет в неё содержимое редактора — правки предыдущей потеряются.
        if (currentEditingId !== null && currentEditingId !== noteId) {
            if (saveTimeout) { clearTimeout(saveTimeout); saveTimeout = null; }
            await saveCurrentNote();
        }
        const note = getNotes().find(n => n.id === noteId);
        if (!note) return;
        currentEditingId = noteId;
        document.getElementById('notesFolderView')!.classList.add('hidden');
        document.getElementById('noteEditorView')!.classList.remove('hidden');
        document.getElementById('work-notes')!.classList.add('editing');
        editorTitle.value = note.title;
        syncTitleWidth();
        const descEl = document.getElementById('noteEditorDesc') as HTMLInputElement | null;
        if (descEl) descEl.value = (note as any).desc || '';
        const titleIconEl = document.getElementById('editorTitleIcon');
        if (titleIconEl) titleIconEl.textContent = note.icon || '📄';
        editorContent.innerHTML = sanitizeNoteHtml(note.content || '');
        wrapWikiLinks();
        wrapTags();
        editorContent.querySelectorAll('.checklist-item').forEach(it => {
            const cb = it.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
            if (cb && cb.checked) it.classList.add('done');
        });
        editorContent.querySelectorAll('.fold-heading').forEach(h => {
            const btn = h.querySelector('.fold-toggle');
            const collapsed = h.classList.contains('collapsed');
            if (btn) btn.textContent = collapsed ? '▶' : '▼';
            if (collapsed) {
                // Скрываем все узлы до следующего .fold-heading или конца редактора
                let el = h.nextElementSibling as HTMLElement | null;
                while (el && !el.classList.contains('fold-heading')) {
                    el.style.display = 'none';
                    el = el.nextElementSibling as HTMLElement | null;
                }
            }
        });
        renderCover(note);
        updateWordCount();
        editorStatus.textContent = "Готово";
    }

    async function closeEditor() {
        // Сохраняем pending-правки перед закрытием.
        if (currentEditingId !== null) {
            if (saveTimeout) { clearTimeout(saveTimeout); saveTimeout = null; }
            try { await saveCurrentNote(); } catch (_) {}
        }
        document.getElementById('noteEditorView')!.classList.add('hidden');
        document.getElementById('notesFolderView')!.classList.remove('hidden');
        document.getElementById('work-notes')!.classList.remove('editing');
        document.body.classList.remove('zen-mode');
        currentEditingId = null;
    }

    async function saveCurrentNote() {
        if (currentEditingId === null) return;
        const editingId = currentEditingId; // фиксируем на момент сохранения
        const title = editorTitle.value.trim() || "Без названия";
        const content = editorContent.innerHTML;
        const descEl = document.getElementById('noteEditorDesc') as HTMLInputElement | null;
        const index = getNotes().findIndex(n => n.id === editingId);
        if (index === -1) return;
        getNotes()[index].title = title;
        getNotes()[index].content = content;
        (getNotes()[index] as any).desc = descEl ? descEl.value.trim() : '';
        (getNotes()[index] as any).updatedAt = new Date().toISOString();
        try {
            await saveNotes();
            editorStatus.textContent = "Сохранено ✅";
            editorStatus.style.color = "#2ecc71";
            setTimeout(() => { editorStatus.textContent = "Готово"; editorStatus.style.color = "var(--text-muted)"; }, 2000);
        } catch (err) {
            console.error('[saveCurrentNote]', err);
            editorStatus.textContent = "Ошибка сохранения ❌";
            editorStatus.style.color = "#e74c3c";
            if (typeof showToast === 'function') showToast('Не удалось сохранить заметку', true);
        }
    }

    function triggerAutoSave() {
        if (saveTimeout) clearTimeout(saveTimeout);
        editorStatus.textContent = "Сохранение...";
        editorStatus.style.color = "#f1c40f";
        saveTimeout = setTimeout(() => {
            saveTimeout = null;
            saveCurrentNote().catch(err => console.error('[autosave]', err));
        }, 1000);
    }

    function saveCurrentNoteIfOpen() {
        if (currentEditingId !== null) saveCurrentNote().catch(err => console.error('[saveIfOpen]', err));
    }
    function getEditingId() { return currentEditingId; }

    // --- Ширина заголовка по тексту: иконка и карандашик прилипают к названию ---
    const titleSizer = document.createElement('span');
    titleSizer.style.cssText = 'position:absolute; visibility:hidden; white-space:pre; font-size:32px; font-weight:700;';
    document.body.appendChild(titleSizer);
    function syncTitleWidth() {
        const txt = editorTitle.value || editorTitle.placeholder || '';
        titleSizer.textContent = txt;
        editorTitle.style.width = (titleSizer.offsetWidth + 16) + 'px';
    }

    editorTitle.addEventListener('input', () => { syncTitleWidth(); triggerAutoSave(); });
    const noteDescInput = document.getElementById('noteEditorDesc') as HTMLInputElement | null;
    if (noteDescInput) noteDescInput.addEventListener('input', triggerAutoSave);
    let wcTimer: ReturnType<typeof setTimeout> | null = null;
    editorContent.addEventListener('input', () => {
        triggerAutoSave();
        if (wcTimer) clearTimeout(wcTimer);
        wcTimer = setTimeout(() => { wcTimer = null; updateWordCount(); }, 120);
    });
        // --- МАРКДАУН-ШОРТКАТЫ ---
    let lastInputTime = 0;
    editorContent.addEventListener('keyup', (e) => {
        if (suppressWrap) return;
        if ((e as KeyboardEvent).isComposing) return;
        const now = Date.now();
        if (now - lastInputTime < 100) return; // защита от множественных срабатываний
        lastInputTime = now;
        
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return;
        const range = sel.getRangeAt(0);
        const container = range.startContainer.nodeType === 3 ? range.startContainer.parentElement : range.startContainer as HTMLElement;
        if (!container || !editorContent.contains(container)) return;
        
        // Получаем текст до курсора в текущем текстовом узле
        const textNode = range.startContainer.nodeType === 3 ? range.startContainer : null;
        if (!textNode) return;
        const textBefore = textNode.textContent?.substring(0, range.startOffset) || '';
        
        // **жирный текст**
        const boldMatch = textBefore.match(/\*\*([^*]+)\*\*$/);
        if (boldMatch) {
            const fullText = textNode.textContent || '';
            const beforeMatch = fullText.substring(0, range.startOffset - boldMatch[0].length);
            const afterMatch = fullText.substring(range.startOffset);
            textNode.textContent = beforeMatch + '\u200b' + afterMatch;
            
            const span = document.createElement('b');
            span.textContent = boldMatch[1];
            const newRange = document.createRange();
            newRange.setStart(textNode, beforeMatch.length);
            newRange.setEnd(textNode, beforeMatch.length + 1);
            newRange.deleteContents();
            newRange.insertNode(span);
            
            const r = document.createRange();
            r.setStartAfter(span);
            r.collapse(true);
            sel.removeAllRanges();
            sel.addRange(r);
            triggerAutoSave();
            return;
        }
        
        // `код`
        const codeMatch = textBefore.match(/`([^`]+)`$/);
        if (codeMatch) {
            const fullText = textNode.textContent || '';
            const beforeMatch = fullText.substring(0, range.startOffset - codeMatch[0].length);
            const afterMatch = fullText.substring(range.startOffset);
            textNode.textContent = beforeMatch + '\u200b' + afterMatch;
            
            const span = document.createElement('code');
            span.textContent = codeMatch[1];
            span.style.cssText = 'background:var(--bg-hover); padding:2px 4px; border-radius:3px; font-family:monospace;';
            const newRange = document.createRange();
            newRange.setStart(textNode, beforeMatch.length);
            newRange.setEnd(textNode, beforeMatch.length + 1);
            newRange.deleteContents();
            newRange.insertNode(span);
            
            const r = document.createRange();
            r.setStartAfter(span);
            r.collapse(true);
            sel.removeAllRanges();
            sel.addRange(r);
            triggerAutoSave();
            track('format_used', 'inline_code');
            return;
        }
        
        // - маркированный список (в начале строки)
        const listMatch = textBefore.match(/^-\s+$/);
        if (listMatch && container.textContent?.trim() === '-') {
            e.preventDefault();
            const p = container.closest('p') || container;
            const ul = document.createElement('ul');
            const li = document.createElement('li');
            li.textContent = '';
            ul.appendChild(li);
            p.parentNode?.insertBefore(ul, p);
            p.remove();
            
            const r = document.createRange();
            r.setStart(li, 0);
            r.collapse(true);
            sel.removeAllRanges();
            sel.addRange(r);
            triggerAutoSave();
            track('format_used', 'ul');
            return;
        }
        
        // > цитата (в начале строки)
        const quoteMatch = textBefore.match(/^>\s+$/);
        if (quoteMatch && container.textContent?.trim() === '>') {
            e.preventDefault();
            const p = container.closest('p') || container;
            const bq = document.createElement('blockquote');
            bq.textContent = '';
            bq.style.cssText = 'border-left:3px solid var(--border-color); padding-left:12px; margin:10px 0; color:var(--text-muted);';
            p.parentNode?.insertBefore(bq, p);
            p.remove();
            
            const r = document.createRange();
            r.setStart(bq, 0);
            r.collapse(true);
            sel.removeAllRanges();
            sel.addRange(r);
            triggerAutoSave();
            track('format_used', 'quote');
            return;
        }
    });
    // --- АВТОДОПОЛНЕНИЕ ВИКИ-ССЫЛОК ---
    const wikiDropdown = document.createElement('div');
    wikiDropdown.className = 'wiki-autocomplete';
    wikiDropdown.style.display = 'none';
    document.body.appendChild(wikiDropdown);
    
    let wikiAutocompleteActive = false;
    let wikiAutocompleteRange: Range | null = null;
    let wikiSelectedIndex = 0;
    
    function showWikiAutocomplete(filter: string, anchorRange: Range) {
        const notes = getNotes().filter(n => !n.deleted);
        const filtered = filter 
            ? notes.filter(n => (n.title || '').toLowerCase().includes(filter.toLowerCase()))
            : notes;
        const boards = (store.get().boards || []) as any[];
        const filteredBoards = filter
            ? boards.filter(b => (b.name || '').toLowerCase().includes(filter.toLowerCase()))
            : boards;
        const opts = [
            ...filtered.slice(0, 10).map(n => ({ title: n.title || '', icon: n.icon || '📄', board: false })),
            ...filteredBoards.slice(0, 5).map(b => ({ title: b.name || '', icon: b.icon || '📋', board: true }))
        ];

        if (opts.length === 0) {
            wikiDropdown.style.display = 'none';
            wikiAutocompleteActive = false;
            return;
        }
        
        wikiAutocompleteActive = true;
        wikiAutocompleteRange = anchorRange.cloneRange();
        wikiSelectedIndex = 0;
        
        wikiDropdown.innerHTML = opts.map((o, i) => 
            `<div class="wiki-option ${i === 0 ? 'selected' : ''}" data-title="${escapeAttr(o.title)}" data-board="${o.board ? '1' : ''}">
                <span class="wiki-option-icon">${escapeHtml(o.icon)}</span>
                <span class="wiki-option-title">${escapeHtml(o.title)}</span>
            </div>`
        ).join('');
        
        const rect = anchorRange.getBoundingClientRect();
        wikiDropdown.style.display = 'block';
        wikiDropdown.style.left = `${rect.left}px`;
        wikiDropdown.style.top = `${rect.bottom + 4}px`;
        
        wikiDropdown.querySelectorAll('.wiki-option').forEach(opt => {
            opt.addEventListener('mousedown', (e) => {
                e.preventDefault();
                const h = opt as HTMLElement;
                insertWikiLink(h.dataset.title || '', h.dataset.board === '1');
            });
        });
    }
    
    function hideWikiAutocomplete() {
        wikiDropdown.style.display = 'none';
        wikiAutocompleteActive = false;
        wikiAutocompleteRange = null;
    }
    
    function insertWikiLink(title: string, isBoard: boolean = false) {
        if (!wikiAutocompleteRange) return;
        
        const sel = window.getSelection();
        if (!sel) return;
        
        // Находим позицию [[ и всего введённого текста
        const range = wikiAutocompleteRange;
        const container = range.startContainer;
        const offset = range.startOffset;
        
        if (container.nodeType === 3) {
            const text = container.textContent || '';
            const beforeText = text.substring(0, offset);
            const afterText = text.substring(offset);
            
            // Находим позицию [[
            const wikiStart = beforeText.lastIndexOf('[[');
            if (wikiStart !== -1) {
            const before = text.substring(0, wikiStart);
            const link = isBoard ? `[[board:${title}]]` : `[[${title}]]`;
                container.textContent = before + link + afterText;
                
                const r = document.createRange();
                const newPos = wikiStart + link.length;
                r.setStart(container, newPos);
                r.collapse(true);
                sel.removeAllRanges();
                sel.addRange(r);
            }
        }
        
        hideWikiAutocomplete();
        triggerAutoSave();
    }
    
    function updateWikiSelection(direction: 'up' | 'down') {
        if (!wikiAutocompleteActive) return;
        const options = wikiDropdown.querySelectorAll('.wiki-option');
        if (options.length === 0) return;
        
        options[wikiSelectedIndex]?.classList.remove('selected');
        
        if (direction === 'up') {
            wikiSelectedIndex = Math.max(0, wikiSelectedIndex - 1);
        } else {
            wikiSelectedIndex = Math.min(options.length - 1, wikiSelectedIndex + 1);
        }
        
        options[wikiSelectedIndex]?.classList.add('selected');
    }
    
    editorContent.addEventListener('keyup', (e) => {
        if (suppressWrap) return;
        if ((e as KeyboardEvent).isComposing) return;
        
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return;
        
        const range = sel.getRangeAt(0);
        const container = range.startContainer;
        
        if (container.nodeType !== 3) {
            if (wikiAutocompleteActive) hideWikiAutocomplete();
            return;
        }
        
        const text = container.textContent || '';
        const offset = range.startOffset;
        const textBefore = text.substring(0, offset);
        
        // Проверяем, есть ли незакрытая [[
        const lastOpen = textBefore.lastIndexOf('[[');
        const lastClose = textBefore.lastIndexOf(']]');
        
        if (lastOpen !== -1 && lastOpen > lastClose) {
            // Есть открытая [[, показываем автодополнение
            const filter = textBefore.substring(lastOpen + 2);
            
            // Создаём range для позиционирования dropdown
            const anchorRange = document.createRange();
            anchorRange.setStart(container, offset);
            anchorRange.collapse(true);
            
            showWikiAutocomplete(filter, anchorRange);
        } else if (wikiAutocompleteActive) {
            hideWikiAutocomplete();
        }
    });
    
    editorContent.addEventListener('keydown', (e) => {
        if (!wikiAutocompleteActive) return;
        
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            updateWikiSelection('down');
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            updateWikiSelection('up');
        } else if (e.key === 'Enter' || e.key === 'Tab') {
            e.preventDefault();
            const selected = wikiDropdown.querySelector('.wiki-option.selected') as HTMLElement;
            if (selected) {
                insertWikiLink(selected.dataset.title || '', selected.dataset.board === '1');
            }
        } else if (e.key === 'Escape') {
            e.preventDefault();
            hideWikiAutocomplete();
        }
    });
    
    document.addEventListener('click', (e) => {
        if (wikiAutocompleteActive && !wikiDropdown.contains(e.target as Node)) {
            hideWikiAutocomplete();
        }
    });

    // --- Счётчик слов и символов ---
    function updateWordCount() {
        if (!editorCount) return;
        const text = editorContent.innerText || '';
        const words = text.trim() ? text.trim().split(/\s+/).filter(Boolean).length : 0;
        const chars = text.replace(/\n/g, '').length;
        editorCount.textContent = `${words} ${plural(words, ['слово', 'слова', 'слов'])} · ${chars} ${plural(chars, ['символ', 'символа', 'символов'])}`;
    }

    // --- ВЫДЕЛЕНИЕ ---
    function saveEditorSelection() {
        const sel = window.getSelection();
        if (sel && sel.rangeCount > 0) {
            const range = sel.getRangeAt(0);
            if (editorContent.contains(range.commonAncestorContainer)) {
                editorSelection = range.cloneRange();
            }
        }
    }
    function restoreEditorSelection() {
        editorContent.focus();
        const sel = window.getSelection();
        if (!sel) return;
        sel.removeAllRanges();
        if (editorSelection) {
            sel.addRange(editorSelection);
        } else {
            const range = document.createRange();
            range.selectNodeContents(editorContent);
            range.collapse(false);
            sel.addRange(range);
        }
    }

    // --- Размер текста: выделение + режим набора ---
    if (fontSizeSelect && fontSizeSelect.options.length === 0) {
        for (let s = 2; s <= 72; s += 2) { const opt = document.createElement('option'); opt.value = String(s); opt.textContent = String(s); fontSizeSelect.appendChild(opt); }
        fontSizeSelect.value = '16';
    }
    function updateSizeFromSelection() {
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0) return;
        const range = sel.getRangeAt(0);
        const container = range.commonAncestorContainer.nodeType === 1 
            ? range.commonAncestorContainer as HTMLElement 
            : range.commonAncestorContainer.parentElement;
        if (!container || !editorContent.contains(container)) return;
        
        const computed = window.getComputedStyle(container);
        const size = parseInt(computed.fontSize, 10);
        if (size) {
            if (fontSizeSelect) fontSizeSelect.value = String(size);
            const stSizeEl = document.querySelector('.st-size') as HTMLSelectElement | null;
            if (stSizeEl) stSizeEl.value = String(size);
        }
    }

    editorContent.addEventListener('mouseup', () => { 
        const s = window.getSelection(); 
        if (s && s.rangeCount) {
            editorSelection = s.getRangeAt(0).cloneRange();
            updateSizeFromSelection();
        }
    });
    editorContent.addEventListener('keyup', () => { 
        const s = window.getSelection(); 
        if (s && s.rangeCount) {
            editorSelection = s.getRangeAt(0).cloneRange();
            updateSizeFromSelection();
        }
    });

    function applySizeToSelection(px: number) {
        const sel = window.getSelection();
        let range: Range | null = null;
        if (sel && sel.rangeCount && !sel.isCollapsed && editorContent.contains(sel.getRangeAt(0).commonAncestorContainer)) range = sel.getRangeAt(0).cloneRange();
        else if (editorSelection && editorContent.contains(editorSelection.commonAncestorContainer)) range = editorSelection.cloneRange();
        const sp = sizedSpan(px);
        if (range && !range.collapsed) {
            sp.appendChild(range.extractContents());
            range.insertNode(sp);
        } else {
            const r = range || (sel && sel.rangeCount ? sel.getRangeAt(0) : null);
            if (!r) { showToast('Поставьте курсор в текст или выделите его', true); return; }
            sp.appendChild(document.createTextNode('\u200b'));
            r.insertNode(sp);
        }
        const tn = (sp.lastChild && sp.lastChild.nodeType === 3) ? sp.lastChild : sp.appendChild(document.createTextNode('\u200b'));
        const rr = document.createRange(); rr.setStart(tn, tn.textContent!.length); rr.collapse(true);
        if (sel) { sel.removeAllRanges(); sel.addRange(rr); }
        editorSelection = rr.cloneRange();
    }

    if (fontSizeSelect) {
        fontSizeSelect.addEventListener('change', () => {
            const px = parseInt(fontSizeSelect.value, 10) || 16;
            currentTypeSize = px;
            editorContent.focus();
            applySizeToSelection(px);
            triggerAutoSave();
            updateSizeFromSelection();
        });
    }

    editorContent.addEventListener('keydown', (e) => {
        if (!currentTypeSize || e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey) return;
        const sel = window.getSelection();
        if (!sel || !sel.rangeCount || !sel.isCollapsed) return;
        const range = sel.getRangeAt(0);
        const host = (range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement) as HTMLElement | null;
        if (host && host.closest('span[style*="font-size"]')) return;
        const sp = sizedSpan(currentTypeSize);
        sp.appendChild(document.createTextNode('\u200b'));
        range.insertNode(sp);
        const r = document.createRange(); r.setStart(sp.firstChild!, 0); r.collapse(true);
        sel.removeAllRanges(); sel.addRange(r);
        editorSelection = r.cloneRange();
    });

    // --- Плавающие панели: картинки и таблицы ---
    const imgToolbar = makeBlockToolbar('<button data-act="minus">−</button><button data-act="plus">＋</button><span class="bt-sep"></span><button data-act="fl" title="Обтекание справа">◧</button><button data-act="fr" title="Обтекание слева">◨</button><button data-act="fn" title="В строку">⬛</button>');
    const tblToolbar = makeBlockToolbar('<button data-act="up">⬆</button><button data-act="down">⬇</button><button data-act="del">🗑</button>');
    let imgTarget: HTMLImageElement | null = null;
    let tblTarget: HTMLTableElement | null = null;
    function anchorToolbar(tb: HTMLElement, el: HTMLElement) { const r = el.getBoundingClientRect(); tb.style.top = Math.max(8, r.top + 4) + 'px'; tb.style.left = Math.max(8, r.left + 4) + 'px'; }
    [imgToolbar, tblToolbar].forEach(tb => { tb.addEventListener('mouseenter', () => tb.classList.add('show')); tb.addEventListener('mouseleave', () => tb.classList.remove('show')); });

    editorContent.addEventListener('mouseover', (e) => {
        const img = (e.target as HTMLElement).closest('img') as HTMLImageElement | null;
        const tbl = (e.target as HTMLElement).closest('table') as HTMLTableElement | null;
        if (img) { imgTarget = img; anchorToolbar(imgToolbar, img); imgToolbar.classList.add('show'); }
        else if (!imgToolbar.matches(':hover')) imgToolbar.classList.remove('show');
        if (tbl) { tblTarget = tbl; anchorToolbar(tblToolbar, tbl); tblToolbar.classList.add('show'); }
        else if (!tblToolbar.matches(':hover')) tblToolbar.classList.remove('show');
    });
    editorContent.addEventListener('mouseleave', () => {
        setTimeout(() => { if (!imgToolbar.matches(':hover')) imgToolbar.classList.remove('show'); if (!tblToolbar.matches(':hover')) tblToolbar.classList.remove('show'); }, 250);
    });

    imgToolbar.addEventListener('click', (e) => {
        const btn = (e.target as HTMLElement).closest('button'); if (!btn || !imgTarget) return; const img = imgTarget;
        const natural = img.naturalWidth || 300; let w = img.width || natural;
        if (btn.dataset.act === 'minus') { w = Math.max(40, Math.round(w * 0.9)); img.style.width = w + 'px'; img.style.maxWidth = '100%'; }
        if (btn.dataset.act === 'plus') { w = Math.min(2400, Math.round(w * 1.1)); img.style.width = w + 'px'; img.style.maxWidth = '100%'; }
        if (btn.dataset.act === 'fl') { img.style.float = 'left'; img.style.margin = '6px 14px 6px 0'; }
        if (btn.dataset.act === 'fr') { img.style.float = 'right'; img.style.margin = '6px 0 6px 14px'; }
        if (btn.dataset.act === 'fn') { img.style.float = 'none'; img.style.margin = '10px 0'; }
        anchorToolbar(imgToolbar, img); triggerAutoSave();
    });

    tblToolbar.addEventListener('click', (e) => {
        const btn = (e.target as HTMLElement).closest('button'); if (!btn || !tblTarget) return; const t = tblTarget;
        if (btn.dataset.act === 'up' && t.previousElementSibling) t.parentNode!.insertBefore(t, t.previousElementSibling);
        else if (btn.dataset.act === 'down' && t.nextElementSibling) t.parentNode!.insertBefore(t.nextElementSibling, t);
        else if (btn.dataset.act === 'del') { t.remove(); tblToolbar.classList.remove('show'); triggerAutoSave(); return; }
        anchorToolbar(tblToolbar, t); triggerAutoSave();
    });

    // --- Wiki-ссылки [[Название]] ---
    function wrapWikiLinks() {
        editorContent.innerHTML = editorContent.innerHTML
            .replace(/<span class="wiki-link"[^>]*>([^<]*?)<\/span>/g, '$1')
            .replace(/\[\[([^\[\]]+)\]\]/g, (m, t) => `<span class="wiki-link">[[${t}]]</span>`);
    }
        // --- Подсветка #тегов ---
    function wrapTags() {
        // Сначала снимаем старую подсветку
        editorContent.querySelectorAll('.tag-highlight').forEach(el => {
            const text = el.textContent || '';
            el.replaceWith(document.createTextNode(text));
        });
        
        // Оборачиваем теги в текстовых узлах
        const tagRe = /(^|[\s(\[{.,;:!?])(#[a-zа-яё_][a-zа-яё0-9_\-]{1,40})/giu;
        
        const walker = document.createTreeWalker(
            editorContent,
            NodeFilter.SHOW_TEXT,
            null
        );
        
        const textNodes: Text[] = [];
        let node: Node | null;
        while (node = walker.nextNode()) {
            textNodes.push(node as Text);
        }
        
        textNodes.forEach(textNode => {
            const text = textNode.textContent || '';
            let match;
            const fragment = document.createDocumentFragment();
            let lastIndex = 0;
            
            tagRe.lastIndex = 0;
            while ((match = tagRe.exec(text)) !== null) {
                const offset = match.index;
                const before = match[1];
                const tag = match[2];
                
                if (offset > lastIndex) {
                    fragment.appendChild(document.createTextNode(text.substring(lastIndex, offset)));
                }
                fragment.appendChild(document.createTextNode(before));
                const span = document.createElement('span');
                span.className = 'tag-highlight';
                span.textContent = tag;
                fragment.appendChild(span);
                lastIndex = offset + match[0].length;
            }
            
            if (lastIndex < text.length) {
                fragment.appendChild(document.createTextNode(text.substring(lastIndex)));
            }
            
            if (fragment.childNodes.length > 0) {
                textNode.replaceWith(fragment);
            }
        });
    }
    editorContent.addEventListener('blur', (e) => {
        if (suppressWrap) return;
        const rt = (e as FocusEvent).relatedTarget as Node | null;
        if (rt && selToolbar.contains(rt)) return;
        wrapWikiLinks();
        wrapTags();
    });

    function wikiTokenAtPoint(x: number, y: number): string | null {
        const el = document.elementFromPoint(x, y) as HTMLElement | null;
        const span = el && el.closest ? (el.closest('.wiki-link') as HTMLElement | null) : null;
        if (span) { const m1 = (span.textContent || '').match(/\[\[([^\[\]]+)\]\]/); if (m1) return m1[1]; }
        const docAny = document as any;
        const range: Range | null = docAny.caretRangeFromPoint ? docAny.caretRangeFromPoint(x, y) : null;
        if (range && range.startContainer.nodeType === 3) {
            const text = range.startContainer.textContent || '';
            const off = range.startOffset;
            const re = /\[\[([^\[\]]+)\]\]/g; let m;
            while ((m = re.exec(text))) {
                if (off >= m.index && off <= m.index + m[0].length) return m[1];
            }
        }
        return null;
    }

    function openWiki(title: string) {
        if (title.startsWith('board:')) {
            const bname = title.slice(6).trim().toLowerCase();
            const boards = (store.get().boards || []) as any[];
            const b = boards.find(x => (x.name || '').toLowerCase() === bname);
            const w = window as any;
            if (b && w.__openBoardFromNote) { w.__openBoardFromNote(b.id); return; }
            showToast('Доска не найдена', true);
            return;
        }
        const t = title.trim().toLowerCase();
        const note = getNotes().find(n => !n.deleted && (n.title || '').toLowerCase() === t);
        if (note) {
            const w = window as any;
            if (typeof w.__openNoteFromBoard === 'function') w.__openNoteFromBoard(note.id);
            else openNoteEditor(note.id);
            return;
        }
        confirmDialog(`Заметка «${title}» не найдена. Создать её?`).then(async (ok) => {
            if (!ok) return;
            getNotes().push({ id: Date.now() * 1000 + Math.floor(Math.random() * 1000), title: title.trim(), content: '', categoryId: 'system_uncategorized', icon: '📄', color: '#2563eb' });
            await saveNotes();
            openNoteEditor(getNotes()[getNotes().length - 1].id);
        });
    }

    editorContent.addEventListener('click', (e) => {
        const target = e.target as HTMLElement;
        // Сворачиваемые заголовки
        const ft = target.closest('.fold-toggle') as HTMLElement | null;
        if (ft && editorContent.contains(ft)) {
            e.preventDefault();
            const head = ft.closest('.fold-heading') as HTMLElement | null;
            if (head) {
                const folded = head.classList.toggle('collapsed');
                ft.textContent = folded ? '▶' : '▼';
                let el = head.nextElementSibling as HTMLElement | null;
                while (el && !el.classList.contains('fold-heading')) {
                    el.style.display = folded ? 'none' : '';
                    el = el.nextElementSibling as HTMLElement | null;
                }
                triggerAutoSave();
            }
            return;
        }
        const cb = target.closest('input[type="checkbox"]') as HTMLInputElement | null;
        if (cb && editorContent.contains(cb)) {
            setTimeout(() => {
                if (cb.checked) cb.setAttribute('checked', 'checked'); else cb.removeAttribute('checked');
                const item = cb.closest('.checklist-item');
                if (item) item.classList.toggle('done', cb.checked);
                triggerAutoSave();
            }, 0);
        }
        if (e.ctrlKey) {
            const wikiTitle = wikiTokenAtPoint(e.clientX, e.clientY);
            if (wikiTitle) { e.preventDefault(); openWiki(wikiTitle); return; }
        }
        const a = target.closest('a') as HTMLAnchorElement | null;
        if (a) {
            e.preventDefault();
            if (e.ctrlKey && isElectron && window.electronAPI && window.electronAPI.openExternal) {
                window.electronAPI.openExternal(a.href);
            }
        }
    });

    // --- КНОПКИ РЕДАКТОРА ---
    saveNoteBtn.addEventListener('click', () => { if (saveTimeout) { clearTimeout(saveTimeout); saveTimeout = null; } saveCurrentNote().catch(err => console.error('[save btn]', err)); });
        const saveTemplateBtn = document.getElementById('saveTemplateBtn');
    if (saveTemplateBtn) saveTemplateBtn.onclick = async () => {
        if (currentEditingId === null) return;
        const note = getNotes().find(n => n.id === currentEditingId);
        if (!note) return;
        const data = store.get().data;
        if (!data.categories.some(c => c.id === 'system_templates')) {
            data.categories.push({ id: 'system_templates', name: 'Шаблоны', icon: '📑', parentId: null, isSystem: true });
        }
        if (note.categoryId === 'system_templates') { showToast('Эта заметка уже в папке «Шаблоны»', true); return; }
        getNotes().push({
            ...note,
            id: Date.now() * 1000 + Math.floor(Math.random() * 1000),
            pinned: false,
            cover: null,
            coverX: 50,
            coverY: 50,
            categoryId: 'system_templates'
        } as Note);
        await saveNotes();
        showToast('Шаблон сохранён в папку «Шаблоны» ✅');
        track('template_saved');
    };
    closeEditorBtn.onclick = () => { closeEditor().catch(err => console.error('[close]', err)); };
    if (editorBackBtn) editorBackBtn.onclick = () => { closeEditor().catch(err => console.error('[back]', err)); };
    editNoteBtn.addEventListener('click', () => { if (currentEditingId !== null) openEditModal('note', currentEditingId); });
    deleteNoteBtn.addEventListener('click', async () => {
        if (currentEditingId === null) return;
        if (!(await confirmDialog('Переместить эту заметку в корзину?'))) return;
        const oldCat = (getNotes().find(n => n.id === currentEditingId) || {}).categoryId;
        moveToTrash(currentEditingId);
        checkEmptyFolder(oldCat);
        await saveNotes();
        closeEditor();
        reopenCurrentFolder();
    });

    // --- ДЗЕН-РЕЖИМ ---
    function setZen(on: boolean) { document.body.classList.toggle('zen-mode', on); }
    if (zenModeBtn) zenModeBtn.onclick = () => setZen(true);
    if (zenExitBtn) zenExitBtn.onclick = () => setZen(false);
    function exitZen() { setZen(false); }

        // --- ЛОГИКА БОКОВОЙ ПАНЕЛИ ---
    document.querySelectorAll<HTMLElement>('.tool-btn[data-command]').forEach(btn => {
        btn.addEventListener('mousedown', (e) => {
            e.preventDefault();
            const cmd = btn.dataset.command || '';
            document.execCommand(cmd, false, undefined);
            track('format_used', FORMAT_KEYS[cmd] || cmd);
            triggerAutoSave();
        });
    });

    document.querySelectorAll<HTMLElement>('#textColorPalette .color-swatch').forEach(swatch => {
        swatch.addEventListener('mousedown', (e) => {
            e.preventDefault();
            document.execCommand('foreColor', false, swatch.dataset.color);
            track('format_used', 'color');
            triggerAutoSave();
        });
    });

    document.getElementById('sidebarTableBtn')?.addEventListener('mousedown', async (e) => {
        e.preventDefault();
        saveEditorSelection();
        suppressWrap = true;
        const res = await promptDialog('Вставить таблицу', [
            { id: 'rows', label: 'Количество строк', value: '3', type: 'number' },
            { id: 'cols', label: 'Количество столбцов', value: '3', type: 'number' }
        ]);
        suppressWrap = false;
        if (!res) return;
        const rows = parseInt(res.rows) || 0;
        const cols = parseInt(res.cols) || 0;
        if (rows < 1 || cols < 1) return;

        let html = '<table style="width:100%; border-collapse:collapse; margin:15px 0;">';
        for (let r = 0; r < rows; r++) {
            html += '<tr>';
            for (let c = 0; c < cols; c++) {
                html += `<td style="border:1px solid var(--border-color); padding:8px;">&nbsp;</td>`;
            }
            html += '</tr>';
        }
        html += '</table><p></p>';
        restoreEditorSelection();
        track('format_used', 'table');
        document.execCommand('insertHTML', false, html);
        triggerAutoSave();
    });

    document.getElementById('sidebarLinkBtn')?.addEventListener('mousedown', async (e) => {
        e.preventDefault();
        saveEditorSelection();
        suppressWrap = true;
        const res = await promptDialog('Вставить ссылку', [
            { id: 'url', label: 'Адрес ссылки', placeholder: 'https://example.com' }
        ]);
        suppressWrap = false;
        if (!res || !res.url) return;
        let url = res.url;
        if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
        restoreEditorSelection();
        track('format_used', 'link');
        const safeUrl = String(url).replace(/"/g, '%22').replace(/</g, '%3C').replace(/>/g, '%3E');
        const safeText = escapeHtml(url);
        const sel = window.getSelection();
        if (sel && sel.isCollapsed) {
            document.execCommand('insertHTML', false, `<a href="${safeUrl}">${safeText}</a>&nbsp;`);
        } else if (sel) {
            document.execCommand('createLink', false, safeUrl);
        }        triggerAutoSave();
    });

    document.getElementById('sidebarImageBtn')?.addEventListener('mousedown', (e) => {
        e.preventDefault();
        handleImageUpload();
    });

    document.getElementById('sidebarChecklistBtn')?.addEventListener('mousedown', (e) => {
        e.preventDefault();
        saveEditorSelection();
        restoreEditorSelection();
        document.execCommand('insertHTML', false,
            `<div class="checklist-item"><input type="checkbox"><span>Новый пункт</span></div><p></p>`);
        triggerAutoSave();
    });

    // --- ОБЛОЖКА ЗАМЕТКИ ---
    const noteCoverWrap = document.getElementById('noteCoverWrap')!;
    const noteCover = document.getElementById('noteCover')!;
    const addCoverBtn = document.getElementById('addCoverBtn')!;
    const coverChangeBtn = document.getElementById('coverChangeBtn')!;
    const coverMoveBtn = document.getElementById('coverMoveBtn')!;
    const coverDeleteBtn = document.getElementById('coverDeleteBtn')!;
    let coverMoveActive = false;
    let coverDrag: { sx: number; sy: number; ox: number; oy: number } | null = null;

    function renderCover(note: Note) {
        coverMoveActive = false;
        if (coverMoveBtn) coverMoveBtn.classList.remove('active');
        noteCover.classList.remove('moving');
        if (note && note.cover) {
            noteCoverWrap.classList.remove('hidden');
            addCoverBtn.classList.add('hidden');
            noteCover.style.backgroundImage = `url("${note.cover}")`;
            noteCover.style.backgroundPosition = `${note.coverX ?? 50}% ${note.coverY ?? 50}%`;
        } else {
            noteCoverWrap.classList.add('hidden');
            addCoverBtn.classList.remove('hidden');
        }
    }

    async function setCoverFromDialog(keepPos: boolean) {
        if (currentEditingId === null) return;
        const url = await api.uploadImage();
        if (!url) return;
        const note = getNotes().find(n => n.id === currentEditingId);
        if (!note) return;
        note.cover = url;
        if (!keepPos) { note.coverX = 50; note.coverY = 50; }
        await saveNotes();
        renderCover(note);
    }

    addCoverBtn.onclick = () => setCoverFromDialog(false);
    coverChangeBtn.onclick = () => setCoverFromDialog(true);
    coverDeleteBtn.onclick = async () => {
        const note = getNotes().find(n => n.id === currentEditingId);
        if (!note) return;
        note.cover = null; note.coverX = 50; note.coverY = 50;
        await saveNotes();
        renderCover(note);
    };
    coverMoveBtn.onclick = () => {
        coverMoveActive = !coverMoveActive;
        coverMoveBtn.classList.toggle('active', coverMoveActive);
        noteCover.classList.toggle('moving', coverMoveActive);
    };
    noteCover.addEventListener('mousedown', (e) => {
        if (!coverMoveActive || currentEditingId === null) return;
        e.preventDefault();
        const note = getNotes().find(n => n.id === currentEditingId);
        if (!note) return;
        coverDrag = { sx: e.clientX, sy: e.clientY, ox: note.coverX ?? 50, oy: note.coverY ?? 50 };
    });
    document.addEventListener('mousemove', (e) => {
        if (!coverDrag || currentEditingId === null) return;
        const note = getNotes().find(n => n.id === currentEditingId);
        if (!note) return;
        const rect = noteCover.getBoundingClientRect();
        const dx = ((e.clientX - coverDrag.sx) / rect.width) * 100;
        const dy = ((e.clientY - coverDrag.sy) / rect.height) * 100;
        note.coverX = Math.max(0, Math.min(100, coverDrag.ox - dx));
        note.coverY = Math.max(0, Math.min(100, coverDrag.oy - dy));
        noteCover.style.backgroundPosition = `${note.coverX}% ${note.coverY}%`;
    });
    document.addEventListener('mouseup', () => {
        if (coverDrag) { coverDrag = null; saveNotes(); }
    });

    // --- ЗАГРУЗКА ИЗОБРАЖЕНИЙ ---
    async function processImageFile(filePath: string) {
        if (currentEditingId === null) { showToast('Сначала откройте заметку!', true); return; }
        try {
            editorStatus.textContent = "Загрузка картинки...";
            editorStatus.style.color = "#f1c40f";
            const imgUrl = await api.processDroppedFile(filePath);
            if (imgUrl) {
                const imgHtml = `<img src="${imgUrl}" style="max-width:100%; border-radius:8px; margin:10px 0; display:block;">`;
                document.execCommand('insertHTML', false, imgHtml);
                editorStatus.textContent = "Картинка вставлена ✅";
                editorStatus.style.color = "#2ecc71";
                setTimeout(() => { editorStatus.textContent = "Готово"; editorStatus.style.color = "var(--text-muted)"; }, 2000);
                triggerAutoSave();
            }
        } catch (error) {
            console.error(error);
            editorStatus.textContent = "Ошибка загрузки ❌";
            editorStatus.style.color = "#e74c3c";
        }
    }

    async function handleImageUpload() {
        if (currentEditingId === null) { showToast('Сначала откройте заметку!', true); return; }
        try {
            editorStatus.textContent = "Загрузка картинки...";
            editorStatus.style.color = "#f1c40f";
            const imgUrl = await api.uploadImage();
            if (imgUrl) {
                const imgHtml = `<img src="${imgUrl}" style="max-width:100%; border-radius:8px; margin:10px 0; display:block;">`;
                document.execCommand('insertHTML', false, imgHtml);
                editorStatus.textContent = "Картинка вставлена ✅";
                editorStatus.style.color = "#2ecc71";
                setTimeout(() => { editorStatus.textContent = "Готово"; editorStatus.style.color = "var(--text-muted)"; }, 2000);
                triggerAutoSave(); // ← добавлено
            } else {
                editorStatus.textContent = "Готово";
                editorStatus.style.color = "var(--text-muted)";
            }
        } catch (err) {
            editorStatus.textContent = "Ошибка загрузки ❌";
            editorStatus.style.color = "#e74c3c";
        }
    }
    // --- DRAG & DROP ---
    editorContent.addEventListener('dragover', (e) => {
        e.preventDefault();
        editorContent.classList.add('drag-over');
    });

    editorContent.addEventListener('dragleave', () => {
        editorContent.classList.remove('drag-over');
    });

    editorContent.addEventListener('drop', async (e) => {
        e.preventDefault();
        editorContent.classList.remove('drag-over');
        const filePaths = e.dataTransfer ? e.dataTransfer.files : null;
        if (filePaths && filePaths.length > 0) {
            const file = filePaths[0];
            const p = (file as any).path || file.name;
            if (p && /\.(jpg|jpeg|png|gif|webp)$/i.test(p)) {
                await processImageFile(p);
                track('drag_drop_foto');
            } else {
                showToast('Поддерживаются только изображения (jpg, png, gif, webp)', true);
            }
        }
    });

    document.addEventListener('dragover', (e) => e.preventDefault());
    document.addEventListener('drop', (e) => e.preventDefault());

    // --- Ctrl+V: скриншот из буфера + сброс форматирования при вставке текста ---
    editorContent.addEventListener('paste', async (e) => {
        const items = (e.clipboardData || (window as any).clipboardData)?.items;
        if (!items) return;
        
        // Сначала проверяем — есть ли изображение (скриншот)?
        for (const item of items) {
            if (item.type && item.type.startsWith('image/')) {
                e.preventDefault();
                const file = item.getAsFile();
                if (!file) return;
                const ext = '.' + (file.type.split('/')[1] || 'png');
                const buf = await file.arrayBuffer();
                editorStatus.textContent = 'Вставка скриншота...';
                editorStatus.style.color = '#f1c40f';
                const url = await api.saveImageBuffer(new Uint8Array(buf), ext);
                if (url) {
                    document.execCommand('insertHTML', false, `<img src="${url}" style="max-width:100%; border-radius:8px; margin:10px 0; display:block;">`);
                    editorStatus.textContent = 'Скриншот вставлен ✅';
                    editorStatus.style.color = '#2ecc71';
                    setTimeout(() => { editorStatus.textContent = 'Готово'; editorStatus.style.color = 'var(--text-muted)'; }, 2000);
                    track('screenshot_inserted');
                    triggerAutoSave();
                }
                return;
            }
        }
        
        // Изображения нет — вставляем только чистый текст, без форматирования из Word/браузера
        e.preventDefault();
        const text = e.clipboardData?.getData('text/plain') || '';
        if (text) {
            document.execCommand('insertText', false, text);
            triggerAutoSave();
        }
    });
        // --- ВСПЛЫВАЮЩЕЕ МЕНЮ НАД ВЫДЕЛЕНИЕМ ---
    const selToolbar = document.createElement('div');
    selToolbar.className = 'selection-toolbar';
    selToolbar.innerHTML = `
        <select class="st-size" title="Размер шрифта"></select>
        <span class="st-sep"></span>
        <button data-act="bold" title="Жирный"><b>B</b></button>
        <button data-act="italic" title="Курсив"><i>I</i></button>
        <button data-act="underline" title="Подчёркнутый"><u>U</u></button>
        <button data-act="strike" title="Зачёркнутый"><s>S</s></button>
        <span class="st-sep"></span>
        <button data-act="quote" title="Цитата">❝</button>
        <button data-act="code" title="Код">&lt;/&gt;</button>
        <span class="st-sep"></span>
        <button data-act="ul" title="Список">•</button>
        <button data-act="ol" title="Нумерованный список">1.</button>
        <button data-act="check" title="Список задач">☑</button>
        <button data-act="heading" title="Заголовок: скрывает текст до следующего заголовка">H</button>
        <span class="st-sep"></span>
        <button data-act="clear" title="Очистить стиль">🚫</button>
    `;
    document.body.appendChild(selToolbar);
    const stSize = selToolbar.querySelector('.st-size') as HTMLSelectElement;
    for (let s = 2; s <= 72; s += 2) { const opt = document.createElement('option'); opt.value = String(s); opt.textContent = String(s); stSize.appendChild(opt); }
    stSize.value = '16';

    selToolbar.addEventListener('mousedown', (e) => {
        if ((e.target as HTMLElement).closest('.st-size')) return;
        e.preventDefault();
    });

    function restoreSavedSelection() {
        if (!editorSelection) return;
        const sel = window.getSelection();
        if (!sel) return;
        sel.removeAllRanges();
        sel.addRange(editorSelection);
    }

    function currentSelectionRange(): Range | null {
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
        const range = sel.getRangeAt(0);
        if (!editorContent.contains(range.commonAncestorContainer)) return null;
        return range;
    }

    function showSelToolbar() {
        const range = currentSelectionRange();
        if (!range) { selToolbar.classList.remove('show'); return; }
        selToolbar.classList.add('show');
        const rect = range.getBoundingClientRect();
        const tbRect = selToolbar.getBoundingClientRect();
        let top = rect.top - tbRect.height - 10;
        if (top < 8) top = rect.bottom + 10;
        let left = rect.left + rect.width / 2 - tbRect.width / 2;
        left = Math.max(8, Math.min(left, window.innerWidth - tbRect.width - 8));
        selToolbar.style.top = `${top}px`;
        selToolbar.style.left = `${left}px`;
    }

    function hideSelToolbar() { selToolbar.classList.remove('show'); }

    editorContent.addEventListener('mouseup', () => setTimeout(showSelToolbar, 0));
    editorContent.addEventListener('keyup', (e) => {
        if (e.key === 'Escape') { hideSelToolbar(); return; }
        setTimeout(showSelToolbar, 0);
    });
    document.addEventListener('mousedown', (e) => {
        if (!selToolbar.contains(e.target as Node) && !editorContent.contains(e.target as Node)) hideSelToolbar();
    });

    stSize.addEventListener('change', () => {
        currentTypeSize = parseInt(stSize.value, 10) || 16;
        editorContent.focus();
        restoreSavedSelection();
        applySizeToSelection(currentTypeSize);
        triggerAutoSave();
        updateSizeFromSelection();
        setTimeout(showSelToolbar, 0);
    });

    selToolbar.addEventListener('click', (e) => {
        const btn = (e.target as HTMLElement).closest('button'); if (!btn) return;
        const act = btn.dataset.act || '';
        editorContent.focus();
        restoreSavedSelection();
        if (act === 'bold') { document.execCommand('bold'); track('format_used', 'bold'); }
        else if (act === 'italic') { document.execCommand('italic'); track('format_used', 'italic'); }
        else if (act === 'underline') { document.execCommand('underline'); track('format_used', 'underline'); }
        else if (act === 'strike') { document.execCommand('strikeThrough'); track('format_used', 'strike'); }
        else if (act === 'quote') {
            const cur = (document.queryCommandValue('formatBlock') || '').toLowerCase();
            document.execCommand('formatBlock', false, cur === 'blockquote' ? '<p>' : '<blockquote>');
            track('format_used', 'quote');
        }
        else if (act === 'code') {
            const cur = (document.queryCommandValue('formatBlock') || '').toLowerCase();
            document.execCommand('formatBlock', false, cur === 'pre' ? '<p>' : '<pre>');
            track('format_used', 'code');
        }
        else if (act === 'ul') { document.execCommand('insertUnorderedList'); track('format_used', 'ul'); }
        else if (act === 'ol') { document.execCommand('insertOrderedList'); track('format_used', 'ol'); }
        else if (act === 'check') { document.execCommand('insertHTML', false, '<div class="checklist-item"><input type="checkbox"><span>Новый пункт</span></div><p></p>'); track('format_used', 'check'); }
        else if (act === 'clear') { document.execCommand('removeFormat'); track('format_used', 'clear'); }
        else if (act === 'heading') { makeFoldHeading(); track('format_used', 'heading'); }
        else return;
        const sel = window.getSelection();
        if (sel && sel.rangeCount) editorSelection = sel.getRangeAt(0).cloneRange();
        triggerAutoSave();
        setTimeout(showSelToolbar, 0);
    });

    // --- СВОРАЧИВАЕМЫЙ ЗАГОЛОВОК: оборачиваем блок с выделением ---
    function makeFoldHeading() {
        const sel2 = window.getSelection();
        if (!sel2 || sel2.rangeCount === 0) return;
        const range = sel2.getRangeAt(0);
        if (!editorContent.contains(range.commonAncestorContainer)) return;
        let block: HTMLElement | null = range.commonAncestorContainer as HTMLElement;
        if (block.nodeType !== 1) block = block.parentElement;
        while (block && block.parentElement !== editorContent) block = block.parentElement;
        if (!block || block.parentElement !== editorContent) return;
        if (block.classList.contains('fold-heading')) { showToast('Это уже заголовок', true); return; }
        const wrap = document.createElement('div');
        wrap.className = 'fold-heading';
        const btn = document.createElement('button');
        btn.className = 'fold-toggle';
        btn.setAttribute('contenteditable', 'false');
        btn.title = 'Скрыть/показать текст ниже заголовка';
        btn.textContent = '▼';
        editorContent.insertBefore(wrap, block);
        wrap.appendChild(block);
        wrap.appendChild(btn);
        triggerAutoSave();
    }
        // --- ЭКСПОРТ ЗАМЕТКИ В MARKDOWN ---
    const mdExportBtn = document.getElementById('mdExportBtn');
    if (mdExportBtn) mdExportBtn.onclick = async () => {
        if (currentEditingId === null) return;
        const note = getNotes().find(n => n.id === currentEditingId);
        if (!note) return;
        const mdApi = (window as any).mdExport;
        if (!mdApi || typeof mdApi.noteToMarkdown !== 'function') {
            showToast('Экспорт Markdown недоступен', true);
            return;
        }
        if (!window.electronAPI || typeof window.electronAPI.saveMarkdown !== 'function') {
            showToast('Сохранение Markdown недоступно', true);
            return;
        }
        const md = mdApi.noteToMarkdown(note, store.get().data.categories);
        const res = await window.electronAPI.saveMarkdown(note.title, md);
        if (res && res.ok) showToast('Markdown экспортирован ✅');
    };
    return {
        openNoteEditor, closeEditor, saveCurrentNoteIfOpen, getEditingId,
        saveEditorSelection, restoreEditorSelection, triggerAutoSave, exitZen
    };
}