import { initFinanceDashboard } from './js/features/finance-dashboard';
import { getNavPills } from './js/navigation';
import { sameTaskId } from './js/features/task-utils';
document.addEventListener('DOMContentLoaded', () => {
    // ==========================================
    // 0. ELECTRON DETECTION & API BRIDGE
    // ==========================================
    const isElectron = navigator.userAgent.toLowerCase().indexOf(' electron/') > -1;

    const api = {
        getNotes: async () => isElectron ? window.electronAPI.getNotes() : fetch('/api/notes').then(r => r.json()),
        saveNotes: async (d) => isElectron ? window.electronAPI.saveNotes(d) : fetch('/api/notes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(d) }),
        getTasks: async () => isElectron ? window.electronAPI.getTasks() : fetch('/api/tasks').then(r => r.json()),
        saveTasks: async (d) => isElectron ? window.electronAPI.saveTasks(d) : fetch('/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(d) }),
        uploadImage: async () => isElectron ? window.electronAPI.uploadImage() : null,
        processDroppedFile: async (p) => isElectron ? window.electronAPI.processDroppedFile(p) : null,
        saveImageBuffer: async (b, ext) => isElectron ? window.electronAPI.saveImageBuffer(b, ext) : null,
        exportData: async () => isElectron ? window.electronAPI.exportData() : null,
        importData: async () => isElectron ? window.electronAPI.importData() : null
    };

    if (isElectron && window.electronAPI) {
        window.electronAPI.registerShortcuts();
        window.electronAPI.onShortcut('shortcut-new-note', () => {
            const auth = document.getElementById('authScreen');
            if (auth && !auth.classList.contains('hidden')) return;
            if (!noteModal.classList.contains('hidden')) return;
            openNoteModal();
        });
        window.electronAPI.onShortcut('shortcut-save', () => {
            editorBridge.saveCurrentNoteIfOpen();
        });
        window.electronAPI.onShortcut('shortcut-search', () => globalSearch.focus());

        // Ответ на выбор пункта в контекстном меню
        window.electronAPI.onContextMenuAction(async (action, id) => {
            switch (action) {
                case 'open-note': openNoteEditor(id); break;
                case 'export-md': {
                    const src = data.notes.find(n => n.id === id);
                    if (src && window.mdExport) {
                        const md = window.mdExport.noteToMarkdown(src, data.categories);
                        const res = await window.electronAPI.saveMarkdown(src.title, md);
                        if (res && res.ok) showToast('Markdown экспортирован ✅');
                    }
                    break;
                }
                case 'edit-note': notesBridge.openEditModal('note', id); break;
                case 'toggle-pin': {
                    const note = data.notes.find(n => n.id === id);
                    if (note) {
                        note.pinned = !note.pinned;
                        await saveNotesToServer();
                        notesBridge.refreshNotesView(false);                    }
                    break;
                }
                case 'delete-note': {
                    if (await confirmDialog('Переместить эту заметку в корзину?')) {
                        const oldCat = (data.notes.find(n => n.id === id) || {}).categoryId;
                        moveToTrash(id);
                        checkEmptyFolder(oldCat);
                        await saveNotesToServer();
                        closeEditor();
                        notesBridge.refreshNotesView(true);
                    }
                    break;
                }
                case 'duplicate-note': {
                    const src = data.notes.find(n => n.id === id);
                    if (src) {
                        const newId = crypto.randomUUID();
                        data.notes.push({ ...src, id: newId, title: src.title + ' (копия)', pinned: false });
                        await saveNotesToServer();
                        notesBridge.refreshNotesView(false);
                    }
                    break;
                }
                case 'open-task': openTaskView(id); break;
                case 'copy-task': openTaskCopyModal(id); break;
                case 'delete-task': {
                    if (await confirmDialog('Удалить эту задачу?')) {
                        setTasks(getTasks().filter(t => !sameTaskId(t.id, id)));
                        await saveTasksToServer();
                        renderCalendar();
                    }
                    break;
                }
                case 'navigate': window.navigateTo(id); break;
                case 'create-subfolder': notesBridge.openCategoryModal(id); break;
                case 'edit-category': notesBridge.openEditModal('category', id); break;
                case 'delete-category': {
                    const cat = data.categories.find(c => c.id === id);
                    if (!cat) break;
                    const subCats = data.categories.filter(c => c.parentId === id);
                    if (await confirmDialog(`Удалить папку "${cat.name}"? Заметки из неё попадут в корзину.`)) {
                        const idsToRemove = [id, ...subCats.map(s => s.id)];
                        data.notes.forEach(n => { if (idsToRemove.includes(n.categoryId) && !n.deleted) { n.deleted = true; n.trashFrom = n.categoryId; } });
                        data.categories = data.categories.filter(c => !idsToRemove.includes(c.id));
                        await saveNotesToServer();
                        notesBridge.goRoot();
                    }
                    break;
                }
            }
        });
    }
    // --- СОБИРАТЕЛЬ ЛОГОВ ДЛЯ БАГ-РЕПОРТОВ ---
    window.__monolithLogs = [];
    function pushLog(line) {
        window.__monolithLogs.push(`[${new Date().toLocaleTimeString('ru-RU')}] ${line}`);
        if (window.__monolithLogs.length > 200) window.__monolithLogs.shift();
    }
    const origConsoleError = console.error.bind(console);
    console.error = function (...args) {
        pushLog('ERROR: ' + args.map(a => { try { return typeof a === 'string' ? a : JSON.stringify(a); } catch (e) { return String(a); } }).join(' '));
        origConsoleError(...args);
    };
    window.addEventListener('error', (e) => pushLog('WINDOW ERROR: ' + e.message + ' (' + (e.filename || '') + ':' + e.lineno + ')'));
    window.addEventListener('unhandledrejection', (e) => pushLog('UNHANDLED REJECTION: ' + String(e.reason)));

    // ==========================================
    // 1. ВРЕМЯ И ТЕМА
    // ==========================================
    function updateClock() {
        const now = new Date();
        document.getElementById('currentTime').textContent = now.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
        document.getElementById('currentDate').textContent = now.toLocaleDateString('ru-RU');
    }
    updateClock();
    syncPageChrome('home');
    setInterval(updateClock, 1000);
    // --- СКРЫТИЕ БОКОВОЙ ПАНЕЛИ ---
    const sidebar = document.querySelector('.sidebar');
    const mainLayout = document.querySelector('.main-layout');
    const toggleSidebarBtn = document.getElementById('toggleSidebarBtn');

    function syncSidebarBtn() {
        if (!toggleSidebarBtn) return;
        const isHidden = sidebar.classList.contains('sidebar-hidden');
        toggleSidebarBtn.textContent = isHidden ? '▶' : '◀';
        toggleSidebarBtn.title = isHidden ? 'Показать боковую панель' : 'Скрыть боковую панель';
    }

    // Восстанавливаем состояние из localStorage
    if (localStorage.getItem('monolith_sidebar_hidden') === '1') {
        sidebar.classList.add('sidebar-hidden');
        mainLayout.classList.add('sidebar-collapsed');
    }
    syncSidebarBtn();

    toggleSidebarBtn?.addEventListener('click', () => {
        const isHidden = sidebar.classList.toggle('sidebar-hidden');
        mainLayout.classList.toggle('sidebar-collapsed', isHidden);
        localStorage.setItem('monolith_sidebar_hidden', isHidden ? '1' : '0');
        syncSidebarBtn();
    });
        // Поиск из свёрнутой панели: раскрываем и ставим фокус
    const collapsedSearchBtn = document.getElementById('collapsedSearchBtn');
    collapsedSearchBtn?.addEventListener('click', () => {
        sidebar.classList.remove('sidebar-hidden');
        mainLayout.classList.remove('sidebar-collapsed');
        localStorage.setItem('monolith_sidebar_hidden', '0');
        syncSidebarBtn();
        setTimeout(() => { const gs = document.getElementById('globalSearch'); if (gs) gs.focus(); }, 250);
    });
    // Инициализация темы
    const savedTheme = localStorage.getItem('monolithTheme') || 'terracotta';
    document.documentElement.setAttribute('data-theme', savedTheme);
    // Оставляем класс dark-theme для нативных элементов (скроллбары, color-scheme)
    if (savedTheme === 'minimalistic-dark') {
        document.body.classList.add('dark-theme');
    } else {
        document.body.classList.remove('dark-theme');
    }
    // --- СЕЗОННЫЙ ЛОГОТИП (🎂 9 авг, 🎃 31 окт, 🎄 31 дек) ---
    function applySeasonalLogo() {
        const now = new Date();
        const sp = [{ m: 7, d: 9, i: '🎂' }, { m: 9, d: 31, i: '🎃' }, { m: 11, d: 31, i: '🎄' }];
        let icon = '⬛';
        for (const s of sp) {
            for (const y of [now.getFullYear() - 1, now.getFullYear(), now.getFullYear() + 1]) {
                const diff = Math.round((now - new Date(y, s.m, s.d)) / 86400000);
                if (diff >= -7 && diff <= 7) icon = s.i;
            }
        }
        document.querySelectorAll('.app-logo-icon').forEach(el => el.textContent = icon);
    }
    applySeasonalLogo();
    // MONOLITH 2.0: клик по логотипу — на Главный экран
    document.querySelector('.top-bar-left h1')?.addEventListener('click', () => {
        navigateToTab('home');
    });
    // --- ЭКСПОРТ / ИМПОРТ ДАННЫХ ---
    document.getElementById('exportDataBtn')?.addEventListener('click', async () => {
        try {
            const res = await api.exportData();
            if (res && res.ok) { showToast('Данные экспортированы в файл ✅'); track('export_clicked'); }
            else if (res && !res.canceled) { showToast('Не удалось экспортировать данные ❌', true); }
        } catch (e) {
            showToast('Не удалось экспортировать данные ❌', true);
        }
    });
    document.getElementById('importDataBtn')?.addEventListener('click', async () => {
        if (!(await confirmDialog('Импорт ЗАМЕНИТ текущие данные данными из файла резервной копии. Продолжить?'))) return;
        try {
            const res = await api.importData();
            if (res && res.ok) {
                showToast('Данные импортированы ✅');
                isDataLoaded = false;
                loadData();
            } else if (res && res.error === 'not-monolith') {
                showToast('Выбранный файл не является резервной копией Monolith ❌', true);
            } else if (res && !res.canceled) {
                showToast('Не удалось импортировать данные ❌', true);
            }
        } catch (e) {
            showToast('Не удалось импортировать данные ❌', true);
        }
    });

    // ==========================================
    // 2. ПЕРЕКЛЮЧЕНИЕ ВКЛАДОК
    // ==========================================
    const topNavPills = getNavPills();
    const workHome = document.getElementById('work-home');
    const workNotes = document.getElementById('work-notes');
    const workCalendar = document.getElementById('work-calendar');
    const workBoard = document.getElementById('work-board');
    const workExtensions = document.getElementById('work-extensions');
    const workFinance = document.getElementById('work-finance');
    const workLearning = document.getElementById('work-learning');

    // Контроллер вкладки «Обучение» создаётся один раз; монтируется только при открытии вкладки.
    var learningBridge = null;
    try {
        learningBridge = window.__initLearning ? window.__initLearning() : null;
    } catch (e) {
        console.error('Ошибка инициализации модуля обучения:', e);
    }
    window.learningBridge = learningBridge;

    // MONOLITH 2.0: на Главной/Задачах/Финансах нет сайдбара и кнопок экспорта/импорта
    function syncPageChrome(tab) {
        const isBare = tab === 'home' || tab === 'calendar' || tab === 'finance' || tab === 'board' || tab === 'learning';
        document.body.classList.toggle('bare-page', isBare);
        document.body.classList.toggle('home-active', tab === 'home');
        ['exportDataBtn', 'exportMdAllBtn', 'importDataBtn'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.classList.toggle('hidden', isBare);
        });
    }
    function showWorkView(tab) {
        syncPageChrome(tab);
        if (workHome) workHome.classList.toggle('hidden', tab !== 'home');
        if (workNotes) workNotes.classList.toggle('hidden', tab !== 'notes');
        if (workCalendar) workCalendar.classList.toggle('hidden', tab !== 'calendar');
        if (workBoard) workBoard.classList.toggle('hidden', tab !== 'board');
        if (workExtensions) workExtensions.classList.toggle('hidden', tab !== 'extensions');
        if (workFinance) workFinance.classList.toggle('hidden', tab !== 'finance');
        if (workLearning) workLearning.classList.toggle('hidden', tab !== 'learning');
    }

    // Единая точка переключения вкладок для верхней навигации и внутренних переходов.
    function activateTab(tab) {
        if (!tab) return;
        topNavPills.forEach(b => b.classList.toggle('active', b.getAttribute('data-nav') === tab));
        showWorkView(tab);

        if (tab !== 'learning' && learningBridge) learningBridge.unmount();

        if (tab === 'notes' && typeof notesBridge !== 'undefined' && notesBridge) {
            notesBridge.onTabNotes();
        } else if (tab === 'calendar') {
            syncKanbanTasks();
            renderCalendar();
        } else if (tab === 'board' && typeof boardBridge !== 'undefined' && boardBridge) {
            boardBridge.onTabBoard();
        } else if (tab === 'finance' && window.financeBridge) {
            window.financeBridge.onTabFinance();
        } else if (tab === 'learning' && learningBridge) {
            learningBridge.mount();
        }
    }

    // Единый helper переходов: логотип, ярлыки, верхние пилюли, wiki-ссылки, доски и обучение.
    function navigateToTab(tab) {
        if (!tab) return false;
        activateTab(tab);
        return true;
    }

    // MONOLITH 2.0: PNG-иконки ярлыков (src/assets/home/*.png)
    document.querySelectorAll('.home-shortcut').forEach(el => {
        const ico = el.querySelector('.hs-ico');
        if (!ico) return;
        const img = new Image();
        img.src = 'assets/home/' + el.dataset.goto + '.png';
        img.alt = '';
        img.className = 'hs-img';
        img.onload = () => { ico.textContent = ''; ico.appendChild(img); };
    });
    document.querySelectorAll('.home-shortcut').forEach(el => {
        el.addEventListener('click', () => {
            navigateToTab(el.dataset.goto);
        });
    });

    // Верхние iOS-пилюли — фактическая разметка .nav-pill[data-nav].
    topNavPills.forEach(btn => {
        btn.addEventListener('click', () => {
            const tab = btn.getAttribute('data-nav');
            if (tab) navigateToTab(tab);
        });
    });

    // ==========================================
    // 3. ГЛОБАЛЬНЫЕ ПЕРЕМЕННЫЕ
    // ==========================================
    // Только то, что реально используется в app.js:
    const globalSearch = document.getElementById('globalSearch');     // шорткат поиска
    const noteModal = document.getElementById('noteModal');            // шорткат новой заметки
    const promptModal = document.getElementById('promptModal');        // обработка Esc

    let data = store.get().data;
    let isDataLoaded = false;
    let loadDataInFlight = false;
    let loadDataPromise = null;

    // --- A3a: задачи живут в store, доступ только через помощницы ---
    function getTasks() { return store.get().tasks; }
    function setTasks(arr) { store.set({ tasks: arr }); }

    // --- МОДУЛЬ КАЛЕНДАРЯ (шаг A2) ---
    var renderCalendar, openTaskView, openTaskCopyModal;
    var calBridge = window.__initCalendar({
        getTasks: getTasks,
        setTasks: setTasks,
        saveTasks: saveTasksToServer,
        isElectron: isElectron,
        track: track
    });
    renderCalendar = calBridge.renderCalendar;
    openTaskView = calBridge.openTaskView;
    openTaskCopyModal = calBridge.openTaskCopyModal;

    // --- ГЛАВНЫЙ ЭКРАН: задачи на сегодня ---
    function renderHomeTasks() {
        const box = document.getElementById('homeTasksList');
        if (!box) return;
        const now = new Date();
        const today = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
        const list = getTasks().filter(t => t.date === today)
            .sort((a, b) => String(a.start || '').localeCompare(String(b.start || '')));
        box.innerHTML = '';
        if (!list.length) {
            box.innerHTML = '<p class="home-empty">На сегодня задач нет.</p>';
            return;
        }
        list.forEach(t => {
            const row = document.createElement('div');
            row.className = 'home-task-row' + (t.done ? ' done' : '');
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = !!t.done;
            cb.addEventListener('change', async () => {
                t.done = cb.checked;
                await saveTasksToServer();
                renderHomeTasks();
                renderCalendar();
            });
            const time = document.createElement('span');
            time.className = 'ht-time';
            time.textContent = t.start || '—';
            const title = document.createElement('span');
            title.className = 'ht-title';
            title.textContent = t.title;
            title.addEventListener('click', () => openTaskView(t.id));
            row.appendChild(cb); row.appendChild(time); row.appendChild(title);
            box.appendChild(row);
        });
    }
    store.subscribe(() => renderHomeTasks());

    // --- МОДУЛЬ РЕДАКТОРА (шаг A5) ---
    var editorBridge = window.__initEditor({
        saveNotes: saveNotesToServer,
        moveToTrash: moveToTrash,
        checkEmptyFolder: checkEmptyFolder,
        openEditModal: function (type, id) { notesBridge.openEditModal(type, id); },
        reopenCurrentFolder: function () { notesBridge.refreshNotesView(true); },
        track: track,
        api: api,
        isElectron: isElectron
    });
    var openNoteEditor = editorBridge.openNoteEditor;
    var closeEditor = editorBridge.closeEditor;
    function getCurrentEditingId() { return editorBridge.getEditingId(); }

    // --- МОДУЛЬ ПОИСКА ПО ЗАМЕТКЕ ---
    var noteSearchBridge = window.__initNoteSearch({
        triggerAutoSave: editorBridge.triggerAutoSave
    });
    document.getElementById('noteSearchBtn')?.addEventListener('click', () => {
        noteSearchBridge.openSearch();
    });

    // --- МОДУЛЬ БЫСТРОЙ ЗАМЕТКИ (Ctrl+Alt+N) ---
    var quickNoteBridge = window.__initQuickNote({
        saveNotes: saveNotesToServer,
        track: track,
        isDataReady: () => isDataLoaded,
    });
    if (isElectron && window.electronAPI && window.electronAPI.onShortcut) {
        window.electronAPI.onShortcut('shortcut-quick-note', () => quickNoteBridge.openQuickNote());
    }

    // --- СПРАВКА ГОТКЕЕВ (Ctrl+/) ---
    window.__initHotkeysHelp();

    // --- МОДУЛЬ ДОСКИ (Miro, шаг B2) ---
    var boardBridge = window.__initBoard({
        isElectron: isElectron,
        track: track,
        onBoardSaved: () => setTimeout(syncKanbanTasks, 100)
    });
// --- МОДУЛЬ ЗАМЕТОК ---
    var notesBridge = window.__initNotes({
        saveNotes: saveNotesToServer,
        track: track,
        isElectron: isElectron,
        closeEditor: closeEditor,
        openNoteEditor: openNoteEditor,
        moveToTrash: moveToTrash,
        checkEmptyFolder: checkEmptyFolder,
        getEditingId: getCurrentEditingId,
        editorBridge: editorBridge  // <--- ОБЯЗАТЕЛЬНО ДОБАВЬ ЭТУ СТРОКУ
    });
    // --- МОДУЛЬ ФИНАНСОВ ---
    try {
        initFinanceDashboard();
    } catch (e) {
        console.error('Ошибка инициализации финансового дашборда:', e);
    }
    window.__openNoteFromBoard = (id) => {
        navigateToTab('notes');
        openNoteEditor(id);
    };
    window.__openLearningEntity = (targetType, targetId) => {
        const id = String(targetId == null ? '' : targetId);
        if (!id) return false;
        if (targetType === 'note') {
            const notes = Array.isArray(data && data.notes) ? data.notes : [];
            const note = notes.find(n => String(n.id) === id && !n.deleted);
            if (!note) return false;
            navigateToTab('notes');
            openNoteEditor(note.id);
            return true;
        }
        if (targetType === 'task') {
            const tasks = getTasks();
            const task = (Array.isArray(tasks) ? tasks : []).find(t => String(t.id) === id);
            if (!task) return false;
            navigateToTab('calendar');
            openTaskView(task.id);
            return true;
        }
        return false;
    };
    window.__openBoardFromNote = (id) => {
        navigateToTab('board');
        boardBridge.openBoard(String(id));
    };

        // --- АВТОПЕРЕКЛЮЧЕНИЕ НА ВКЛАДКУ "ЗАПИСКИ" ПРИ НАВИГАЦИИ ---
    if (typeof bus !== 'undefined') {
        bus.on('switch-to-notes', () => {
            activateTab('notes');
        });
    }
    // ==========================================
    // 4. ЗАГРУЗКА И СОХРАНЕНИЕ
    // ==========================================
    async function loadData() {
        // Защита от повторных параллельных вызовов при старте
        if (loadDataInFlight) {
            return loadDataPromise;
        }
        loadDataInFlight = true;
        loadDataPromise = (async () => {
            try {
                const serverData = await api.getNotes();
                if (serverData && typeof serverData === 'object' && serverData.categories) {
                    data = serverData;
                    store.set({ data: data });
                }
                // 8c: снимок до миграции — первый сейв не тронет неизменённые строки
                lastNotesSnap = snapRows(data.notes);
                lastCatsSnap = snapRows(data.categories);

                const serverTasks = await api.getTasks();
                if (Array.isArray(serverTasks)) setTasks(serverTasks);

                const hasUncategorized = data.categories.some(c => c.name === 'Без категории' && !c.parentId);
                if (!hasUncategorized) {
                    data.categories.push({ id: 'system_uncategorized', name: 'Без категории', icon: '📂', parentId: null, isSystem: true });
                }
                                const hasTemplates = data.categories.some(c => c.id === 'system_templates');
                if (!hasTemplates) {
                    data.categories.push({ id: 'system_templates', name: 'Шаблоны', icon: '📑', parentId: null, isSystem: true });
                }

                let migrated = false;
                // Категории-сироты (родитель удалён) возвращаем в корень, чтобы они были видны в меню
                data.categories.forEach(c => {
                    if (c.parentId && c.parentId !== c.id && !data.categories.some(p => p.id === c.parentId)) {
                        c.parentId = null;
                        migrated = true;
                    }
                });
                data.notes.forEach(n => {
                    if (!n.categoryId || !data.categories.some(c => c.id === n.categoryId)) {
                        n.categoryId = 'system_uncategorized';
                        migrated = true;
                    }
                });
                // Не сохраняем пустое состояние при первоначальной загрузке.
                // Системные категории добавляются только если их нет — это инициализация, а не замена данных.
                if ((migrated || !hasUncategorized) && (data.notes.length > 0 || data.categories.length > 0)) {
                    await saveNotesToServer();
                }

                isDataLoaded = true;
                notesBridge.showInitialView();
                syncKanbanTasks();
                renderCalendar();
                renderHomeTasks();
                if (workExtensions) workExtensions.classList.add('hidden');
            } catch (error) {
                console.error("Ошибка загрузки данных:", error);
                if (!isElectron) setTimeout(loadData, 3000);
            } finally {
                loadDataInFlight = false;
                loadDataPromise = null;
            }
        })();
        return loadDataPromise;
    }

    // MONOLITH 2.0 (8c): точечные сохранения вместо полной перезаписи.
    // Шлём только изменённые строки; updated_at больше не сбрасывается всем —
    // сортировка «По дате» показывает реально последние изменённые заметки.
    let lastNotesSnap = {};
    let lastCatsSnap = {};
    let saveQueue = Promise.resolve();
    function snapRows(items) {
        const out = {};
        (items || []).forEach(x => { out[String(x.id)] = JSON.stringify(x); });
        return out;
    }
    async function saveNotesToServer() {
        store.set({ data: data });
        const hasPointApi = isElectron && window.electronAPI && window.electronAPI.noteUpsert;
        if (!hasPointApi) {
            try {
                await api.saveNotes(data);
                if (typeof bus !== 'undefined') bus.emit('notes:saved', data);
            } catch (e) { console.error('Save Notes Error:', e); }
            return;
        }
        saveQueue = saveQueue.then(async () => {
            const curN = snapRows(data.notes);
            const curC = snapRows(data.categories);
            try {
                for (const c of data.categories) {
                    const k = String(c.id);
                    if (lastCatsSnap[k] !== curC[k]) {
                        const r = await window.electronAPI.categoryUpsert(c);
                        if (!r || !r.ok) throw new Error('category-upsert failed: ' + k);
                    }
                }
                for (const n of data.notes) {
                    const k = String(n.id);
                    if (lastNotesSnap[k] !== curN[k]) {
                        const r = await window.electronAPI.noteUpsert(n);
                        if (!r || !r.ok) throw new Error('note-upsert failed: ' + k);
                    }
                }
                for (const k of Object.keys(lastNotesSnap)) {
                    if (!(k in curN)) {
                        const r = await window.electronAPI.noteDelete(k);
                        if (!r || !r.ok) throw new Error('note-delete failed: ' + k);
                    }
                }
                for (const k of Object.keys(lastCatsSnap)) {
                    if (!(k in curC)) {
                        const r = await window.electronAPI.categoryDelete({ id: k, mode: 'reparent' });
                        if (!r || !r.ok) throw new Error('category-delete failed: ' + k);
                    }
                }
                lastNotesSnap = curN;
                lastCatsSnap = curC;
                if (typeof bus !== 'undefined') bus.emit('notes:saved', data);
            } catch (e) {
                console.error('Save Notes Error:', e);
                showToast('Не удалось сохранить заметки', true);
            }
        });
        return saveQueue;
    }

    async function saveTasksToServer() {
        try { await api.saveTasks(getTasks()); } catch (e) { console.error('Save Tasks Error:', e); }
    }


    // ==========================================
    // 9. РЕДАКТОР: ПАНЕЛЬ, СКРИНШОТЫ, ОБЛОЖКА, ДЗЕН
    // ==========================================

    function moveToTrash(noteId) {
        const note = data.notes.find(n => n.id === noteId);
        if (!note) return;
        note.deleted = true;
        note.trashFrom = note.categoryId;
    }

    // --- Трекинг событий для достижений ---
    window.__notifyOn = () => localStorage.getItem('monolith_notify') !== '0';
    function track(event, payload) {
        // MONOLITH 2.0: геймификация удалена — no-op
    }
    function checkEmptyFolder(catId) {
        if (!catId || catId === 'system_uncategorized') return;
        const cat = data.categories.find(c => c.id === catId);
        if (cat && !data.notes.some(n => n.categoryId === catId && !n.deleted)) track('empty_folder');
    }

    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        if (document.body.classList.contains('zen-mode')) { editorBridge.exitZen(); return; }
        if (!promptModal.classList.contains('hidden')) { finishPrompt(null); return; }
        document.querySelectorAll('.modal:not(.hidden)').forEach(m => m.classList.add('hidden'));
    });

    // ==========================================
    // 13. ЗАПУСК
    // ==========================================
    // Загружаем данные после инициализации всех мостов и обработчиков IPC.
    loadData();

        // --- ЭКСПОРТ ВСЕХ ЗАМЕТОК В MARKDOWN ---
    document.getElementById('exportMdAllBtn').onclick = async () => {
        const d = store.get().data;
        const files = d.notes.filter(n => !n.deleted).map(n => ({
            name: window.mdExport.fileNameFor(n.title),
            content: window.mdExport.noteToMarkdown(n, d.categories)
        }));
        if (!files.length) { showToast('Нет заметок для экспорта', true); return; }
        const res = await window.electronAPI.saveMarkdownDir(files);
        if (res && res.ok) showToast(`Экспортировано заметок: ${res.count} ✅`);
    };
        // --- ГРАФ WIKI-ССЫЛОК ---
    const graphCanvas = document.getElementById('graphCanvas');
    let graphNodes = [];
    let graphEdges = [];
    let graphAnim = null;
    let graphDragNode = null;
    let graphZoom = 1;
    function g2s(x, y) { const cx = graphCanvas.width / 2, cy = graphCanvas.height / 2; return { x: cx + (x - cx) * graphZoom, y: cy + (y - cy) * graphZoom }; }
    function s2g(x, y) { const cx = graphCanvas.width / 2, cy = graphCanvas.height / 2; return { x: cx + (x - cx) / graphZoom, y: cy + (y - cy) / graphZoom }; }
    if (graphCanvas) graphCanvas.addEventListener('wheel', (e) => {
        e.preventDefault();
        graphZoom = Math.min(3, Math.max(0.3, graphZoom * (e.deltaY < 0 ? 1.1 : 0.9)));
    }, { passive: false });

    function buildGraph() {
        const d = store.get().data;
        let notes = d.notes.filter(n => !n.deleted);

        // Защита от O(n²) на каждый кадр: force-directed layout для 200+
        // заметок начинает тормозить (40 000+ расчётов отталкивания на кадр).
        // Ограничиваем количество вершин, сохраняя связность графа:
        // 1. Собираем все wiki-связи в сырой выборке
        // 2. Помечаем заметки, имеющие хотя бы одну связь (они важны для графа)
        // 3. Берём все связанные + дополняем свежими изолированными до лимита.
        const MAX_GRAPH_NODES = 200;

        const byTitleRaw = {};
        notes.forEach(n => { byTitleRaw[(n.title || '').trim().toLowerCase()] = n; });

        if (notes.length > MAX_GRAPH_NODES) {
            const connectedIds = new Set();
            notes.forEach(n => {
                const re = /\[\[([^\[\]]+)\]\]/g;
                let m;
                while ((m = re.exec(n.content || ''))) {
                    if (m[1].startsWith('board:')) continue;
                    const target = byTitleRaw[m[1].trim().toLowerCase()];
                    if (target && target.id !== n.id) {
                        connectedIds.add(n.id);
                        connectedIds.add(target.id);
                    }
                }
            });

            const connected = notes.filter(n => connectedIds.has(n.id));
            const isolated = notes.filter(n => !connectedIds.has(n.id));

            // Изолированные сортируем по дате обновления (свежие в приоритете)
            isolated.sort((a, b) => {
                const da = a.updated_at || a.created_at || '';
                const db = b.updated_at || b.created_at || '';
                return db.localeCompare(da);
            });

            if (connected.length >= MAX_GRAPH_NODES) {
                notes = connected.slice(0, MAX_GRAPH_NODES);
            } else {
                const remaining = MAX_GRAPH_NODES - connected.length;
                notes = connected.concat(isolated.slice(0, remaining));
            }
        }

        const byTitle = {};
        notes.forEach(n => { byTitle[(n.title || '').trim().toLowerCase()] = n; });
        const oldNodes = graphNodes;
        graphNodes = notes.map((n, i) => {
            const old = oldNodes.find(g => g.id === n.id);
            if (old) { old.title = n.title; old.color = n.color || '#3498db'; return old; }
            const ang = (i / Math.max(1, notes.length)) * Math.PI * 2;
            return { id: n.id, title: n.title, color: n.color || '#3498db', x: 400 + Math.cos(ang) * 250 + (Math.random() * 40 - 20), y: 300 + Math.sin(ang) * 200 + (Math.random() * 40 - 20), vx: 0, vy: 0 };
        });
        const idSet = new Set(graphNodes.map(g => g.id));
        graphEdges = [];
        notes.forEach(n => {
            const re = /\[\[([^\[\]]+)\]\]/g;
            let m;
            while ((m = re.exec(n.content || ''))) {
                if (m[1].startsWith('board:')) continue;
                const target = byTitle[m[1].trim().toLowerCase()];
                if (target && target.id !== n.id && idSet.has(target.id)) graphEdges.push([n.id, target.id]);
            }
        });
    }

    function renderGraph() {
        return; // MONOLITH 2.0: граф удалён
        if (!graphCanvas) return;
        buildGraph();
        const wrap = graphCanvas.parentElement;
        graphCanvas.width = wrap.clientWidth || 800;
        graphCanvas.height = wrap.clientHeight || 600;
        if (graphAnim) cancelAnimationFrame(graphAnim);
        const step = () => {
            const N = graphNodes;
            for (let i = 0; i < N.length; i++) {
                for (let j = i + 1; j < N.length; j++) {
                    let dx = N[j].x - N[i].x, dy = N[j].y - N[i].y;
                    const d2 = dx * dx + dy * dy || 1;
                    const d = Math.sqrt(d2);
                    const f = 1200 / d2;
                    dx /= d; dy /= d;
                    N[i].vx -= dx * f; N[i].vy -= dy * f;
                    N[j].vx += dx * f; N[j].vy += dy * f;
                }
            }
            const byId = {};
            N.forEach(n => byId[n.id] = n);
            graphEdges.forEach(([a, b]) => {
                const na = byId[a], nb = byId[b];
                if (!na || !nb) return;
                const dx = nb.x - na.x, dy = nb.y - na.y;
                const d = Math.sqrt(dx * dx + dy * dy) || 1;
                const f = (d - 120) * 0.01;
                na.vx += (dx / d) * f; na.vy += (dy / d) * f;
                nb.vx -= (dx / d) * f; nb.vy -= (dy / d) * f;
            });
            const cx = graphCanvas.width / 2, cy = graphCanvas.height / 2;
            N.forEach(n => {
                if (n !== graphDragNode) {
                    n.vx += (cx - n.x) * 0.002; n.vy += (cy - n.y) * 0.002;
                    n.x += Math.max(-4, Math.min(4, n.vx));
                    n.y += Math.max(-4, Math.min(4, n.vy));
                }
                n.vx *= 0.85; n.vy *= 0.85;
            });
            const ctx = graphCanvas.getContext('2d');
            ctx.clearRect(0, 0, graphCanvas.width, graphCanvas.height);
            ctx.strokeStyle = 'rgba(128,128,128,0.35)';
            ctx.lineWidth = Math.max(0.5, graphZoom);
            graphEdges.forEach(([a, b]) => {
                const na = byId[a], nb = byId[b];
                if (!na || !nb) return;
                const pa = g2s(na.x, na.y), pb = g2s(nb.x, nb.y);
                ctx.beginPath(); ctx.moveTo(pa.x, pa.y); ctx.lineTo(pb.x, pb.y); ctx.stroke();
            });
            N.forEach(n => {
                const p = g2s(n.x, n.y);
                ctx.beginPath();
                ctx.arc(p.x, p.y, 10 * graphZoom, 0, Math.PI * 2);
                ctx.fillStyle = n.color;
                ctx.fill();
                ctx.strokeStyle = 'rgba(255,255,255,0.6)';
                ctx.stroke();
                ctx.fillStyle = document.body.classList.contains('dark-theme') ? '#e2e8f0' : '#1f1f1f';
                ctx.font = `${Math.max(8, 11 * graphZoom)}px sans-serif`;
                ctx.textAlign = 'center';
                ctx.fillText((n.title || '').slice(0, 20), p.x, p.y + 26 * graphZoom);
            });
            graphAnim = requestAnimationFrame(step);
        };
        step();
    }

    function graphNodeAt(x, y) {
        const r = 12 * graphZoom;
        return graphNodes.find(n => { const p = g2s(n.x, n.y); const dx = p.x - x, dy = p.y - y; return dx * dx + dy * dy <= r * r; }) || null;
    }
    if (graphCanvas) {
        graphCanvas.addEventListener('mousedown', (e) => {
            const r = graphCanvas.getBoundingClientRect();
            graphDragNode = graphNodeAt(e.clientX - r.left, e.clientY - r.top);
        });
    }
    document.addEventListener('mousemove', (e) => {
        if (!graphDragNode || !graphCanvas) return;
        const r = graphCanvas.getBoundingClientRect();
        const w = s2g(e.clientX - r.left, e.clientY - r.top);
        graphDragNode.x = w.x;
        graphDragNode.y = w.y;
        graphDragNode.vx = 0; graphDragNode.vy = 0;
    });
    // --- СИНХРОНИЗАЦИЯ КАНБАН-ДЕДЛАЙНОВ С КАЛЕНДАРЁМ ---
    function syncKanbanTasks() {
        if (!boardBridge.kanbanCards) return;
        const cards = boardBridge.kanbanCards();
        const tasks = getTasks();
        let changed = false;
        cards.forEach(c => {
            const m = c.meta || {};
            const key = 'kanban:' + c.id;
            if (!m.deadline) return;
            const date = String(m.deadline).slice(0, 10);
            const time = String(m.deadline).slice(11, 16) || '09:00';
            const title = '📋 ' + (c.title || 'Карточка');
            let t = tasks.find(x => x.desc === key);
            if (t) {
                if (t.title !== title || t.date !== date || t.start !== time) { t.title = title; t.date = date; t.start = time; changed = true; }
            } else {
                tasks.push({ id: crypto.randomUUID(), title, date, start: time, end: '', desc: key, color: '#9b59b6', remind: 10, done: false });
                changed = true;
            }
        });
        for (let i = tasks.length - 1; i >= 0; i--) {
            const d = tasks[i].desc || '';
            if (d.startsWith('kanban:')) {
                const card = cards.find(x => x.id === d.slice(7));
                if (!card || !(card.meta || {}).deadline) { tasks.splice(i, 1); changed = true; }
            }
        }
        if (changed) { setTasks(tasks); saveTasksToServer(); }
    }

        // --- НАСТРОЙКИ ---
    const settingsModal = document.getElementById('settingsModal');
    document.getElementById('settingsBtn')?.addEventListener('click', () => settingsModal.classList.remove('hidden'));
    document.getElementById('settingsBtnTop')?.addEventListener('click', () => settingsModal.classList.remove('hidden'));
    // MONOLITH 2.0: темы в настройках (Терракота / Dark), применение мгновенное
    const themeRadios = document.querySelectorAll('input[name="setTheme"]');
    function syncThemeRadios() {
        // По умолчанию 'terracotta', если ничего не сохранено
        const v = localStorage.getItem('monolithTheme') || 'terracotta';
        themeRadios.forEach(r => { r.checked = (r.value === v); });
    }
    themeRadios.forEach(r => r.addEventListener('change', () => {
        if (!r.checked) return;
        const newTheme = r.value;
        
        // Применяем атрибут к <html> (так написано в CSS)
        document.documentElement.setAttribute('data-theme', newTheme);
        
        // Управляем классом для нативных элементов
        if (newTheme === 'minimalistic-dark') {
            document.body.classList.add('dark-theme');
        } else {
            document.body.classList.remove('dark-theme');
        }
        
        localStorage.setItem('monolithTheme', newTheme);
    }));
    ['settingsBtn', 'settingsBtnTop'].forEach(id => {
        document.getElementById(id)?.addEventListener('click', syncThemeRadios);
    });
    syncThemeRadios();
    document.querySelector('.close-settings-modal').onclick = () => settingsModal.classList.add('hidden');
        // Всё в настройках применяется live (notify/accent/lang/report/autostart),
    // поэтому кнопка — подтверждение, а не отдельный коммит.
    document.getElementById('settingsSaveBtn')?.addEventListener('click', () => {
        showToast(window.__t ? window.__t('Настройки сохранены ✅', 'Settings saved ✅') : 'Настройки сохранены ✅');
    });
    const setNotifyChk = document.getElementById('setNotifyChk');
    if (setNotifyChk) {
        setNotifyChk.checked = localStorage.getItem('monolith_notify') !== '0';
        setNotifyChk.addEventListener('change', () => localStorage.setItem('monolith_notify', setNotifyChk.checked ? '1' : '0'));
    }
        // --- Акцентный цвет ---
    const accentInput = document.getElementById('setAccentColor');
    const accentReset = document.getElementById('setAccentResetBtn');
    function applyAccent(color) {
        if (color) {
            document.documentElement.style.setProperty('--accent-color', color);
            document.body.style.setProperty('--accent-color', color);
        } else {
            document.documentElement.style.removeProperty('--accent-color');
            document.body.style.removeProperty('--accent-color');
        }
    }
    const savedAccent = localStorage.getItem('monolith_accent');
    if (savedAccent) { applyAccent(savedAccent); if (accentInput) accentInput.value = savedAccent; }
    if (accentInput) {
        accentInput.addEventListener('input', () => {
            localStorage.setItem('monolith_accent', accentInput.value);
            applyAccent(accentInput.value);
        });
    }
    accentReset?.addEventListener('click', () => {
        localStorage.removeItem('monolith_accent');
        applyAccent(null);
        if (accentInput) accentInput.value = '#3b82f6';
    });

    // --- Язык интерфейса (RU/EN) ---
    window.__t = (ru, eng) => (localStorage.getItem('monolith_lang') || 'ru') === 'en' ? eng : ru;
    function applyLang() {
        const en = (localStorage.getItem('monolith_lang') || 'ru') === 'en';
        const T = (ru, eng) => en ? eng : ru;
        const map = [
            ['.nav-pill[data-nav="home"]', 'Домой', 'Home'],
            ['.nav-pill[data-nav="finance"]', 'Финансы', 'Finance'],
            ['.nav-pill[data-nav="calendar"]', 'Задачи', 'Tasks'],
            ['.nav-pill[data-nav="board"]', 'Проекты', 'Projects'],
            ['.nav-pill[data-nav="notes"]', 'Заметки', 'Notes'],
            ['.nav-pill[data-nav="learning"]', 'Обучение', 'Learning'],
            ['.categories-header > span', 'Категории', 'Categories'],
            ['.tags-header > span', 'Теги', 'Tags'],
            ['#globalSearch', '🔍 Поиск по всем заметкам...', '🔍 Search all notes...', 'placeholder'],
            ['#authorBtn', '© Автор', '© Author'],
            ['#createFolderBtn', '📁 Создать папку', '📁 New folder'],
            ['#createNoteBtn', '📄 Создать', '📄 Create'],
            ['#saveNoteBtn', '💾 Сохранить', '💾 Save'],
            ['#zenModeBtn', '🧘 Дзен', '🧘 Zen'],
            ['#noteSearchBtn', '🔍 Поиск', '🔍 Search'],
            ['#deleteNoteBtn', '🗑 Удалить', '🗑 Delete'],
            ['#noteEditorTitle', 'Заголовок заметки', 'Note title', 'placeholder'],
            ['#noteEditorDesc', 'Краткое описание заметки (до 100 символов)...', 'Short description (up to 100 chars)...', 'placeholder'],
            ['#createBoardBtn', '📋 Создать доску', '📋 New board'],
            ['#copyBoardBtn', '📷 Копировать', '📷 Copy'],
            ['#settingsBtn', '⚙ Настройки', '⚙ Settings'],
            ['#openCityBtn', '🏙 Мой город', '🏙 My city'],
            ['#logoutBtn', '🚪 Выйти из аккаунта', '🚪 Log out'],
            ['#exportDataBtn', 'Экспорт всех данных в файл', 'Export all data to file', 'title'],
            ['#importDataBtn', 'Импорт данных из файла', 'Import data from file', 'title']
        ];
        map.forEach(([sel, ru, eng, attr]) => {
            const el = document.querySelector(sel);
            if (!el) return;
            if (attr) el.setAttribute(attr, T(ru, eng));
            else el.textContent = T(ru, eng);
        });
        const DICT = {
            set_title: ['⚙ Настройки', '⚙ Settings'],
            set_notify_h: ['Уведомления', 'Notifications'],
            set_notify: ['Уведомления об уровнях, XP и достижениях', 'Level, XP & achievement notifications'],
            set_appearance: ['Внешний вид', 'Appearance'],
            set_accent: ['🎨 Акцентный цвет', '🎨 Accent color'],
            set_reset: ['Сбросить', 'Reset'],
            set_lang: ['🌐 Язык интерфейса', '🌐 Interface language'],
            set_reports: ['Отчёты', 'Reports'],
            set_days: ['🧹 Автоочистка отчётов старше (дней, 0 — выкл)', '🧹 Auto-clean reports older than (days, 0 = off)'],
            set_system: ['Система', 'System'],
            set_autostart: ['Запускать вместе с Windows (в трей)', 'Launch with Windows (tray)'],
            set_wipe: ['☠ Удалить все данные', '☠ Delete all data'],
            kc_title: ['📋 Карточка', '📋 Card'],
            kc_name: ['Название', 'Title'],
            kc_desc: ['Описание', 'Description'],
            kc_assignee: ['Ответственный', 'Assignee'],
            kc_priority: ['Приоритет', 'Priority'],
            kc_tags: ['Метки (через запятую)', 'Tags (comma-separated)'],
            kc_deadline: ['Дедлайн', 'Deadline'],
            kc_check: ['Подзадачи (чек-лист)', 'Subtasks (checklist)'],
            kc_addcheck: ['+ Подзадача', '+ Subtask'],
            kc_files: ['Вложения', 'Attachments'],
            kc_img: ['🖼 Картинка', '🖼 Image'],
            kc_file: ['📎 Файл', '📎 File'],
            kc_note: ['📝 Заметка', '📝 Note'],
            cancel: ['Отмена', 'Cancel'],
            save: ['Сохранить', 'Save']
        };
        document.querySelectorAll('[data-i18n]').forEach(el => {
            const p = DICT[el.getAttribute('data-i18n') || ''];
            if (p) el.textContent = T(p[0], p[1]);
        });
        document.querySelectorAll('[data-i18n-ph]').forEach(el => {
            const p = DICT[el.getAttribute('data-i18n-ph') || ''];
            if (p) el.setAttribute('placeholder', T(p[0], p[1]));
        });
        translateDynamic();
    }

    // --- Динамический перевод: текстовые узлы + title (тоoltips) ---
    const TR_PAIRS = [
        ['Заметки в категории', 'Notes in category'],
        ['По дате', 'By date'],
        ['По алфавиту', 'Alphabetical'],
        ['Создать папку', 'New folder'],
        ['Создать', 'create'],
        ['Создать задачу', 'New task'],
        ['Создать доску', 'New board'],
        ['Личное рабочее пространство', 'Personal workspace'],
        ['О приложении', 'About the app'],
        ['Возможности', 'Features'],
        ['Технологии', 'Technologies'],
        ['Автор', 'Author'],
        ['Создано и развивается для личного использования.', 'Created and maintained for personal use.'],
        ['MONOLITH — десктопное приложение для заметок, задач и личного роста. Всё хранится локально, на вашем компьютере.', 'MONOLITH is a desktop app for notes, tasks and personal growth. All data is stored locally on your computer.'],
        ['Геймификация: 200 уровней, 104 достижения, серии дней', 'Gamification: 200 levels, 104 achievements, day streaks'],
        ['Многопользовательность, пароли, PIN, шифрование', 'Multi-user, passwords, PIN, encryption'],
        ['Картинки: вставка, drag&drop, Ctrl+v, обложки', 'Images: paste, drag&drop, Ctrl+V, covers'],
        ['Город: строй района таймерами продуктивности, получай пассивный XP', 'City: build districts with productivity timers, earn passive XP'],
        ['Без категории', 'Uncategorized'],
        ['Корзина', 'Trash'],
        ['Нет тегов', 'No tags'],
        ['Поиск по всем заметкам', 'Search all notes'],
        ['Достижения', 'Achievements'],
        ['Уровень', 'Level'],
        ['Серия дней', 'Day streak'],
        ['Введите промокод', 'Enter promo code'],
        ['Активировать', 'Redeem'],
        ['Текущий пароль', 'Current password'],
        ['Новый пароль', 'New password'],
        ['Сохранить безопасность', 'Save security'],
        ['Безопасность', 'Security'],
        ['Название', 'Title'],
        ['Категория', 'Category'],
        ['Сохранить', 'Save'],
        ['Отмена', 'Cancel'],
        ['Удалить', 'Delete'],
        ['Переименовать', 'Rename'],
        ['Редактировать', 'Edit'],
        ['Пустая заметка', 'Empty note'],
        ['Шаблон', 'Template'],
        ['⚙ Настройки', '⚙ Settings'],
        ['Уведомления', 'Notifications'],
        ['Уведомления об уровнях, XP и достижениях', 'Level, XP & achievement notifications'],
        ['Внешний вид', 'Appearance'],
        ['🎨 Акцентный цвет', '🎨 Accent color'],
        ['Сбросить', 'Reset'],
        ['🌐 Язык интерфейса', '🌐 Interface language'],
        ['Отчёты', 'Reports'],
        ['🧹 Автоочистка отчётов старше (дней, 0 — выкл)', '🧹 Auto-clean reports older than (days, 0 = off)'],
        ['Система', 'System'],
        ['Запускать вместе с Windows (в трей)', 'Launch with Windows (tray)'],
        ['☠ Удалить все данные', '☠ Delete all data'],
        ['💾 Сохранить настройки', '💾 Save settings'],
        ['Настройки сохранены ✅', 'Settings saved ✅']
    ];    function translateDynamic() {
        if ((localStorage.getItem('monolith_lang') || 'ru') !== 'en') return;
                const skip = (el) => !el || el.isContentEditable || !!el.closest('[contenteditable="true"], .editor-content, .nt-table-wrap, .board-item-text, .kanban-card, .kanban-col-head, .folder-notes-list, .folder-item, .item-title, .item-desc, .categories, .cat-header, .cat-name-group, .subfolder-item, .subfolder-name, .tags-list, .tag-badge, svg, script, style, code, pre');
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        const nodes = [];
        while (walker.nextNode()) nodes.push(walker.currentNode);
        nodes.forEach(tn => {
            if (skip(tn.parentElement)) return;
            let s = tn.nodeValue || '';
            let changed = false;
            for (const [ru, en] of TR_PAIRS) {
                if (s.includes(ru)) { s = s.split(ru).join(en); changed = true; }
            }
            if (changed) tn.nodeValue = s;
        });
        document.querySelectorAll('[title]').forEach(el => {
            if (skip(el)) return;
            let s = el.getAttribute('title') || '';
            let changed = false;
            for (const [ru, en] of TR_PAIRS) {
                if (s.includes(ru)) { s = s.split(ru).join(en); changed = true; }
            }
            if (changed) el.setAttribute('title', s);
        });
    }
    let trTimer = null;
    const trObserver = new MutationObserver(() => {
        if ((localStorage.getItem('monolith_lang') || 'ru') !== 'en') return;
        if (trTimer) clearTimeout(trTimer);
        trTimer = setTimeout(translateDynamic, 250);
    });
    trObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
    const langSelect = document.getElementById('setLangSelect');
    if (langSelect) {
        langSelect.value = localStorage.getItem('monolith_lang') || 'ru';
        langSelect.addEventListener('change', () => {
            localStorage.setItem('monolith_lang', langSelect.value);
            applyLang();
            setTimeout(() => location.reload(), 400);
        });
    }
    applyLang();

    // --- Автоочистка отчётов ---
    const reportDaysInput = document.getElementById('setReportDays');
    if (reportDaysInput) {
        reportDaysInput.value = localStorage.getItem('monolith_report_days') || '0';
        reportDaysInput.addEventListener('change', () => {
            const d = parseInt(reportDaysInput.value, 10) || 0;
            localStorage.setItem('monolith_report_days', String(d));
            if (window.electronAPI && window.electronAPI.cleanReports) window.electronAPI.cleanReports(d);
        });
    }
    const startReportDays = parseInt(localStorage.getItem('monolith_report_days') || '0', 10) || 0;
    if (startReportDays > 0 && window.electronAPI && window.electronAPI.cleanReports) window.electronAPI.cleanReports(startReportDays);

    // --- MONOLITH 2.0: погода на Главной ---
    const WMO_RU = {0:'Ясно',1:'Преимущественно ясно',2:'Переменная облачность',3:'Пасмурно',45:'Туман',48:'Изморозь',51:'Морось',53:'Морось',55:'Сильная морось',56:'Ледяная морось',57:'Ледяная морось',61:'Небольшой дождь',63:'Дождь',65:'Сильный дождь',66:'Ледяной дождь',67:'Ледяной дождь',71:'Небольшой снег',73:'Снег',75:'Сильный снег',77:'Снежные зёрна',80:'Ливень',81:'Ливень',82:'Сильный ливень',85:'Снегопад',86:'Снегопад',95:'Гроза',96:'Гроза с градом',97:'Гроза',99:'Гроза с градом'};
    const WMO_ICO = {0:'☀️',1:'🌤',2:'⛅',3:'☁️',45:'🌫',48:'🌫',51:'🌦',53:'🌦',55:'🌦',56:'🌧',57:'🌧',61:'🌧',63:'🌧',65:'🌧',66:'🌧',67:'🌧',71:'🌨',73:'🌨',75:'❄️',77:'❄️',80:'🌦',81:'🌧',82:'⛈',85:'🌨',86:'❄️',95:'⛈',96:'⛈',97:'⛈',99:'⛈'};
    function renderHomeWeather(res) {
        const body = document.getElementById('homeWeatherBody');
        const cityEl = document.getElementById('homeWeatherCity');
        if (!body) return;
        if (!res || !res.ok || !res.data) {
            body.textContent = 'Погода недоступна (нет сети?)';
            return;
        }
        const w = res.data;
        if (cityEl) cityEl.textContent = w.city;
        body.innerHTML = '';
        const line = document.createElement('div');
        line.className = 'hw-line';
        const ico = document.createElement('span');
        ico.className = 'hw-ico';
        ico.textContent = WMO_ICO[w.code] || '🌡';
        const temp = document.createElement('span');
        temp.className = 'hw-temp';
        temp.textContent = (w.now != null ? w.now + '°' : '');
        const desc = document.createElement('span');
        desc.textContent = WMO_RU[w.code] || '';
        line.appendChild(ico); line.appendChild(temp); line.appendChild(desc);
        const mm = document.createElement('div');
        mm.className = 'hw-minmax';
        mm.textContent = 'мин ' + w.tmin + '° · макс ' + w.tmax + '°' + (res.stale ? ' · кэш (офлайн)' : '');
        body.appendChild(line); body.appendChild(mm);
    }
    function loadHomeWeather() {
        if (isElectron && window.electronAPI && window.electronAPI.weatherGet) {
            window.electronAPI.weatherGet().then(renderHomeWeather).catch(() => renderHomeWeather(null));
        } else {
            renderHomeWeather(null);
        }
    }
    loadHomeWeather();
    setInterval(loadHomeWeather, 30 * 60 * 1000);
    const setWeatherCityInput = document.getElementById('setWeatherCity');
    if (setWeatherCityInput) {
        setWeatherCityInput.value = localStorage.getItem('monolith_weather_city') || 'Самара';
        setWeatherCityInput.addEventListener('change', async () => {
            const name = setWeatherCityInput.value.trim();
            if (!name || !window.electronAPI || !window.electronAPI.weatherSetCity) return;
            const res = await window.electronAPI.weatherSetCity(name);
            if (res && res.ok) {
                localStorage.setItem('monolith_weather_city', name);
                renderHomeWeather(res);
                showToast('Город погоды: ' + res.data.city + ' ✅');
            } else {
                showToast('Город не найден: ' + name, true);
                setWeatherCityInput.value = localStorage.getItem('monolith_weather_city') || 'Самара';
            }
        });
    }

    // --- MONOLITH 2.0: новости на Главной ---
    const NEWS_CATS = [
        { id: 'all', label: 'Все' },
        { id: 'business', label: 'Бизнес' },
        { id: 'ai', label: 'ИИ' },
        { id: 'games', label: 'Игры' },
        { id: 'it', label: 'IT' }
    ];
    let newsItems = [];
    let newsFilter = localStorage.getItem('monolith_news_filter') || 'all';
    function renderNewsFilters() {
        const box = document.getElementById('homeNewsFilters');
        if (!box) return;
        box.innerHTML = '';
        NEWS_CATS.forEach(c => {
            const b = document.createElement('button');
            b.className = 'news-chip' + (newsFilter === c.id ? ' active' : '');
            b.textContent = c.label;
            b.addEventListener('click', () => {
                newsFilter = c.id;
                localStorage.setItem('monolith_news_filter', c.id);
                renderNewsFilters();
                renderNewsList();
            });
            box.appendChild(b);
        });
    }
    function renderNewsList() {
        const box = document.getElementById('homeNewsList');
        if (!box) return;
        box.innerHTML = '';
        const list = newsItems.filter(x => newsFilter === 'all' || x.cat === newsFilter).slice(0, 100);
        if (!list.length) {
            box.textContent = newsItems.length ? 'В этой сфере пока пусто.' : 'Лента недоступна (нет сети?)';
            return;
        }
        list.forEach(x => {
            const row = document.createElement('div');
            row.className = 'news-row';
            const src = document.createElement('span');
            src.className = 'news-src';
            src.textContent = x.source;
            const a = document.createElement('span');
            a.className = 'news-title';
            a.textContent = x.title;
            a.title = 'Открыть в браузере';
            a.addEventListener('click', () => {
                if (window.electronAPI && window.electronAPI.openExternal) window.electronAPI.openExternal(x.link);
            });
            const time = document.createElement('span');
            time.className = 'news-time';
            time.textContent = x.ts ? new Date(x.ts).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
            row.appendChild(src); row.appendChild(a); row.appendChild(time);
            box.appendChild(row);
        });
    }
    function loadHomeNews() {
        if (isElectron && window.electronAPI && window.electronAPI.newsGet) {
            window.electronAPI.newsGet().then(res => {
                newsItems = (res && res.ok && res.items) || [];
                renderNewsList();
            }).catch(() => { newsItems = []; renderNewsList(); });
        } else { renderNewsList(); }
    }
    renderNewsFilters();
    loadHomeNews();
    setInterval(loadHomeNews, 15 * 60 * 1000);



        // --- БАГ-РЕПОРТ ---
    // --- ЗАМЕТКА-ТАБЛИЦА v2: независимая структура ---
    const NT_TYPES = {
        title: ['🔖', 'Заголовок', 'Title'],
        desc: ['📄', 'Описание', 'Description'],
        status: ['😊', 'Статус', 'Status'],
        assignee: ['👤', 'Ответственный', 'Assignee'],
        start: ['📅', 'Начало', 'Start Date'],
        end: ['📅', 'Конец', 'End Date'],
        estimate: ['#', 'Оценка', 'Estimate'],
        priority: ['⚡', 'Приоритет', 'Priority'],
        price: ['💰', 'Цена', 'Price'],
        custom: ['📋', 'Колонка', 'Column']
    };
    const ntT = (k) => {
        const t = NT_TYPES[k] || NT_TYPES.custom;
        return t[0] + ' ' + (window.__t ? window.__t(t[1], t[2]) : t[1]);
    };

    const ntMenu = document.createElement('div');
    ntMenu.className = 'board-ctx-menu';
    ntMenu.style.display = 'none';
    document.body.appendChild(ntMenu);

    const ntHeadMenu = document.createElement('div');
    ntHeadMenu.className = 'board-ctx-menu';
    ntHeadMenu.style.display = 'none';
    ntHeadMenu.innerHTML = `
        <div class="nt-sub-wrap">
            <button data-ntact="coltype">📋 Колонка ▸</button>
            <div class="nt-submenu board-ctx-menu">
                ${Object.keys(NT_TYPES).filter(k => k !== 'custom').map(k => `<button data-nttype="${k}">${ntT(k)}</button>`).join('')}
                <button data-nttype="custom">📋 Своя колонка</button>
            </div>
        </div>
        <div class="nt-cur-row" style="display:none;gap:4px;padding:4px 8px;flex-wrap:wrap;">
            ${['₽', '$', '€', '£', '¥', '₸'].map(c => `<button data-ntcur="${c}" style="min-width:26px;">${c}</button>`).join('')}
        </div>
        <button data-ntact="rename">✏️ Переименовать</button>
        <button data-ntact="delcol">🗑 Удалить колонку</button>`;
    document.body.appendChild(ntHeadMenu);

    let ntMenuCell = null;
    let ntHeadTh = null;
    let ntClickTimer = null;
    function ntHideAll() {
        ntMenu.style.display = 'none'; ntMenuCell = null;
        ntHeadMenu.style.display = 'none'; ntHeadTh = null;
    }
    document.addEventListener('mousedown', (e) => {
        if (!ntMenu.contains(e.target) && !ntHeadMenu.contains(e.target)) ntHideAll();
    });

    function ntRenumber(tbody) {
        tbody.querySelectorAll('tr').forEach((r, i) => {
            const n = r.querySelector('.nt-num');
            if (n) n.textContent = String(i + 1);
        });
    }
    function ntSave() {
        if (editorBridge) {
            if (editorBridge.triggerAutoSave) editorBridge.triggerAutoSave();
            setTimeout(() => { if (editorBridge.saveCurrentNoteIfOpen) editorBridge.saveCurrentNoteIfOpen(); }, 300);
        }
    }
    function ntColType(table, idx) {
        const head = table.querySelector('thead tr');
        if (!head) return '';
        const th = head.children[idx];
        if (th && th.dataset && th.dataset.nttype) return th.dataset.nttype;
        const anyTyped = Array.from(head.children).some(c => c.dataset && c.dataset.nttype);
        if (!anyTyped) return idx === 3 ? 'status' : idx === 8 ? 'priority' : '';
        return '';
    }
    // --- Теги для статусов/приоритетов (v4: живой поиск ячейки) ---
    const NT_TAG_DEFAULTS = {
        status: [['Не начато', '#95a5a6'], ['В процессе', '#f1c40f'], ['Готово', '#2ecc71'], ['Заблокировано', '#e74c3c']],
        priority: [['Низкий', '#2ecc71'], ['Средний', '#f1c40f'], ['Высокий', '#e74c3c']]
    };
    const NT_NEW_COLORS = ['#95a5a6', '#f1c40f', '#2ecc71', '#e74c3c', '#3498db', '#9b59b6', '#e67e22', '#1f1f1f'];
    function ntGetCustom(wrap, type) {
        try { const raw = wrap.dataset && wrap.dataset.nttags ? JSON.parse(wrap.dataset.nttags) : {}; return raw[type] || []; } catch (err) { return []; }
    }
    function ntSetCustom(wrap, type, arr) {
        let raw = {};
        try { raw = wrap.dataset && wrap.dataset.nttags ? JSON.parse(wrap.dataset.nttags) : {}; } catch (err) {}
        raw[type] = arr;
        wrap.dataset.nttags = JSON.stringify(raw);
    }
    let ntNewColor = '#f1c40f';
    let ntMenuType = 'status';
    let ntMenuPos = null; // { row, col } — координаты ячейки, не ссылка на DOM
    const escAttr = (s) => String(s).replace(/"/g, '&quot;').replace(/</g, '&lt;');

    // Живой поиск ячейки по координатам (работает даже после пересоздания DOM)
    function ntLive() {
        if (!ntMenuPos) return null;
        const wraps = document.querySelectorAll('.nt-table-wrap');
        for (const w of wraps) {
            const tbody = w.querySelector('tbody');
            if (!tbody) continue;
            const tr = tbody.children[ntMenuPos.row];
            if (tr && tr.children[ntMenuPos.col]) return { td: tr.children[ntMenuPos.col], wrap: w };
        }
        return null;
    }

    function ntRenderTagOptions() {
        const box = ntMenu.querySelector('#ntTagOptions');
        const live = ntLive();
        if (!box || !live) return;
        const opts = (NT_TAG_DEFAULTS[ntMenuType] || []).concat(ntGetCustom(live.wrap, ntMenuType));
        const have = Array.from(live.td.querySelectorAll('.nt-tag')).map(s => s.textContent || '');
        box.innerHTML = opts.map(([label, color]) => {
            const active = have.includes(label);
            return `<button data-nttag="${escAttr(label)}" data-ntc="${color}" style="display:flex;align-items:center;gap:6px;justify-content:flex-start;">` +
                `<span class="nt-dot" style="background:${color}"></span>${escAttr(label)}${active ? ' ✓' : ''}</button>`;
        }).join('');
    }

    function ntOpenTagMenu(td, type, x, y) {
        const tr = td.closest('tr');
        const tbody = tr.parentElement;
        ntMenuPos = { row: Array.from(tbody.children).indexOf(tr), col: td.cellIndex };
        ntMenuType = type;
        ntMenu.innerHTML = `<div id="ntTagOptions"></div>` +
            `<div class="nt-newtag">` +
            `<input id="ntNewTagInput" placeholder="Новый тег...">` +
            `<div class="nt-newcolors">${NT_NEW_COLORS.map(c => `<button data-ntnc="${c}" class="${c === ntNewColor ? 'sel' : ''}" style="background:${c}"></button>`).join('')}</div>` +
            `<button id="ntNewTagAdd" style="text-align:left;">+ Создать тег</button>` +
            `</div>`;
        ntRenderTagOptions();
        ntMenu.style.display = 'flex';
        ntMenu.style.position = 'fixed';
        ntMenu.style.left = Math.min(x, window.innerWidth - 220) + 'px';
        ntMenu.style.top = Math.min(y, window.innerHeight - 280) + 'px';
    }

    // Делегированная обработка меню тегов (навешивается ОДИН раз)
    ntMenu.addEventListener('mousedown', (e) => {
        const t = e.target;
        if (t.id === 'ntNewTagInput') return; // не мешаем вводу текста
        if (!t.closest) return;
        e.preventDefault();
        e.stopPropagation();
        const live = ntLive();
        // --- выбор цвета ---
        const colorBtn = t.closest('[data-ntnc]');
        if (colorBtn) {
            ntNewColor = colorBtn.getAttribute('data-ntnc');
            ntMenu.querySelectorAll('[data-ntnc]').forEach(b => b.classList.toggle('sel', b === colorBtn));
            return;
        }
        // --- клик по тегу: добавить/убрать в ячейке ---
        const tagBtn = t.closest('[data-nttag]');
        if (tagBtn && live) {
            const label = tagBtn.getAttribute('data-nttag');
            const color = tagBtn.getAttribute('data-ntc');
            const existing = Array.from(live.td.querySelectorAll('.nt-tag')).find(s => s.textContent === label);
            if (existing) existing.remove();
            else {
                const sp = document.createElement('span');
                sp.className = 'nt-tag';
                sp.style.background = color;
                sp.textContent = label;
                live.td.appendChild(sp);
            }
            ntSave();
            ntRenderTagOptions();
            return;
        }
        // --- создать свой тег: в список И в ячейку ---
        if (t.closest('#ntNewTagAdd') && live) {
            const inp = ntMenu.querySelector('#ntNewTagInput');
            const name = (inp ? inp.value : '').trim();
            if (!name) return;
            const custom = ntGetCustom(live.wrap, ntMenuType);
            if (!custom.some(([l]) => l === name)) {
                custom.push([name, ntNewColor]);
                ntSetCustom(live.wrap, ntMenuType, custom);
            }
            if (!Array.from(live.td.querySelectorAll('.nt-tag')).some(s => s.textContent === name)) {
                const sp = document.createElement('span');
                sp.className = 'nt-tag';
                sp.style.background = ntNewColor;
                sp.textContent = name;
                live.td.appendChild(sp);
            }
            if (inp) inp.value = '';
            ntSave();
            ntRenderTagOptions();
        }
    });

    // В колонках статус/приоритет печатать нельзя
    document.addEventListener('keydown', (e) => {
        const t = e.target;
        if (!t || !t.closest) return;
        const td = t.closest('.nt-table-wrap td');
        if (!td || td.classList.contains('nt-num') || td.classList.contains('nt-delcol')) return;
        const tbl = td.closest('table');
        const type = tbl ? ntColType(tbl, td.cellIndex) : '';
        if (type === 'status' || type === 'priority') e.preventDefault();
    }, true);
    function ntShowHeadMenu(th, x, y) {
        ntHeadTh = th;
        const curRow = ntHeadMenu.querySelector('.nt-cur-row');
        if (curRow) curRow.style.display = (th.dataset && th.dataset.nttype === 'price') ? 'flex' : 'none';
        ntHeadMenu.style.display = 'flex';
        ntHeadMenu.style.position = 'fixed';
        ntHeadMenu.style.left = Math.min(x, window.innerWidth - 230) + 'px';
        ntHeadMenu.style.top = Math.min(y, window.innerHeight - 260) + 'px';
    }

    // Колонка «Цена»: только числа + символ валюты
    document.addEventListener('input', (e) => {
        const sel = window.getSelection();
        const node = sel && sel.anchorNode ? sel.anchorNode : null;
        if (!node) return;
        const el = node.nodeType === 1 ? node : node.parentElement;
        const td = el && el.closest ? el.closest('.nt-table-wrap td') : null;
        if (!td || td.classList.contains('nt-num') || td.classList.contains('nt-delcol')) return;
        const tbl = td.closest('table');
        if (!tbl || ntColType(tbl, td.cellIndex) !== 'price') return;
        const th = tbl.querySelector('thead tr').children[td.cellIndex];
        const symbol = (th && th.dataset && th.dataset.ntcur) || '₽';
        const raw = (td.textContent || '').replace(/[₽$€£¥₸]/g, '');
        const clean = raw.replace(/[^\d.,]/g, '');
        let final = '';
        if (clean) {
            const m = clean.match(/^(\d*)([.,]?)(\d*)$/);
            let int = m ? m[1] : clean.replace(/[.,]/g, '');
            const sep = m ? m[2] : '';
            const dec = m ? m[3] : '';
            int = int.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
            final = int + sep + dec + ' ' + symbol;
        }
        if (td.textContent !== final) {
            td.textContent = final;
            const range = document.createRange();
            range.selectNodeContents(td);
            range.collapse(false);
            const s = window.getSelection();
            if (s) { s.removeAllRanges(); s.addRange(range); }
        }
    }, true);

    // Плавающая панель редактора НЕ мешает заметке-таблице (клик / выделение / клавиши)
    function ntSuppressToolbar() {
        document.querySelectorAll('.block-toolbar').forEach(bt => bt.classList.remove('show'));
    }
    document.addEventListener('click', (e) => {
        if (e.target.closest && e.target.closest('.nt-table-wrap')) setTimeout(ntSuppressToolbar, 0);
    });
    function ntSyncBodyFlag() {
        const sel = window.getSelection();
        const node = sel && sel.anchorNode ? sel.anchorNode : null;
        const el = node ? (node.nodeType === 1 ? node : node.parentElement) : null;
        const wrap = el && el.closest ? el.closest('.nt-table-wrap') : null;
        const inTable = !!(wrap && document.body.contains(wrap));
        document.body.classList.toggle('nt-table-active', inTable);
        // Универсально: глушим ЛЮБУЮ панель с "toolbar" в классе (кроме жизненно нужных)
        document.querySelectorAll('[class*="toolbar"]').forEach(tb => {
            if (tb.classList.contains('selection-toolbar') || tb.classList.contains('editor-toolbar')) return;
            if (inTable) tb.style.setProperty('display', 'none', 'important');
            else tb.style.removeProperty('display');
        });
    }
    document.addEventListener('selectionchange', ntSyncBodyFlag);
    document.addEventListener('mouseup', ntSyncBodyFlag);
    document.addEventListener('mousedown', ntSyncBodyFlag, true);
    document.addEventListener('click', ntSyncBodyFlag, true);
    document.addEventListener('keyup', (e) => {
        const t = e.target;
        if (t && t.closest && t.closest('.nt-table-wrap')) ntSuppressToolbar();
    });
        // Финальный блокиратор: если панель всё же появилась над таблицей — снимаем мгновенно
    new MutationObserver(() => {
        const sel = window.getSelection();
        const node = sel && sel.anchorNode ? sel.anchorNode : null;
        const el = node ? (node.nodeType === 1 ? node : node.parentElement) : null;
        if (el && el.closest && el.closest('.nt-table-wrap')) {
            document.querySelectorAll('.block-toolbar.show').forEach(bt => bt.classList.remove('show'));
        }
    }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class'] });

    // Таблица: редактор не перехватывает клики внутри неё (каретке не мешаем)
    document.addEventListener('mousedown', (e) => {
        const t = e.target;
        if (!t.closest) return;
        if (t.closest('.nt-addrow') || t.closest('.nt-addcol') || t.closest('.nt-delrow')) {
            e.preventDefault();
            e.stopPropagation();
            return;
        }
        if (t.closest('.nt-table-wrap')) e.stopPropagation();
    }, true);
    // ПКМ по шапке — меню колонки
    document.addEventListener('contextmenu', (e) => {
        const th = e.target.closest ? e.target.closest('.nt-table-wrap th') : null;
        if (!th || th.classList.contains('nt-num') || th.classList.contains('nt-delcol')) return;
        e.preventDefault();
        e.stopPropagation();
        ntShowHeadMenu(th, e.clientX, e.clientY);
    }, true);

    ntHeadMenu.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const btn = e.target.closest('button');
        if (!btn || !ntHeadTh) return;
        const table = ntHeadTh.closest('table');
        // --- Смена типа колонки (кнопки подменю) ---
                if (btn.dataset.ntcur) {
            if (ntHeadTh && ntHeadTh.dataset) ntHeadTh.dataset.ntcur = btn.dataset.ntcur;
            ntHideAll();
            ntSave();
            return;
        }
        if (btn.dataset.nttype) {
            ntHeadTh.dataset.nttype = btn.dataset.nttype;
            ntHeadTh.textContent = ntT(btn.dataset.nttype);
            ntHideAll();
            ntSave();
            return;
        }
        // --- Переименование: каретка в конец шапки ---
        if (btn.dataset.ntact === 'rename') {
            const th = ntHeadTh;
            ntHideAll();
            th.focus();
            const range = document.createRange();
            range.selectNodeContents(th);
            range.collapse(false);
            const sel = window.getSelection();
            if (sel) { sel.removeAllRanges(); sel.addRange(range); }
            return;
        }
        // --- Удалить колонку ---
        if (btn.dataset.ntact === 'delcol' && table) {
            const idx = ntHeadTh.cellIndex;
            const tbody = table.querySelector('tbody');
            ntHeadTh.remove();
            if (tbody) tbody.querySelectorAll('tr').forEach(tr => { if (tr.children[idx]) tr.children[idx].remove(); });
            ntHideAll();
            ntSave();
        }
    });

    document.addEventListener('click', (e) => {
        const t = e.target;
        const wrap = t.closest ? t.closest('.nt-table-wrap') : null;
        if (!wrap) return;
        const table = wrap.querySelector('table');
        const tbody = table ? table.querySelector('tbody') : null;
        if (!tbody) return;
        const firstRow = tbody.querySelector('tr');
        const hasDel = !!firstRow && !!firstRow.querySelector('.nt-delcol');

        // --- Добавить строку ---
        if (t.closest('.nt-addrow')) {
            e.preventDefault();
            e.stopPropagation();
            const cols = firstRow ? firstRow.children.length : 10;
            const tr = document.createElement('tr');
            const num = document.createElement('td');
            num.className = 'nt-num';
            tr.appendChild(num);
            const emptyCount = hasDel ? cols - 2 : cols - 1;
            for (let c = 0; c < emptyCount; c++) { const td = document.createElement('td'); td.innerHTML = '&nbsp;'; tr.appendChild(td); }
            if (hasDel) {
                const del = document.createElement('td');
                del.className = 'nt-delcol';
                del.innerHTML = '<button class="nt-delrow" contenteditable="false">✕</button>';
                tr.appendChild(del);
            }
            tbody.appendChild(tr);
            ntRenumber(tbody);
            ntSave();
            return;
        }
        // --- Добавить колонку ---
        if (t.closest('.nt-addcol')) {
            e.preventDefault();
            e.stopPropagation();
            const headRow = table.querySelector('thead tr');
            const th = document.createElement('th');
            th.dataset.nttype = 'custom';
            th.textContent = ntT('custom');
            if (headRow) {
                if (hasDel) headRow.insertBefore(th, headRow.lastElementChild);
                else headRow.appendChild(th);
            }
            tbody.querySelectorAll('tr').forEach(tr => {
                const td = document.createElement('td');
                td.innerHTML = '&nbsp;';
                if (hasDel) tr.insertBefore(td, tr.lastElementChild);
                else tr.appendChild(td);
            });
            ntSave();
            return;
        }
        // --- Удалить строку ---
        if (t.closest('.nt-delrow')) {
            e.preventDefault();
            e.stopPropagation();
            const tr = t.closest('tr');
            if (tr && tbody.querySelectorAll('tr').length > 1) { tr.remove(); ntRenumber(tbody); ntSave(); }
            return;
        }

        // --- Шапка: ЛКМ — меню типа, 2×ЛКМ — переименовать, Ctrl+ЛКМ — сортировка ---
        const th = t.closest('th');
        if (th && !th.classList.contains('nt-num') && !th.classList.contains('nt-delcol')) {
            if (e.ctrlKey) {
                e.preventDefault();
                const idx = th.cellIndex;
                const dir = table.dataset.sortDir === 'asc' ? -1 : 1;
                table.dataset.sortDir = dir === 1 ? 'asc' : 'desc';
                const rowsArr = Array.from(tbody.querySelectorAll('tr'));
                rowsArr.sort((a, b) => {
                    const at = (a.children[idx] ? a.children[idx].textContent : '').trim();
                    const bt = (b.children[idx] ? b.children[idx].textContent : '').trim();
                    const an = parseFloat(at), bn = parseFloat(bt);
                    if (!isNaN(an) && !isNaN(bn)) return (an - bn) * dir;
                    return at.localeCompare(bt, 'ru') * dir;
                });
                rowsArr.forEach(r => tbody.appendChild(r));
                ntRenumber(tbody);
                ntSave();
                return;
            }
            if (e.detail >= 2) {
                ntHideAll();
                return; // нативная каретка для переименования
            }
            e.preventDefault();
            e.stopPropagation();
            ntShowHeadMenu(th, e.clientX, e.clientY);
            return;
        }

        // --- Статус / Приоритет: цветные теги, печать запрещена ---
        const td = t.closest('td');
        if (td && !td.classList.contains('nt-num') && !td.classList.contains('nt-delcol')) {
            const type = ntColType(table, td.cellIndex);
            if (type === 'status' || type === 'priority') {
                e.preventDefault();
                e.stopPropagation();
                ntOpenTagMenu(td, type, e.clientX, e.clientY);
                return;
            }
        }
    }, true);

    const reportModal = document.getElementById('reportModal');
    const reportTypeBugBtn = document.getElementById('reportTypeBug');
    const reportTypeSugBtn = document.getElementById('reportTypeSug');
    const reportText = document.getElementById('reportText');
    const reportImagesBox = document.getElementById('reportImages');
    let reportType = 'bug';
    let reportImgs = [];

    function setReportType(t) {
        reportType = t;
        reportTypeBugBtn.classList.toggle('active', t === 'bug');
        reportTypeSugBtn.classList.toggle('active', t === 'suggestion');
    }
    reportTypeBugBtn.onclick = () => setReportType('bug');
    reportTypeSugBtn.onclick = () => setReportType('suggestion');

    function renderReportImages() {
        reportImagesBox.innerHTML = '';
        reportImgs.forEach((img, i) => {
            const w = document.createElement('div');
            w.className = 'report-img-wrap';
            w.innerHTML = `<img src="${img.dataUrl}"><button class="report-img-del" title="Убрать">✕</button>`;
            w.querySelector('.report-img-del').onclick = () => { reportImgs.splice(i, 1); renderReportImages(); };
            reportImagesBox.appendChild(w);
        });
    }

    document.getElementById('reportAddImgBtn').onclick = async () => {
        const url = await window.electronAPI.uploadImage();
        if (!url) return;
        const b64 = await window.electronAPI.readImageBase64(url);
        if (b64) { reportImgs.push({ dataUrl: b64 }); renderReportImages(); }
    };

    document.getElementById('reportShotBtn').onclick = async () => {
        const dataUrl = await window.electronAPI.captureWindow();
        if (dataUrl) { reportImgs.push({ dataUrl }); renderReportImages(); }
    };

    document.getElementById('reportCancelBtn').onclick = () => reportModal.classList.add('hidden');
    document.querySelector('.close-report-modal').onclick = () => reportModal.classList.add('hidden');

    document.getElementById('reportSendBtn').onclick = async () => {
        const text = reportText.value.trim();
        if (!text) { showToast('Опишите проблему или предложение', true); return; }
        if (!window.electronAPI.submitReport) { showToast('Канал отчётов ещё не подключён (нужна правка preload.js)', true); return; }
        const logs = (window.__monolithLogs || []).join('\n');
        const res = await window.electronAPI.submitReport({ type: reportType, text, images: reportImgs, logs });
        if (res && res.ok) {
            showToast('Отчёт сохранён ✅');
            reportText.value = '';
            reportImgs = [];
            renderReportImages();
            reportModal.classList.add('hidden');
        } else {
            showToast('Не удалось сохранить отчёт', true);
        }
    };

    document.getElementById('reportBtn')?.addEventListener('click', async () => {
        setReportType('bug');
        if (window.electronAPI.getReportsPath) {
            const p = await window.electronAPI.getReportsPath();
            document.getElementById('reportPathHint').textContent = '📁 Отчёты хранятся: ' + p;
        }
        reportModal.classList.remove('hidden');
    });
    // --- ГРАФ: клик по вершине открывает именно эту заметку ---
    (function () {
        const gc = document.getElementById('graphCanvas');
        if (!gc) return;
        let downPos = null;
        let downId = null;
        gc.addEventListener('mousedown', (e) => {
            downPos = { x: e.clientX, y: e.clientY };
            const r = gc.getBoundingClientRect();
            const node = graphNodeAt(e.clientX - r.left, e.clientY - r.top);
            downId = node ? node.id : null;
        });
        gc.addEventListener('mouseup', (e) => {
            graphDragNode = null;
            if (!downPos || !downId) return;
            const dist = Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y);
            const id = downId;
            downPos = null;
            downId = null;
            if (dist > 4) return; // это было перетаскивание — не открываем
            navigateToTab('notes');
            openNoteEditor(id);
            setTimeout(() => {
                const ed = document.getElementById('noteEditorView');
                if (ed && ed.classList.contains('hidden')) openNoteEditor(Number(id));
                if (ed && ed.classList.contains('hidden')) openNoteEditor(String(id));
            }, 60);
        });
    })();

    // --- ОКНО "О ПРОГРАММЕ" ---
        // === ФИНАЛЬНЫЙ БЛОКИРАТОР .block-toolbar над заметкой-таблицей ===
    (function () {
        function ntKill() {
            const sel = window.getSelection();
            const node = sel && sel.anchorNode ? sel.anchorNode : null;
            const el = node ? (node.nodeType === 1 ? node : node.parentElement) : null;
            const wrap = el && el.closest ? el.closest('.nt-table-wrap') : null;
            const inTable = !!(wrap && document.body.contains(wrap));
            document.querySelectorAll('.block-toolbar').forEach(t => {
                if (inTable) {
                    if (t.classList.contains('show')) t.classList.remove('show');
                    if (t.style.display !== 'none') t.style.setProperty('display', 'none', 'important');
                } else {
                    if (t.style.display === 'none') t.style.removeProperty('display');
                }
            });
        }
        document.addEventListener('mousedown', ntKill, true);
        document.addEventListener('mouseup', ntKill);
        document.addEventListener('click', ntKill, true);
        document.addEventListener('keydown', ntKill, true);
        document.addEventListener('selectionchange', ntKill);
        setInterval(ntKill, 400);
        const obs = new MutationObserver(ntKill);
        document.querySelectorAll('.block-toolbar').forEach(t => obs.observe(t, { attributes: true, attributeFilter: ['class', 'style'] }));
    })();

    const aboutModal = document.getElementById('aboutModal');
    document.getElementById('authorBtn').onclick = () => aboutModal.classList.remove('hidden');
    document.querySelector('.close-about-modal').onclick = () => aboutModal.classList.add('hidden');
        // --- Клик по затемнению закрывает любое модальное окно ---
    document.addEventListener('mousedown', (e) => {
        const t = e.target;
        if (t && t.classList && t.classList.contains('modal')) {
            t.classList.add('hidden');
        }
    });
});