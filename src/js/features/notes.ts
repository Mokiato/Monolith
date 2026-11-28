import { store } from '../state';
import { confirmDialog, showToast } from '../ui';
import { buildIconPicker, collectTags, extractTags } from '../utils';
import { escapeHtml, escapeAttr } from '../escape';
import type { AppData, Category, Note } from '../types';

export interface EditorBridge {
    triggerAutoSave?: () => void;
    saveCurrentNoteIfOpen?: () => void;
}

export interface NotesDeps {
    saveNotes: () => Promise<void>;
    track: (event: string, payload?: string) => void;
    isElectron: boolean;
    closeEditor: () => void | Promise<void>;
    openNoteEditor: (noteId: number | string) => void | Promise<void>;
    moveToTrash: (noteId: number | string) => void;
    checkEmptyFolder: (catId: string | null | undefined) => void;
    getEditingId: () => number | string | null;
    editorBridge?: EditorBridge;
}

export interface NotesApi {
    onTabNotes: () => void;
    refreshNotesView: (updateMenu?: boolean) => void;
    showInitialView: () => void;
    goRoot: () => void;
    navigateTo: (idOrName: string) => void;
    openCategory: (idOrName: string, updateMenu?: boolean) => void;
    performSearch: (query: string) => void;
    closeSearch: () => void;
    renderCategories: (activePath: string) => void;
    openCategoryModal: (parentId?: string | null) => void;
    openNoteModal: () => void;
    openEditModal: (type: string, id: number | string) => void;
}

type ViewItem =
    | { type: 'folder'; data: Category }
    | { type: 'note'; data: Note }
    | { type: 'trash'; data: Note };

function itemLabel(d: Category | Note): string {
    return ('name' in d ? d.name : d.title) || '';
}

export function initNotes(deps: NotesDeps): NotesApi {
    const { saveNotes, track, isElectron, closeEditor, openNoteEditor, moveToTrash, checkEmptyFolder, getEditingId } = deps;
    const editorBridge: EditorBridge | undefined = deps.editorBridge;

    // Локальный переводчик для этого модуля
    const T = (ru: string, en: string) => {
        const w = window as any;
        if (w.__t) return w.__t(ru, en);
        const lang = (typeof localStorage !== 'undefined' && localStorage.getItem('monolith_lang')) || 'ru';
        return lang === 'en' ? en : ru;
    };

    let templateSelect: HTMLSelectElement | null = null;
    let templateWrap: HTMLElement | null = null;

    // DOM
    const categoriesList = document.getElementById('categoriesList')!;
    // Навигация по папкам/подпапкам/«Все»/«Корзина» через data-nav + один делегат.
    // Убирает инлайн onclick="window.navigateTo('...')" (XSS-вектор через id из импорта
    // и шаг к удалению script-src 'unsafe-inline' из CSP).
    categoriesList.addEventListener('click', (e) => {
        const t = e.target as HTMLElement;
        const nav = t.closest('[data-nav]') as HTMLElement | null;
        if (!nav) return;
        const id = nav.dataset.nav;
        if (id != null) navigateTo(id);
    });
    const notesFolderView = document.getElementById('notesFolderView')!;
    const noteEditorView = document.getElementById('noteEditorView')!;
    const notesFolderTitle = document.getElementById('notesFolderTitle')!;
    const backBtn = document.getElementById('backBtn')!;
    const viewListBtn = document.getElementById('viewListBtn')!;
    const viewGridBtn = document.getElementById('viewGridBtn')!;
    const sortSelect = document.getElementById('sortSelect') as HTMLSelectElement | null;
    const globalSearch = document.getElementById('globalSearch') as HTMLInputElement;
    const tagsList = document.getElementById('tagsList')!;
    const clearTagFilter = document.getElementById('clearTagFilter')!;

    // приватное состояние
    let navHistory: string[] = ['Все'];
    let currentViewMode: 'list' | 'grid' = 'list';
    let isSearchMode = false;
    let activeTag: string | null = null;
    const openCats = new Set<string>();

    function getData(): AppData { return store.get().data; }

    // ==========================================
    // ОТРИСОВКА МЕНЮ
    // ==========================================
    function renderCategories(activePath: string) {
        const data = getData();
        if (!data?.categories) return;
        // автораскрытие предков активной папки
        let cur = data.categories.find(c => c.id === activePath);
        let guard = 0;
        while (cur && cur.parentId && guard < 10) {
            openCats.add(cur.parentId);
            cur = data.categories.find(c => c.id === cur!.parentId);
            guard++;
        }

        categoriesList.innerHTML = '';

        const allDiv = document.createElement('div');
        allDiv.className = `cat-container ${activePath === 'Все' ? 'active' : ''}`;
        allDiv.dataset.dropId = '__root__';
        allDiv.innerHTML = `<div class="cat-header" data-nav="Все"><div class="cat-name-group">📂 Все</div></div>`;
        categoriesList.appendChild(allDiv);

        const trashCount = data.notes.filter(n => n.deleted).length;
        const trashDiv = document.createElement('div');
        trashDiv.className = `cat-container ${activePath === 'trash' ? 'active' : ''}`;
        trashDiv.innerHTML = `<div class="cat-header" data-nav="trash"><div class="cat-name-group">🗑 Корзина${trashCount ? ` <span style="color:var(--text-muted); font-size:11px;">(${trashCount})</span>` : ''}</div></div>`;
        categoriesList.appendChild(trashDiv);

        const rootCats = data.categories.filter(c => !c.parentId && c.id !== 'system_templates');
        rootCats.forEach(cat => renderCategoryTree(cat, 0, activePath, categoriesList));
    }

    function renderCategoryTree(cat: Category, level: number, activePath: string, container: HTMLElement) {
        const data = getData();
        const subCats = data.categories.filter(c => c.parentId === cat.id);
        const div = document.createElement('div');
        div.className = `cat-container ${activePath === cat.id ? 'active' : ''}`;
        div.dataset.id = cat.id;
        const isOpen = openCats.has(cat.id) || navHistory.includes(cat.id);
        const isProtected = cat.isSystem === true || cat.name === 'Все';

            div.innerHTML = `
            <div class="cat-header" data-type="category" data-id="${escapeAttr(cat.id)}" data-drop-id="${escapeAttr(cat.id)}" draggable="true">
                <div class="cat-name-group" data-nav="${escapeAttr(cat.id)}">
                    <span class="cat-arrow ${isOpen ? 'open' : ''}">▶</span>
                    <span>${escapeHtml(cat.icon || '📁')} ${escapeHtml(cat.name)}</span>
                </div>
                <div class="cat-actions">
                    <button class="mini-btn add-subfolder" title="Создать подпапку">➕</button>
                    ${!isProtected ? `<button class="mini-btn del-cat" title="Удалить">✕</button>` : ''}
                </div>
            </div>
            <div class="subfolders-list ${isOpen ? 'open' : ''}">
                ${subCats.map(sub => renderSubFolder(sub, activePath, 1)).join('')}
                ${subCats.length === 0 ? '<div style="color:var(--text-muted); font-size:12px; padding: 4px 0 4px 20px;">Пусто</div>' : ''}
            </div>
        `;
        container.appendChild(div);

        const header = div.querySelector('.cat-header');
        if (header) {
            header.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                if (isElectron && window.electronAPI) {
                    window.electronAPI.showContextMenu({ type: 'category', id: cat.id, isSystem: cat.isSystem === true });
                }
            });
        }

        div.querySelectorAll<HTMLElement>('.subfolder-item').forEach(elSub => {
            elSub.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                const subId = elSub.dataset.id;
                const subCat = data.categories.find(c => c.id === subId);
                if (subCat && isElectron && window.electronAPI) {
                    window.electronAPI.showContextMenu({ type: 'category', id: subId, isSystem: subCat.isSystem === true });
                }
            });
        });
                // Перетаскивание папок (все уровни)
        div.querySelectorAll<HTMLElement>('[data-drop-id][draggable="true"]').forEach(el => {
            el.addEventListener('dragstart', (e) => {
                const id = el.dataset.id;
                if (!id) return;
                if (e.dataTransfer) {
                    e.dataTransfer.setData('text/cat-id', id);
                    e.dataTransfer.effectAllowed = 'move';
                }
                e.stopPropagation();
            });
        });

        const arrow = div.querySelector('.cat-arrow') as HTMLElement;
        const subList = div.querySelector('.subfolders-list') as HTMLElement;
        const addSubBtn = div.querySelector('.add-subfolder') as HTMLElement;
        const delCatBtn = div.querySelector('.del-cat') as HTMLElement | null;

        arrow.onclick = (e) => {
            e.stopPropagation();
            if (openCats.has(cat.id)) openCats.delete(cat.id); else openCats.add(cat.id);
            subList.classList.toggle('open');
            arrow.classList.toggle('open');
        };
        addSubBtn.onclick = (e) => { e.stopPropagation(); openCategoryModal(cat.id); };

        if (delCatBtn) {
            delCatBtn.onclick = async (e) => {
                e.stopPropagation();
                if (await confirmDialog(`Удалить папку "${cat.name}"? Заметки из неё попадут в корзину.`)) {
                    // Собираем папку + ВСЕХ её потомков рекурсивно.
                    // Раньше брались только прямые дети — внуки становились сиротами
                    // (parentId указывал на удалённую папку).
                    const idsToRemove = [cat.id, ...collectDescendants(cat.id)];
                    data.notes.forEach(n => { if (idsToRemove.includes(n.categoryId) && !n.deleted) { n.deleted = true; n.trashFrom = n.categoryId; } });
                    data.categories = data.categories.filter(c => !idsToRemove.includes(c.id));
                    await saveNotes();
                    renderCategories('Все');
                    navigateTo('Все');
                }
            };
        }
    }

    function renderSubFolder(sub: Category, activePath: string, level: number): string {
        const data = getData();
        const isActive = activePath === sub.id;
        const children = level < 5 ? data.categories.filter(c => c.parentId === sub.id) : [];
        const childHtml = children.map(ch => renderSubFolder(ch, activePath, level + 1)).join('');
        return `<div class="subfolder-item ${isActive ? 'active' : ''}" data-id="${escapeAttr(sub.id)}" data-drop-id="${escapeAttr(sub.id)}" data-nav="${escapeAttr(sub.id)}" draggable="true" style="padding-left:${14 + level * 14}px">${escapeHtml(sub.icon || '📁')} <span class="subfolder-name">${escapeHtml(sub.name)}</span></div>${childHtml}`;
    }
        // ==========================================
    // ТЕГИ
    // ==========================================
    function renderTags() {
        const data = getData();
        const map = collectTags(data.notes.filter(n => !n.deleted && n.categoryId !== 'system_templates'));
        tagsList.innerHTML = '';
        if (map.size === 0) {
            clearTagFilter.classList.add('hidden');
            return;
        }
        const entries = [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30);
        entries.forEach(([tag, count]) => {
            const badge = document.createElement('span');
            badge.className = 'tag-badge' + (activeTag === tag ? ' active' : '');
            badge.innerHTML = `#${escapeHtml(tag)} <span class="tag-count">${count}</span>`;
            badge.onclick = () => {
                if (activeTag === tag) {
                    activeTag = null;
                    refreshNotesView(true);
                } else {
                    activeTag = tag;
                    refreshNotesView(false);
                }
            };
            tagsList.appendChild(badge);
        });
        clearTagFilter.classList.toggle('hidden', activeTag === null);
    }

    clearTagFilter.onclick = () => {
        activeTag = null;
        refreshNotesView(true);
    };

    // ==========================================
    // НАВИГАЦИЯ
    // ==========================================
    function navigateTo(idOrName: string) {
        // Переключаемся на вкладку "Записки", если находимся на другой вкладке
        const win = window as any;
        if (typeof win.bus !== 'undefined') win.bus.emit('switch-to-notes');
        
        closeSearch();
        if (idOrName === 'trash') {
            if (navHistory[navHistory.length - 1] !== 'trash') navHistory.push('trash');
            openCategory('trash', true);
            updateBackButton(); closeEditor(); return;
        }
        if (idOrName === 'Все') {
            if (navHistory[navHistory.length - 1] !== 'Все') navHistory.push('Все');
            openCategory('Все', true);
            updateBackButton(); closeEditor(); return;
        }
        const cat = getData().categories.find(c => c.id === idOrName);
        if (!cat) return;
        if (navHistory.length === 0 || navHistory[navHistory.length - 1] !== cat.id) navHistory.push(cat.id);
        openCategory(cat.id, true);
        updateBackButton(); closeEditor();
    }

    function openCategory(idOrName: string, updateMenu = true) {
        const data = getData();
        let title = 'Все'; let catId: string | null = null; let allItems: ViewItem[] = [];

        if (idOrName === 'trash') {
            title = 'Корзина'; catId = 'trash';
            allItems = data.notes.filter(n => n.deleted).map(n => ({ type: 'trash' as const, data: n }));
        } else if (idOrName === 'Все') {
            title = activeTag ? `Тег: #${activeTag}` : 'Все';
            let notes = data.notes.filter(n => !n.deleted && n.categoryId !== 'system_templates');
            if (activeTag) {
                const tag: string = activeTag;
                notes = notes.filter(n => extractTags(n.content || '').includes(tag));
            }
            allItems = notes.map(n => ({ type: 'note' as const, data: n }));
        } else {
            const cat = data.categories.find(c => c.id === idOrName);
            if (cat) {
                title = activeTag ? `#${activeTag} в ${cat.name}` : cat.name;
                catId = cat.id;
                let notes = data.notes.filter(n => n.categoryId === cat.id && !n.deleted);
                if (activeTag) {
                    const tag: string = activeTag;
                    notes = notes.filter(n => extractTags(n.content || '').includes(tag));
                }
                const subCats = activeTag ? [] : data.categories.filter(c => c.parentId === cat.id);
                subCats.forEach(sc => allItems.push({ type: 'folder', data: sc }));
                notes.forEach(n => allItems.push({ type: 'note', data: n }));
            } else { title = 'Ошибка'; }
        }

        notesFolderTitle.textContent = title;
        const subtitleEl = document.getElementById('notesFolderSubtitle');
        if (subtitleEl) subtitleEl.textContent = `Заметки в категории "${title}"`;
        if (catId && catId !== 'trash') track('folder_opened', catId);
        if (updateMenu) renderCategories(catId || 'Все');

        notesFolderView.classList.remove('hidden');
        noteEditorView.classList.add('hidden');
        notesFolderView.className = `folder-notes-list view-${currentViewMode}`;

        notesFolderView.innerHTML = '';

        if (idOrName === 'trash' && allItems.length > 0) {
            const emptyBtn = document.createElement('button');
            emptyBtn.className = 'btn-secondary';
            emptyBtn.style.marginTop = '10px';
            emptyBtn.textContent = '🗑 Очистить корзину';
            emptyBtn.onclick = async () => {
                if (await confirmDialog('Очистить корзину? Заметки в ней будут удалены НАВСЕГДА.')) {
                    data.notes = data.notes.filter(n => !n.deleted);
                    await saveNotes();
                    openCategory('trash', true);
                }
            };
            notesFolderView.appendChild(emptyBtn);
        }

        if (allItems.length === 0) {
            notesFolderView.innerHTML = `<p style="color:var(--text-muted); font-size:14px; margin-top:20px;">В этой папке пока ничего нет.</p>`;
        } else {
            const sortMode = localStorage.getItem('monolithSortMode') || 'updated';
            allItems.sort((a, b) => {
                if (a.type === 'folder' && b.type !== 'folder') return -1;
                if (a.type !== 'folder' && b.type === 'folder') return 1;
                if (a.type === 'note' && b.type === 'note') {
                    const pa = a.data.pinned ? 1 : 0, pb = b.data.pinned ? 1 : 0;
                    if (pa !== pb) return pb - pa;
                    if (sortMode === 'updated') return (b.data.updatedAt || '').localeCompare(a.data.updatedAt || '');
                }
                return itemLabel(a.data).localeCompare(itemLabel(b.data), 'ru');
            });

            allItems.forEach(item => {
                const el = document.createElement('div');
                el.className = 'folder-item';
                el.dataset.id = String(item.data.id);
                el.dataset.type = item.type;

                if (item.type === 'folder') {
                    el.style.setProperty('--item-color', '#f1c40f');
                    el.innerHTML = `
                        <div class="item-icon">${escapeHtml(item.data.icon || '📁')}</div>
                        <div class="item-info"><div class="item-title">${escapeHtml(item.data.name)}</div></div>
                        <span class="item-type-badge">📁 Папка</span>
                        <button class="item-edit-btn" title="Редактировать">✏️</button>
                    `;
                    el.onclick = (e) => {
                        if ((e.target as HTMLElement).closest('.item-edit-btn')) return;
                        window.navigateTo(item.data.id);
                    };
                    (el.querySelector('.item-edit-btn') as HTMLElement).onclick = (e) => { e.stopPropagation(); openEditModal('category', item.data.id); };
                    el.addEventListener('contextmenu', (e) => {
                        e.preventDefault();
                        if (isElectron && window.electronAPI) {
                            window.electronAPI.showContextMenu({ type: 'category', id: item.data.id, isSystem: item.data.isSystem === true });
                        }
                    });
                } else if (item.type === 'trash') {
                    const note = item.data;
                    el.style.borderLeftColor = note.color || '#ccc';
                    el.innerHTML = `
                        <div class="item-icon">🗑</div>
                        <div class="item-info">
                            <div class="item-title">${escapeHtml(note.title)}</div>
                            <div class="item-desc">Удалённая заметка</div>
                        </div>
                        <button class="trash-restore-btn" title="Восстановить">♻</button>
                        <button class="trash-forever-btn" title="Удалить навсегда">✕</button>
                    `;
                    (el.querySelector('.trash-restore-btn') as HTMLElement).onclick = async (e) => {
                        e.stopPropagation();
                        note.deleted = false;
                        const origCat = data.categories.find(c => c.id === note.trashFrom);
                        note.categoryId = (origCat && note.trashFrom) ? note.trashFrom : 'system_uncategorized';
                        note.trashFrom = null;
                        await saveNotes();
                        openCategory('trash', true);
                    };
                    (el.querySelector('.trash-forever-btn') as HTMLElement).onclick = async (e) => {
                        e.stopPropagation();
                        if (await confirmDialog('Удалить заметку НАВСЕГДА? Это действие необратимо.')) {
                            data.notes = data.notes.filter(n => n.id !== note.id);
                            await saveNotes();
                            openCategory('trash', true);
                        }
                    };
                } else {
                    const note = item.data;
                    const color = note.color || '#ccc';
                    el.style.setProperty('--item-color', color);
                    el.style.borderLeftColor = color;
                    const plainContent = (note.content || '').replace(/<[^>]*>/g, '');
                    el.innerHTML = `
                        <button class="item-pin-btn ${note.pinned ? 'pinned' : ''}" title="Закрепить">📌</button>
                        <div class="item-icon">${escapeHtml(note.icon || '📄')}</div>
                        <div class="item-info">
                            <div class="item-title">${escapeHtml(note.title)}</div>
                            <div class="item-desc">${escapeHtml(plainContent.substring(0, 50))}${plainContent.length > 50 ? '...' : ''}</div>
                        </div>
                        <span class="item-type-badge">${(note.content || '').includes('nt-table-wrap') ? '📋 ' + T('Таблица', 'Table') : '📝 ' + T('Записка', 'Note')}</span>
                        <button class="item-edit-btn" title="Редактировать">✏️</button>
                    `;
                    el.onclick = (e) => {
                        if ((e.target as HTMLElement).closest('.item-edit-btn') || (e.target as HTMLElement).closest('.item-pin-btn')) return;
                        openNoteEditor(note.id);
                    };
                    (el.querySelector('.item-edit-btn') as HTMLElement).onclick = (e) => { e.stopPropagation(); openEditModal('note', note.id); };
                    (el.querySelector('.item-pin-btn') as HTMLElement).onclick = async (e) => {
                        e.stopPropagation();
                        note.pinned = note.pinned ? false : true;
                        try { await saveNotes(); } catch (err) { console.error('[pin]', err); showToast('Не удалось сохранить', true); }
                        refreshNotesView(false);
                    };
                    el.addEventListener('contextmenu', (e) => {
                        e.preventDefault();
                        if (isElectron && window.electronAPI) {
                            window.electronAPI.showContextMenu({ type: 'note', id: note.id, isPinned: !!note.pinned });
                        }
                    });
                    el.draggable = true;
                    el.addEventListener('dragstart', (e) => {
                        if (!e.dataTransfer) return;
                        e.dataTransfer.setData('text/note-id', String(note.id));
                        e.dataTransfer.effectAllowed = 'move';
                    });
                }
                notesFolderView.appendChild(el);
            });
        }
    }

    function updateBackButton() {
        if (navHistory.length > 1) {
            backBtn.classList.remove('hidden');
            backBtn.style.display = 'inline-flex';
        } else {
            backBtn.classList.add('hidden');
            backBtn.style.display = 'none';
        }
    }

    backBtn.onclick = () => {
        if (navHistory.length > 1) {
            navHistory.pop();
            const prev = navHistory[navHistory.length - 1];
            openCategory(prev === 'Все' ? 'Все' : prev, true);
            updateBackButton();
        }
    };

    window.navigateTo = navigateTo;

    // ==========================================
    // ПОИСК
    // ==========================================
    function closeSearch() {
        if (!isSearchMode && globalSearch.value === '' && activeTag === null) return;
        isSearchMode = false;
        globalSearch.value = '';
        activeTag = null;
        renderTags();
        if (navHistory.length > 0) openCategory(navHistory[navHistory.length - 1], false);
    }

    function performSearch(query: string) {
        const data = getData();
        const q = (query || '').trim().toLowerCase();
        if (!q) { closeSearch(); return; }
        isSearchMode = true;
        notesFolderView.classList.remove('hidden');
        noteEditorView.classList.add('hidden');
        notesFolderTitle.textContent = `Поиск: "${query.trim()}"`;
        const subtitleEl = document.getElementById('notesFolderSubtitle');
        if (subtitleEl) subtitleEl.textContent = 'Папки и заметки по названию и тексту';
        notesFolderView.className = `folder-notes-list view-${currentViewMode}`;
        notesFolderView.innerHTML = '';

        const catMatches = data.categories.filter(c => (c.name || '').toLowerCase().includes(q));
        const noteMatches = data.notes.filter(n => {
            if (n.deleted) return false;
            if (n.categoryId === 'system_templates') return false;
            const plain = (n.content || '').replace(/<[^>]*>/g, '');
            return (n.title || '').toLowerCase().includes(q) || plain.toLowerCase().includes(q);
        });

        if (noteMatches.length > 0) track('search_hit');

        if (catMatches.length === 0 && noteMatches.length === 0) {
            notesFolderView.innerHTML = `<p style="color:var(--text-muted); font-size:14px; margin-top:20px;">Ничего не найдено.</p>`;
            return;
        }

        catMatches.forEach(cat => {
    const el = document.createElement('div');
    el.className = 'folder-item';
    el.innerHTML = `
        <div class="item-icon">${escapeHtml(cat.icon || '📁')}</div>
        <div class="item-info"><div class="item-title">${escapeHtml(cat.name)}</div></div>
        <span class="item-type-badge">📁 Папка</span>
    `;
    el.onclick = () => window.navigateTo(cat.id);
    notesFolderView.appendChild(el);
});

        noteMatches.forEach(note => {
            const el = document.createElement('div');
            el.className = 'folder-item';
            el.style.borderLeftColor = note.color || '#ccc';
            const plain = (note.content || '').replace(/<[^>]*>/g, '');
            let snippet = '';
            const idx = plain.toLowerCase().indexOf(q);
            if (!(note.title || '').toLowerCase().includes(q) && idx >= 0) {
                const start = Math.max(0, idx - 30);
                snippet = (start > 0 ? '…' : '') + plain.substring(start, idx + q.length + 30) + '…';
            }
            el.innerHTML = `
                <div class="item-icon">${escapeHtml(note.icon || '📄')}</div>
                <div class="item-info"><div class="item-title">${escapeHtml(note.title)}</div>${snippet ? `<div class="item-desc">${escapeHtml(snippet)}</div>` : ''}</div>
                <span class="item-type-badge">${(note.content || '').includes('nt-table-wrap') ? '📋 ' + T('Таблица', 'Table') : '📝 ' + T('Записка', 'Note')}</span>
            `;
            el.onclick = () => openNoteEditor(note.id);
            notesFolderView.appendChild(el);
        });
    }

    let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
    globalSearch.addEventListener('input', () => {
        if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
        searchDebounceTimer = setTimeout(() => {
            searchDebounceTimer = null;
            performSearch(globalSearch.value);
        }, 180);
    });
    globalSearch.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSearch(); });

    // --- Drag&Drop заметки на папку в сайдбаре ---
        function clearDragOver() {
        document.querySelectorAll('.drag-over').forEach(x => x.classList.remove('drag-over'));
    }
    categoriesList.addEventListener('dragover', (e) => {
        const target = (e.target as HTMLElement).closest('[data-drop-id]') as HTMLElement | null;
        if (!target) return;
        e.preventDefault();
        target.classList.add('drag-over');
    });
    categoriesList.addEventListener('dragleave', (e) => {
        const target = (e.target as HTMLElement).closest('[data-drop-id]') as HTMLElement | null;
        if (target) target.classList.remove('drag-over');
    });
    categoriesList.addEventListener('drop', async (e) => {
        const target = (e.target as HTMLElement).closest('[data-drop-id]') as HTMLElement | null;
        clearDragOver();
        if (!target) return;
        const dropId = target.dataset.dropId!;
        const data = getData();

        // Заметка
        const noteIdRaw = e.dataTransfer ? e.dataTransfer.getData('text/note-id') : '';
        if (noteIdRaw) {
            e.preventDefault();
            const note = data.notes.find(n => String(n.id) === noteIdRaw);
            if (!note) return;
            note.categoryId = (dropId === '__root__') ? 'system_uncategorized' : dropId;
            await saveNotes();
            refreshNotesView(false);
            return;
        }

        // Папка
        const catIdRaw = e.dataTransfer ? e.dataTransfer.getData('text/cat-id') : '';
        if (catIdRaw) {
            e.preventDefault();
            const moved = data.categories.find(c => c.id === catIdRaw);
            if (!moved) return;
            const targetId = (dropId === '__root__') ? null : dropId;
            if (moved.id === targetId) return;
            // Защита: нельзя папку в саму себя или в её потомка
            if (targetId && [moved.id, ...collectDescendants(moved.id)].includes(targetId)) return;
            moved.parentId = targetId;
            await saveNotes();
            renderCategories(targetId || 'Все');
        }
    });

    // ==========================================
    // ВИДЫ И СОРТИРОВКА
    // ==========================================
    function toggleView(mode: 'list' | 'grid') {
        currentViewMode = mode;
        localStorage.setItem('monolithViewMode', mode);
        viewListBtn.classList.toggle('active', mode === 'list');
        viewGridBtn.classList.toggle('active', mode === 'grid');
        const currentNav = navHistory[navHistory.length - 1];
        if (currentNav) openCategory(currentNav, false);
    }
    viewListBtn.onclick = () => toggleView('list');
    viewGridBtn.onclick = () => toggleView('grid');
    if (sortSelect) {
        sortSelect.value = localStorage.getItem('monolithSortMode') || 'updated';
        sortSelect.addEventListener('change', () => {
            localStorage.setItem('monolithSortMode', sortSelect.value);
            refreshNotesView(false);
        });
    }

    // ==========================================
    // СТЫКОВОЧНЫЕ ФУНКЦИИ ДЛЯ ЯДРА
    // ==========================================
    function onTabNotes() {
        closeSearch();
        if (navHistory.length > 0) openCategory(navHistory[navHistory.length - 1], false);
    }

    function refreshNotesView(updateMenu?: boolean) {
        renderTags();
        if (isSearchMode) performSearch(globalSearch.value);
        else openCategory(navHistory[navHistory.length - 1], updateMenu === true);
    }

    function showInitialView() {
        const savedView = localStorage.getItem('monolithViewMode');
        if (savedView === 'grid') toggleView('grid'); else toggleView('list');
        renderCategories('Все');
        renderTags();
        navHistory = ['Все'];
        openCategory('Все', true);
        updateBackButton();
    }

    function goRoot() {
        renderCategories('Все');
        navigateTo('Все');
    }

    // ==========================================
    // МОДАЛКИ СОЗДАНИЯ
    // ==========================================
    const addRootBtn = document.getElementById('addRootCategoryBtn')!;
    const createNoteBtn = document.getElementById('createNoteBtn')!;
    const createFolderBtn = document.getElementById('createFolderBtn');
    const noteModal = document.getElementById('noteModal')!;
    const closeNoteModal = document.querySelector('.close-note-modal') as HTMLElement;
    const noteForm = document.getElementById('noteForm') as HTMLFormElement;
    const noteModalTitle = document.getElementById('noteModalTitle') as HTMLInputElement;
    const noteModalCategory = document.getElementById('noteModalCategory') as HTMLSelectElement;
    const noteIconPicker = document.getElementById('noteIconPicker')!;
    const catModal = document.getElementById('categoryModal')!;
    const closeCatModal = document.querySelector('.close-cat-modal') as HTMLElement;
    const catForm = document.getElementById('categoryForm') as HTMLFormElement;
    const catModalName = document.getElementById('catModalName') as HTMLInputElement;
    const catModalTitle = document.getElementById('catModalTitle')!;
    const catIconPicker = document.getElementById('catIconPicker')!;
    const editModal = document.getElementById('editModal')!;
    const closeEditModal = document.querySelector('.close-edit-modal') as HTMLElement;
    const editForm = document.getElementById('editForm') as HTMLFormElement;
    const editModalName = document.getElementById('editModalName') as HTMLInputElement;
    const editModalTitle = document.getElementById('editModalTitle')!;
    const editIconPicker = document.getElementById('editIconPicker')!;
    const editColorPicker = document.getElementById('editColorPicker')!;
    const editColorGroup = document.getElementById('editColorGroup')!;
    // --- HTML-шаблон таблицы (Notion-стиль) ---
    function tableTemplateHtml(): string {
        const h = (key: string, icon: string, ru: string, en: string) => `<th data-nttype="${key}">${icon} ${T(ru, en)}</th>`;
        const rows = [1, 2, 3, 4, 5].map(i =>
            `<tr><td class="nt-num">${i}</td>${'<td>&nbsp;</td>'.repeat(8)}<td class="nt-delcol"><button class="nt-delrow" contenteditable="false" title="${T('Удалить строку', 'Delete row')}">✕</button></td></tr>`
        ).join('');
        return `<div class="nt-table-wrap"><table class="nt-table"><thead><tr><th class="nt-num"></th>` +
            h('title', '🔖', 'Заголовок', 'Title') +
            h('desc', '📄', 'Описание', 'Description') +
            h('status', '😊', 'Статус', 'Status') +
            h('assignee', '👤', 'Ответственный', 'Assignee') +
            h('start', '📅', 'Начало', 'Start Date') +
            h('end', '📅', 'Конец', 'End Date') +
            h('estimate', '#', 'Оценка', 'Estimate') +
            h('priority', '⚡', 'Приоритет', 'Priority') +
            `<th class="nt-delcol"></th>` +
            `</tr></thead><tbody>${rows}</tbody></table><div class="nt-btns"><button class="nt-addrow" contenteditable="false" title="${T('Добавить строку', 'Add row')}">+</button><button class="nt-addcol" contenteditable="false" title="${T('Добавить колонку', 'Add column')}">+ ${T('колонка', 'column')}</button></div></div>`;
    }
        // --- HTML-шаблон Списка дел (Notion-стиль) ---
    function checklistTemplateHtml(): string {
        return `<div class="checklist-template-wrap" data-list-type="bullet" contenteditable="false">
            <div class="checklist-type-bar" contenteditable="false">
                <button class="checklist-type-btn active" data-type="bullet" title="Ненумерованный список" contenteditable="false">•</button>
                <button class="checklist-type-btn" data-type="number" title="Нумерованный список" contenteditable="false">1.</button>
                <button class="checklist-type-btn" data-type="check" title="Список с отметками" contenteditable="false">☑</button>
            </div>
            <div class="checklist-rows"></div>
            <button class="checklist-add-row" contenteditable="false">
                <span>+</span> Добавить строку
            </button>
        </div>`;
    }
        // --- HTML-шаблон "Список" (Notion-стиль, делегированные обработчики) ---
    type ListType = 'bullet' | 'number' | 'checkbox';
    const LIST_PLACEHOLDER = 'Новый пункт…';

    function listTemplateHtml(type: ListType = 'bullet'): string {
        return `<div class="list-template is-${type}" data-list-type="${type}" contenteditable="false">
            <div class="list-type-bar" contenteditable="false">
                <button type="button" class="list-type-btn${type === 'bullet' ? ' is-active' : ''}" data-type="bullet" title="${T('Маркеры', 'Bullets')}" contenteditable="false">•</button>
                <button type="button" class="list-type-btn${type === 'number' ? ' is-active' : ''}" data-type="number" title="${T('Нумерация', 'Numbered')}" contenteditable="false">1.</button>
                <button type="button" class="list-type-btn${type === 'checkbox' ? ' is-active' : ''}" data-type="checkbox" title="${T('Чекбоксы', 'Checkboxes')}" contenteditable="false">☐</button>
            </div>
            <div class="list-rows" contenteditable="false"></div>
            <button type="button" class="list-add-btn" contenteditable="false">${T('Добавить строку', 'Add item')}</button>
        </div>`;
    }

    function makeListRow(text = '', done = false): HTMLElement {
        const w = document.createElement('div');
        w.className = 'list-row-wrapper' + (done ? ' is-done' : '');
        w.setAttribute('contenteditable', 'false');
        w.innerHTML = `
            <span class="list-marker" contenteditable="false"><button type="button" class="list-cb" aria-label="${T('Отметить', 'Toggle')}" contenteditable="false"></button></span>
            <div class="list-editable" contenteditable="true" spellcheck="false" data-placeholder="${LIST_PLACEHOLDER}"></div>
            <button type="button" class="list-del" aria-label="${T('Удалить строку', 'Delete row')}" contenteditable="false">×</button>`;
        (w.querySelector('.list-editable') as HTMLElement).textContent = text;
        return w;
    }

    function listPlaceCaretEnd(el: HTMLElement | null): void {
        if (!el) return;
        const r = document.createRange(); r.selectNodeContents(el); r.collapse(false);
        const s = window.getSelection(); s?.removeAllRanges(); s?.addRange(r);
    }
    function listCaretAtStart(el: HTMLElement): boolean {
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0) return true;
        const r = sel.getRangeAt(0);
        const pre = r.cloneRange(); pre.selectNodeContents(el); pre.setEnd(r.startContainer, r.startOffset);
        return pre.toString().length === 0;
    }
    const listAutoSave = () => { if (editorBridge && editorBridge.triggerAutoSave) editorBridge.triggerAutoSave(); };
    // --- Простая логика Списка дел (Contenteditable) ---
    document.addEventListener('click', (e) => {
        const target = e.target as HTMLElement;

        // 1. Переключатель типа списка
        const typeBtn = target.closest('.checklist-type-btn') as HTMLElement | null;
        if (typeBtn) {
            const wrap = typeBtn.closest('.checklist-template-wrap') as HTMLElement | null;
            if (!wrap) return;
            
            wrap.dataset.listType = typeBtn.dataset.type || 'bullet';
            wrap.querySelectorAll('.checklist-type-btn').forEach(btn => {
                (btn as HTMLElement).classList.toggle('active', btn === typeBtn);
            });
            
            if (typeof editorBridge !== 'undefined' && editorBridge && editorBridge.triggerAutoSave) {
                editorBridge.triggerAutoSave();
            }
            return;
        }

        /// 2. Добавление новой строки
        const addBtn = target.closest('.checklist-add-row') as HTMLElement | null;
        if (addBtn) {
            const wrap = addBtn.closest('.checklist-template-wrap') as HTMLElement | null;
            if (!wrap) return;
            
            const rowsContainer = wrap.querySelector('.checklist-rows');
            if (!rowsContainer) return;

            // Создаём ОБЁРТКУ (flex-контейнер)
            const rowWrapper = document.createElement('div');
            rowWrapper.className = 'checklist-row-wrapper';
            
            // Создаем contenteditable строку
            const newRow = document.createElement('div');
            newRow.className = 'checklist-editable-row';
            newRow.contentEditable = 'true';
            newRow.dataset.placeholder = 'Введите текст...';
            
            // Создаем крестик ОТДЕЛЬНО (не внутри newRow!)
            const deleteBtn = document.createElement('button');
            deleteBtn.className = 'checklist-delete-row';
            deleteBtn.innerHTML = '✕';
            deleteBtn.title = 'Удалить строку';
            deleteBtn.type = 'button'; // Важно! Чтобы не сабмитил формы
            deleteBtn.addEventListener('mousedown', (e) => {
                e.preventDefault(); // Предотвращаем потерю фокуса
            });
            deleteBtn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                rowWrapper.remove(); // Удаляем всю обёртку
                if (typeof editorBridge !== 'undefined' && editorBridge && editorBridge.triggerAutoSave) {
                    editorBridge.triggerAutoSave();
                }
            });
            
            // Собираем: обёртка → (строка + крестик)
            rowWrapper.appendChild(newRow);
            rowWrapper.appendChild(deleteBtn);
            rowsContainer.appendChild(rowWrapper);
            
            // Фокус на строку
            setTimeout(() => {
                newRow.focus();
            }, 50);
            
            // Автосохранение при вводе
            newRow.addEventListener('input', () => {
                if (typeof editorBridge !== 'undefined' && editorBridge && editorBridge.triggerAutoSave) {
                    editorBridge.triggerAutoSave();
                }
            });
            
            // Удаление пустой строки при потере фокуса
            newRow.addEventListener('blur', () => {
                if (newRow.textContent.trim() === '') {
                    rowWrapper.remove();
                }
                if (typeof editorBridge !== 'undefined' && editorBridge && editorBridge.saveCurrentNoteIfOpen) {
                    editorBridge.saveCurrentNoteIfOpen();
                }
            });
            
            // Enter создаёт новую строку
            newRow.addEventListener('keydown', (ev) => {
                if (ev.key === 'Enter') {
                    ev.preventDefault();
                    newRow.blur();
                    setTimeout(() => addBtn.click(), 50);
                }
            });
            
            return;
        }
    });
        // ================= ДЕЛЕГАТЫ ШАБЛОНА "СПИСОК" (.list-*) =================
    // Работают и для вновь созданных, и для загруженных из HTML строк.

    // Не даём кнопкам списка уводить фокус из editable (иначе пустая строка
    // удалялась бы по blur в момент клика -> "повторный клик схлопывал строку").
    document.addEventListener('mousedown', (e) => {
        const t = e.target as HTMLElement;
        if (t.closest('.list-add-btn, .list-type-btn, .list-cb, .list-del')) e.preventDefault();
    });

    document.addEventListener('click', (e) => {
        const target = e.target as HTMLElement;

        // 1) переключатель типа списка
        const tb = target.closest('.list-type-btn') as HTMLElement | null;
        if (tb) {
            const tpl = tb.closest('.list-template') as HTMLElement | null; if (!tpl) return;
            const t = (tb.dataset.type || 'bullet') as ListType;
            tpl.classList.remove('is-bullet', 'is-number', 'is-checkbox');
            tpl.classList.add('is-' + t);
            tpl.dataset.listType = t;
            tpl.querySelectorAll('.list-type-btn').forEach(b => (b as HTMLElement).classList.toggle('is-active', b === tb));
            listAutoSave();
            return;
        }

        // 2) чекбокс
        const cb = target.closest('.list-cb') as HTMLElement | null;
        if (cb) {
            const wrap = cb.closest('.list-row-wrapper'); if (!wrap) return;
            wrap.classList.toggle('is-done');
            cb.setAttribute('aria-checked', String(wrap.classList.contains('is-done')));
            listAutoSave();
            return;
        }

        // 3) удаление строки (крестик)
        const del = target.closest('.list-del') as HTMLElement | null;
        if (del) {
            const wrap = del.closest('.list-row-wrapper'); const tpl = del.closest('.list-template'); if (!wrap || !tpl) return;
            const rows = tpl.querySelector('.list-rows');
            const prev = wrap.previousElementSibling?.querySelector('.list-editable') as HTMLElement | null;
            wrap.remove();
            if (prev) { prev.focus(); listPlaceCaretEnd(prev); }
            else { const l = rows?.lastElementChild?.querySelector('.list-editable') as HTMLElement | null; if (l) { l.focus(); listPlaceCaretEnd(l); } }
            listAutoSave();
            return;
        }

        // 4) "+ Добавить строку" = чистый appendChild, БЕЗ перерисовки контейнера.
        //    Именно поэтому введённый в предыдущую строку текст НЕ теряется.
        const addBtn = target.closest('.list-add-btn') as HTMLElement | null;
        if (addBtn) {
            const tpl = addBtn.closest('.list-template'); if (!tpl) return;
            const rows = tpl.querySelector('.list-rows'); if (!rows) return;
            const w = makeListRow();
            rows.appendChild(w);
            (w.querySelector('.list-editable') as HTMLElement).focus();
            listAutoSave();
            return;
        }
    });

    // Enter -> строка ниже; Backspace в начале пустой -> удалить строку
    document.addEventListener('keydown', (e) => {
        const ed = (e.target as HTMLElement).closest?.('.list-editable') as HTMLElement | null;
        if (!ed) return;
        const wrap = ed.closest('.list-row-wrapper'); const tpl = ed.closest('.list-template');
        if (!wrap || !tpl) return;
        const rows = tpl.querySelector('.list-rows');

        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            const nw = makeListRow();
            wrap.after(nw);
            (nw.querySelector('.list-editable') as HTMLElement).focus();
            listAutoSave();
        } else if (e.key === 'Backspace' && (ed.textContent || '') === '' && listCaretAtStart(ed)) {
            e.preventDefault();
            if (rows && rows.children.length <= 1) return;            // последнюю не удаляем
            const prev = wrap.previousElementSibling?.querySelector('.list-editable') as HTMLElement | null;
            wrap.remove();
            if (prev) { prev.focus(); listPlaceCaretEnd(prev); }
            listAutoSave();
        }
    });

    // Пустую строку чистим по уходу фокуса НАРУЖУ списка.
    // Guard relatedTarget: при переходе фокуса внутри списка (на кнопку "+",
    // на другую строку, на маркер) НЕ удаляем -> несколько пустых накапливаются,
    // как и ожидал пользователь.
    document.addEventListener('focusout', (e) => {
        const ed = (e.target as HTMLElement).closest?.('.list-editable') as HTMLElement | null;
        if (!ed) return;
        const tpl = ed.closest('.list-template'); const wrap = ed.closest('.list-row-wrapper');
        if (!tpl || !wrap) return;
        if ((ed.textContent || '').trim() !== '') return;              // непустую не трогаем
        const rows = tpl.querySelector('.list-rows');
        if (rows && rows.children.length <= 1) { ed.textContent = ''; return; } // последнюю не удаляем
        const next = e.relatedTarget as Node | null;
        if (next && tpl.contains(next)) return;                        // фокус остался внутри списка
        wrap.remove();                                                 // ушли наружу -> чистим мусор
        listAutoSave();
    });
    let selectedCatIcon = '📁';
    let selectedIcon = '📄';
    let creatingCategoryParent: string | null = null;
    let editTarget: { type: string; id: number | string } | null = null;

    function openCategoryModal(parentId: string | null = null) {
        creatingCategoryParent = parentId;
        catModalName.value = ''; selectedCatIcon = '📁';
        catModalTitle.textContent = parentId ? `Создать подпапку` : 'Создать новую категорию';
        buildIconPicker(catIconPicker, '📁', (icon) => { selectedCatIcon = icon; });
        catModal.classList.remove('hidden');
    }
    closeCatModal.onclick = () => catModal.classList.add('hidden');
    addRootBtn.onclick = () => openCategoryModal(null);
    if (createFolderBtn) createFolderBtn.onclick = () => {
        const currentNav = navHistory[navHistory.length - 1];
        openCategoryModal(currentNav === 'Все' ? null : currentNav);
    };
    catForm.onsubmit = async (e) => {
        e.preventDefault();
        const name = catModalName.value.trim();
        if (!name) return;
        getData().categories.push({ id: 'cat_' + Date.now(), name: name, icon: selectedCatIcon, parentId: creatingCategoryParent });
        await saveNotes();
        catModal.classList.add('hidden');
        renderCategories('Все');
        navigateTo(getData().categories[getData().categories.length - 1].id);
    };

    function openNoteModal() {
        noteForm.reset(); noteModalTitle.value = ''; selectedIcon = '📄';
        fillCategorySelect(noteModalCategory, 'system_uncategorized');
        buildIconPicker(noteIconPicker, '📄', (icon) => { selectedIcon = icon; });

        // --- Селект шаблонов: создаём один раз, заполняем каждый раз ---
        if (!templateWrap) {
            templateWrap = document.createElement('div');
            templateWrap.className = 'form-group';
            templateWrap.innerHTML = `<label>${T('Шаблон', 'Template')}</label>`;
            templateSelect = document.createElement('select');
            templateSelect.id = 'noteTemplateSelect';
            templateSelect.className = 'sort-select';
            templateSelect.style.width = '100%';
            templateWrap.appendChild(templateSelect);
            const submitBtn = noteForm.querySelector('button[type="submit"]') as HTMLElement | null;
            if (submitBtn) noteForm.insertBefore(templateWrap, submitBtn);
            else noteForm.appendChild(templateWrap);
        } else {
            const label = templateWrap.querySelector('label');
            if (label) label.textContent = T('Шаблон', 'Template');
        }

        // Заполняем селект: встроенные + пользовательские из папки «Шаблоны»
        const data = getData();
        const userTpls = data.notes
            .filter(n => !n.deleted && n.categoryId === 'system_templates')
            .map(n => `<option value="${escapeAttr(n.id)}">👤 ${escapeHtml(n.title || '')}</option>`)
            .join('');
        if (templateSelect) {
                        templateSelect.innerHTML =
                `<option value="">${T('Без шаблона', 'No template')}</option>` +
                `<option value="__tpl_note">📄 ${T('Записка', 'Quick Note')}</option>` +
                `<option value="__tpl_table">📋 ${T('Таблица', 'Table')}</option>` +
                `<option value="__tpl_list">📃 ${T('Список', 'List')}</option>` +   // <-- НОВОЕ
                userTpls;
            templateSelect.value = '';
        }

        noteModal.classList.remove('hidden');
    }    closeNoteModal.onclick = () => noteModal.classList.add('hidden');
    createNoteBtn.onclick = () => openNoteModal();
    noteForm.onsubmit = async (e) => {
        e.preventDefault();
        const title = noteModalTitle.value.trim();
        if (!title) return;
        const catId = noteModalCategory.value || 'system_uncategorized';
        const colorEl = document.querySelector('#noteColorPicker input[name="noteColor"]:checked') as HTMLInputElement | null;
        const color = colorEl ? colorEl.value : '#ccc';

        // --- Выбор содержимого из шаблона ---
        const tplId = templateSelect ? templateSelect.value : '';
        let content = 'Напишите что-нибудь...';
        let icon = selectedIcon;
        if (tplId === '__tpl_note') {
            content = `<p><b>${T('Тема:', 'Topic:')}</b> </p><p><b>${T('Дата:', 'Date:')}</b> </p><p>${T('Здесь ваш текст…', 'Your text here…')}</p>`;
            icon = '📄';
        } else if (tplId === '__tpl_table') {
            content = tableTemplateHtml();
            icon = '📋';
        } else if (tplId === '__tpl_list') {                 // <-- НОВОЕ
            content = listTemplateHtml();
            icon = '📃';
        } else if (tplId) {
            const userTpl = getData().notes.find(n => String(n.id) === tplId);
            if (userTpl) {
                content = userTpl.content;
                icon = userTpl.icon || selectedIcon;
            }
        }

        getData().notes.push({ id: Date.now(), title: title, content, categoryId: catId, icon, color });
        await saveNotes();
        noteModal.classList.add('hidden');
        const currentNav = navHistory[navHistory.length - 1];
        openCategory(currentNav, true);
        openNoteEditor(getData().notes[getData().notes.length - 1].id);
    };

    // ==========================================
    // МОДАЛКА РЕДАКТИРОВАНИЯ (заметка и папка)
    // ==========================================
    function collectDescendants(id: string): string[] {
        const out: string[] = [];
        const visited = new Set<string>([id]);
        const walk = (pid: string) => {
            getData().categories
                .filter(c => c.parentId === pid)
                .forEach(c => {
                    if (visited.has(c.id)) return; // защита от циклов в иерархии
                    visited.add(c.id);
                    out.push(c.id);
                    walk(c.id);
                });
        };
        walk(id);
        return out;
    }    function fillCategorySelect(select: HTMLSelectElement, selectedValue: string, excludeIds?: string[]) {
        select.innerHTML = '';
        if (excludeIds) {
            const root = document.createElement('option');
            root.value = ''; root.textContent = '📂 Корень (без родителя)';
            select.appendChild(root);
        }
        const seen = new Set<string>();
        const MAX_DEPTH = 30; // жёсткий предохранитель от бесконечной рекурсии
        const addLevel = (parentId: string | null, depth: number) => {
            if (depth > MAX_DEPTH) return;
            getData().categories.filter(c => (c.parentId || null) === parentId).forEach(c => {
                if (seen.has(c.id)) return;
                seen.add(c.id);
                if (excludeIds && excludeIds.includes(c.id)) return;
                if (c.id === 'system_templates') return;
                const opt = document.createElement('option');
                opt.value = c.id;
                opt.textContent = '— '.repeat(depth) + (c.icon || '') + ' ' + c.name;
                select.appendChild(opt);
                addLevel(c.id, depth + 1);
            });
        };
        addLevel(null, 0);
        if (selectedValue) select.value = selectedValue;
    }    function openEditModal(type: string, id: number | string) {
        editTarget = { type: type, id: id };
        let item: Category | Note | undefined; let isNote = false;
        if (type === 'category') {
            item = getData().categories.find(c => c.id === id);
            editModalTitle.textContent = 'Редактировать папку';
            editColorGroup.style.display = 'none';
        } else {
            item = getData().notes.find(n => n.id === id);
            editModalTitle.textContent = 'Редактировать заметку';
            editColorGroup.style.display = 'block';
            isNote = true;
        }
        if (!item) return;
        if (isNote) {
            document.getElementById('editCategoryLabel')!.textContent = 'Папка';
            fillCategorySelect(document.getElementById('editCategorySelect') as HTMLSelectElement, (item as Note).categoryId || 'system_uncategorized');
        } else {
            document.getElementById('editCategoryLabel')!.textContent = 'Родительская папка';
            fillCategorySelect(document.getElementById('editCategorySelect') as HTMLSelectElement, (item as Category).parentId || '', [(item as Category).id, ...collectDescendants((item as Category).id)]);
        }
        editModalName.value = isNote ? (item as Note).title : (item as Category).name;
        const currentIcon = item.icon || (isNote ? '📄' : '📁');
        buildIconPicker(editIconPicker, currentIcon, () => {});
        if (isNote) {
            const currentColor = (item as Note).color || '#3498db';
            editColorPicker.querySelectorAll<HTMLInputElement>('input[name="editColor"]').forEach(r => { if (r.value === currentColor) r.checked = true; });
        }
        editModal.classList.remove('hidden');
    }
    closeEditModal.onclick = () => editModal.classList.add('hidden');
    editForm.onsubmit = async (e) => {
        e.preventDefault();
        const name = editModalName.value.trim();
        if (!name || !editTarget) return;
        const activeIconEl = editIconPicker.querySelector('.icon-option.active');
        const defaultIcon = editTarget.type === 'category' ? '📁' : '📄';
        const icon = activeIconEl ? activeIconEl.textContent : defaultIcon;
        if (editTarget.type === 'category') {
            const cat = getData().categories.find(c => c.id === editTarget!.id);
            if (cat) { cat.name = name; cat.icon = icon; cat.parentId = (document.getElementById('editCategorySelect') as HTMLSelectElement).value || null; track('rename_folder'); }
        } else {
            const note = getData().notes.find(n => n.id === editTarget!.id);
            if (note) {
                note.title = name; note.icon = icon;
                note.categoryId = (document.getElementById('editCategorySelect') as HTMLSelectElement).value || 'system_uncategorized';
                const colorEl = editColorPicker.querySelector<HTMLInputElement>('input[name="editColor"]:checked');
                if (colorEl) note.color = colorEl.value;
            }
        }
        await saveNotes();
        editModal.classList.add('hidden');
        const currentNav = navHistory[navHistory.length - 1];
        openCategory(currentNav, true);
    };

    document.getElementById('editDeleteBtn')!.onclick = async () => {
        if (!editTarget) return;
        if (editTarget.type === 'note') {
            if (!(await confirmDialog('Переместить заметку в корзину?'))) return;
            const note = getData().notes.find(n => n.id === editTarget!.id);
            const oldCat = note ? note.categoryId : null;
            moveToTrash(Number(editTarget.id));
            checkEmptyFolder(oldCat);
            await saveNotes();
            editModal.classList.add('hidden');
            if (getEditingId() === editTarget.id) closeEditor();
            refreshNotesView(true);
        }
        else {
            const cat = getData().categories.find(c => c.id === editTarget!.id);
            if (!cat) return;
            if (!(await confirmDialog(`Удалить папку "${cat.name}"? Заметки из неё попадут в корзину.`))) return;
            const idsToRemove = [cat.id, ...collectDescendants(cat.id)];
            getData().notes.forEach(n => { if (idsToRemove.includes(n.categoryId) && !n.deleted) { n.deleted = true; n.trashFrom = n.categoryId; } });
            getData().categories = getData().categories.filter(c => !idsToRemove.includes(c.id));
            await saveNotes();
            editModal.classList.add('hidden');
            goRoot();
        }
    };

    return {
        onTabNotes, refreshNotesView, showInitialView, goRoot,
        navigateTo, openCategory, performSearch, closeSearch, renderCategories,
        openCategoryModal, openNoteModal, openEditModal
    };
}