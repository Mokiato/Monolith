// ============================================================
// main.js — точка входа бандла (esbuild собирает отсюда)
// Импортирует модули и отдаёт их легаси-ядру app.js через window
// ============================================================

import * as C from './constants';
import * as U from './utils';
import { bus } from './events';
import { store } from './state';
import * as UI from './ui';
import { initCalendar } from './features/calendar';
import { initAuthModule } from './features/auth';
import { initEditor } from './features/editor.js';
import { initNotes } from './features/notes';
import * as MD from './features/markdown';
import { initBoard } from './features/board';
import { initNoteSearch } from './features/noteSearch';
import { initQuickNote } from './features/quickNote';
import { initHotkeysHelp } from './features/hotkeysHelp';
import { initCity } from './features/city';
import { initFinance } from './features/finance';
// --- Экспорт в window для app.js ---
window.__initCalendar = initCalendar;
window.__initAuth = initAuthModule;
window.__initEditor = initEditor;
window.__initNotes = initNotes;
window.mdExport = MD;
window.__initBoard = initBoard;
window.__initNoteSearch = initNoteSearch;
window.__initQuickNote = initQuickNote;
window.__initHotkeysHelp = initHotkeysHelp;
window.__initCity = initCity;
window.__initFinance = initFinance;
window.bus = bus;
window.store = store;
Object.assign(window, {
    plural: U.plural,
    formatDate: U.formatDate,
    levelColor: U.levelColor,
    xpForLevelClient: U.xpForLevelClient,
    rankClient: U.rankClient,
    seasonalLogo: U.seasonalLogo,
    sizedSpan: U.sizedSpan,
    makeBlockToolbar: U.makeBlockToolbar,
    buildIconPicker: U.buildIconPicker,
    extractTags: U.extractTags,
    collectTags: U.collectTags,
    showToast: UI.showToast,
    showAchievementToast: UI.showAchievementToast,
    showLevelUpFx: UI.showLevelUpFx,
    updatePlate: UI.updatePlate,
    handleUnlocked: UI.handleUnlocked,
    promptDialog: UI.promptDialog,
    finishPrompt: UI.finishPrompt,
    confirmDialog: UI.confirmDialog,
    ICON_CATEGORIES: C.ICON_CATEGORIES,
    FORMAT_KEYS: C.FORMAT_KEYS,
    RANK_TITLES: C.RANK_TITLES,
    RANKS_CLIENT: C.RANKS_CLIENT,
    DEFAULT_AVATAR: C.DEFAULT_AVATAR
});