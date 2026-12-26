// Feature-модуль холста LearnNow для вкладки «Обучение» Monolith.
// Адаптировано из graph.js / state.js / page.js / ui.js LearnNow с опорой на
// точечный IPC API Monolith (electronAPI.learning). Весь жизненный цикл
// привязан к mont/unmount: обработчики вешаются при открытии вкладки и снимаются
// при уходе, повторный mount не дублирует их.

import { showToast, confirmDialog, promptDialog } from '../ui';

// ============================================================
// Константы холста (из LearnNow graph.js)
// ============================================================

export const LC_NODE_R = 46;          // радиус круга узла
export const LC_PAD = 10;             // отступ стрелки от края круга
export const LC_MIN_K = 0.15;
export const LC_MAX_K = 2.8;
export const LC_DRAG_THRESHOLD = 5;   // px, чтобы отличить клик от перетаскивания
export const LC_DEBOUNCE_MS = 300;    // debounce сохранения координат/правок

export type LCMode = 'learn' | 'edit';
export type LCTool = 'select' | 'add' | 'link' | 'delete';

export interface LCChapter {
    id: string;
    title: string;
    done: boolean;
    content: string;
    order: number;
}

export interface LCNode {
    id: string;
    title: string;
    subtitle: string;
    icon: string;
    iconColor: string;
    x: number;
    y: number;
    order: number;
    chapters?: LCChapter[];
    chapterCount?: number;
    doneCount?: number;
}

export interface LCLink {
    id: string;
    from: string;
    to: string;
    order: number;
}

export interface LCView {
    x: number;
    y: number;
    k: number;
}

export interface LCCanvasState {
    data: { nodes: LCNode[]; links: LCLink[] };
    view: LCView;
    mode: LCMode;
    tool: LCTool;
    linkFrom: string | null;
    selectedNode: string | null;
    hoverNode: string | null;
    filter: string | null;
}

export type LCEntityTargetType = 'note' | 'task';

export interface LCEntityTarget {
    state: 'available' | 'deleted' | 'missing';
    available: boolean;
    deleted: boolean;
    title: string;
    date?: string;
    start?: string;
    done?: boolean;
}

export interface LCEntityLink {
    id: string;
    nodeId: string;
    chapterId: string | null;
    targetType: LCEntityTargetType | string;
    targetId: string;
    linkType: string;
    createdAt?: string;
    target: LCEntityTarget;
}

export interface LCLinkTargets {
    notes: Array<{ id: string; title: string }>;
    tasks: Array<{ id: string; title: string; date?: string; start?: string; done?: boolean }>;
}

export interface LCApiLike {
    createTopic?: (input: { title?: string; subtitle?: string; icon?: string; iconColor?: string; x?: number; y?: number }) => Promise<unknown>;
    updateTopic?: (id: string, patch: Partial<LCNode>) => Promise<unknown>;
    deleteTopic?: (id: string) => Promise<unknown>;
    createLink?: (input: { from: string; to: string }) => Promise<unknown>;
    deleteLink?: (id: string) => Promise<unknown>;
    getTopic?: (nodeId: string) => Promise<unknown>;
    getEntityLinks?: (nodeId: string) => Promise<unknown>;
    getLinkTargets?: () => Promise<unknown>;
    createEntityLink?: (input: {
        nodeId: string;
        chapterId?: string | null;
        targetType: LCEntityTargetType;
        targetId: string;
        linkType: string;
    }) => Promise<unknown>;
    deleteEntityLink?: (id: string) => Promise<unknown>;
    setChapterDone?: (nodeId: string, chapterId: string, done: boolean) => Promise<unknown>;
    createChapter?: (nodeId: string, chapter: Partial<LCChapter>) => Promise<unknown>;
    updateChapter?: (nodeId: string, chapterId: string, patch: Partial<LCChapter>) => Promise<unknown>;
    deleteChapter?: (nodeId: string, chapterId: string) => Promise<unknown>;
    addImage?: () => Promise<unknown>;
    downloadImage?: (url: string) => Promise<unknown>;
    exportJson?: () => Promise<unknown>;
    importJson?: () => Promise<unknown>;
    exportBundle?: () => Promise<unknown>;
    importBundle?: () => Promise<unknown>;
    restoreSeed?: () => Promise<unknown>;
    openDataFolder?: () => Promise<unknown>;
}

// ============================================================
// Направления (цвета узлов). Адаптировано из LearnNow util.js.
// ============================================================

export const LC_DIRECTIONS = [
    { id: 'basics', name: 'Основы', color: '#eae2b7' },
    { id: 'security', name: 'Кибербезопасность', color: '#0077b6' },
    { id: 'analytics', name: 'Аналитика', color: '#f77f00' },
    { id: 'finance', name: 'Финансы', color: '#ffd60a' },
    { id: 'mgmt', name: 'Управление', color: '#30b0c7' },
    { id: 'auto', name: 'Автоматизация', color: '#af52de' },
    { id: 'ai', name: 'AI', color: '#0a9396' },
    { id: 'gamedev', name: 'Геймдев', color: '#d62828' },
];

const LCPREFIXES = (() => {
    const list: Array<{ dir: typeof LC_DIRECTIONS[number]; prefix: string }> = [];
    for (const d of LC_DIRECTIONS) {
        const prefixes = (d as any).prefixes || [];
        for (const p of prefixes) list.push({ dir: d, prefix: p });
    }
    list.sort((a, b) => b.prefix.length - a.prefix.length);
    return list;
})();

// prefixes по ID узлов (L0, L1 …), сохранили логику LearnNow для обратной совместимости с сидом.
const LC_ID_PREFIXES: Record<string, string> = {
    L0: 'basics', L1: 'basics', L2: 'security', L3: 'security', L4: 'analytics',
    L5: 'analytics', L6: 'finance', L7: 'finance', L8: 'mgmt', L9: 'mgmt',
    L10: 'auto', L11: 'auto', L12: 'ai', L13: 'ai', L14: 'gamedev',
};

export function lcDirectionOf(node: LCNode | null): { id: string; name: string; color: string } {
    if (!node) return LC_DIRECTIONS[0];
    if (node.iconColor) {
        const hit = LC_DIRECTIONS.find((d) => d.id === node.iconColor || d.color === node.iconColor);
        if (hit) return hit;
    }
    const id = String(node.id || '');
    const direct = LC_ID_PREFIXES[id];
    if (direct) {
        const hit = LC_DIRECTIONS.find((d) => d.id === direct);
        if (hit) return hit;
    }
    for (const { dir, prefix } of LCPREFIXES) {
        if (id.startsWith(prefix)) {
            const next = id.charAt(prefix.length);
            if (next >= '0' && next <= '9') return dir;
        }
    }
    return LC_DIRECTIONS[0];
}

// ============================================================
// Вспомогательные утилиты
// ============================================================

function clamp(v: number, a: number, b: number): number {
    return Math.min(b, Math.max(a, v));
}

function esc(s: unknown): string {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function $ (sel: string, root: HTMLElement | Document = document): HTMLElement | null {
    return (root as Document).querySelector(sel);
}
function $$ (sel: string, root: HTMLElement | Document = document): HTMLElement[] {
    return Array.from((root as Document).querySelectorAll(sel));
}

// цель ввода: обработка клавиш запрещена, если фокус в input/textarea/contenteditable или модалке
function lcIsTypingOrModal(e: KeyboardEvent): boolean {
    const t = e.target as HTMLElement | null;
    if (!t || typeof t.closest !== 'function') return false;
    const tag = (t.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
    if (t.isContentEditable) return true;
    if (t.closest('.lc-modal-backdrop:not(.hidden)') || t.closest('#promptModal:not(.hidden)')) return true;
    return false;
}

function toast(msg: string, err = false): void {
    showToast(msg, err);
}

// ============================================================
// Чистые функции графа (экспортируются для тестов)
// ============================================================

export function lcCreateState(nodes: LCNode[], links: LCLink[]): LCCanvasState {
    return {
        data: { nodes: [...nodes], links: [...links] },
        view: { x: 0, y: 0, k: 1 },
        mode: 'learn',
        tool: 'select',
        linkFrom: null,
        selectedNode: null,
        hoverNode: null,
        filter: null,
    };
}

export function lcNode(state: LCCanvasState, id: string): LCNode | null {
    return state.data.nodes.find((n) => n.id === id) || null;
}

export function lcHasLink(state: LCCanvasState, from: string, to: string): boolean {
    return state.data.links.some((l) => l.from === from && l.to === to);
}

export function lcAddNode(state: LCCanvasState, opts: { x: number; y: number; title?: string }): { state: LCCanvasState; node: LCNode } {
    const id = `n_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const node: LCNode = {
        id,
        title: opts.title || 'Новая тема',
        subtitle: '',
        icon: 'book',
        iconColor: '',
        x: Math.round(opts.x),
        y: Math.round(opts.y),
        order: state.data.nodes.length,
    };
    return {
        state: {
            ...state,
            data: { ...state.data, nodes: [...state.data.nodes, node] },
        },
        node,
    };
}

export function lcAddLink(state: LCCanvasState, from: string, to: string): { state: LCCanvasState; link: LCLink } | null {
    if (from === to || lcHasLink(state, from, to)) return null;
    const id = `e_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const link: LCLink = { id, from, to, order: state.data.links.length };
    return {
        state: {
            ...state,
            data: { ...state.data, links: [...state.data.links, link] },
        },
        link,
    };
}

export function lcRemoveLink(state: LCCanvasState, id: string): LCCanvasState {
    return {
        ...state,
        data: { ...state.data, links: state.data.links.filter((l) => l.id !== id) },
    };
}

export function lcRemoveNode(state: LCCanvasState, id: string): LCCanvasState {
    return {
        ...state,
        data: {
            nodes: state.data.nodes.filter((n) => n.id !== id),
            links: state.data.links.filter((l) => l.from !== id && l.to !== id),
        },
    };
}

export function lcMoveNode(state: LCCanvasState, id: string, x: number, y: number): LCCanvasState {
    return {
        ...state,
        data: {
            ...state.data,
            nodes: state.data.nodes.map((n) => (n.id === id ? { ...n, x: Math.round(x), y: Math.round(y) } : n)),
        },
    };
}

export function lcZoomAt(state: LCCanvasState, factor: number, cx: number | null, cy: number | null, rect: DOMRect): LCView {
    const v = state.view;
    const nk = clamp(v.k * factor, LC_MIN_K, LC_MAX_K);
    if (nk === v.k) return v;
    const px = cx == null ? rect.width / 2 : cx - rect.left;
    const py = cy == null ? rect.height / 2 : cy - rect.top;
    const nx = px - (px - v.x) * (nk / v.k);
    const ny = py - (py - v.y) * (nk / v.k);
    return { x: nx, y: ny, k: nk };
}

export function lcPan(state: LCCanvasState, dx: number, dy: number): LCView {
    const v = state.view;
    return { x: v.x + dx, y: v.y + dy, k: v.k };
}

export function lcResetView(state: LCCanvasState, rect: DOMRect): LCView {
    const nodes = state.data.nodes;
    const v = { ...state.view, k: 1 };
    if (!nodes.length) return { ...v, x: rect.width / 2, y: rect.height / 2 };
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const n of nodes) {
        minX = Math.min(minX, n.x - 150); maxX = Math.max(maxX, n.x + 150);
        minY = Math.min(minY, n.y - 70); maxY = Math.max(maxY, n.y + 100);
    }
    const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
    const w = maxX - minX, h = maxY - minY;
    const k = clamp(Math.min(rect.width / (w + 260), (rect.height - 120) / (h + 220)), LC_MIN_K, 1.05);
    return { x: rect.width / 2 - cx * k, y: rect.height / 2 - cy * k + 14, k };
}

export function lcInitialView(state: LCCanvasState, rect: DOMRect): LCView {
    const k = 0.62;
    return { x: rect.width / 2 - 1000 * k, y: Math.min(165, rect.height * 0.18), k };
}

export function lcProgressOf(node: LCNode): { total: number; done: number; percent: number } {
    if (node.chapters && node.chapters.length) {
        const chapters = node.chapters;
        const total = chapters.length;
        const done = chapters.filter((c) => c.done).length;
        const percent = total ? Math.round((done / total) * 100) : 0;
        return { total, done, percent };
    }
    const total = node.chapterCount || 0;
    const done = node.doneCount || 0;
    const percent = total ? Math.round((done / total) * 100) : 0;
    return { total, done, percent };
}

export function lcOverall(state: LCCanvasState): { total: number; done: number; percent: number } {
    let total = 0, done = 0;
    for (const n of state.data.nodes) {
        if (n.chapters && n.chapters.length) {
            for (const c of n.chapters) { total++; if (c.done) done++; }
        } else {
            total += n.chapterCount || 0;
            done += n.doneCount || 0;
        }
    }
    return { total, done, percent: total ? Math.round((done / total) * 100) : 0 };
}

// Меняет порядок глав и нормализует поле order (0..n-1). Возвращает новый массив
// или null, если перестановка не требуется/невозможна.
export function lcReorderChapters(chapters: LCChapter[], dragId: string, targetId: string, before: boolean): LCChapter[] | null {
    if (!dragId || !targetId || dragId === targetId) return null;
    const list = chapters.map((c) => ({ ...c }));
    const from = list.findIndex((c) => c.id === dragId);
    if (from < 0 || !list.some((c) => c.id === targetId)) return null;
    const [moved] = list.splice(from, 1);
    let insertAt = list.findIndex((c) => c.id === targetId);
    if (insertAt < 0) insertAt = list.length;
    if (!before) insertAt += 1;
    list.splice(insertAt, 0, moved);
    return list.map((c, index) => ({ ...c, order: index }));
}

export function lcMoveChapterBy(chapters: LCChapter[], chapterId: string, dir: -1 | 1): LCChapter[] | null {
    const from = chapters.findIndex((c) => c.id === chapterId);
    if (from < 0) return null;
    const to = from + dir;
    if (to < 0 || to >= chapters.length) return null;
    const list = chapters.map((c) => ({ ...c }));
    const [moved] = list.splice(from, 1);
    list.splice(to, 0, moved);
    return list.map((c, index) => ({ ...c, order: index }));
}

// ============================================================
// SVG-спрайт иконок (внедряется в DOM, чтобы не править index.html)
// ============================================================

const LC_SPRITE_ID = 'lc-sprite';
const lcSpriteHtml = (): string => `<svg id="${LC_SPRITE_ID}" width="0" height="0" style="position:absolute;overflow:hidden" aria-hidden="true">
<defs>
${['book','cpu','terminal','code','db','globe','shield','lock','key','bolt','gear','flask','gamepad','target','doc','chart','cloud','network','rocket','star','users','layers','home','clock','flag','search','map','palette','moon','sun','bold','italic','underline','h1','h2','align-left','align-center','align-right','chevron','back','download','upload','info','help','reset','pencil','folder','link','plus','x','check','trash','dots'].map((name) => {
    const d = LC_ICON_PATHS[name];
    return `  <symbol id="ic-${name}" viewBox="0 0 24 24">${d ? `<path d="${d}"/>` : ''}</symbol>`;
}).join('\n')}
</defs>
</svg>`;

const LC_ICON_PATHS: Record<string, string> = {
    book: 'M12 6.6C10 5 7.4 4.2 4 4.2v13.6c3.4 0 6 .8 8 2.4 2-1.6 4.6-2.4 8-2.4V4.2c-3.4 0-6 .8-8 2.4zM12 6.6v13.6',
    cpu: 'M6 6h12v12H6zM9.5 9.5h5v5h-5zM9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3',
    terminal: 'M3 4.5h18v15H3zM7 9.5l3 2.8-3 2.8M12.5 15h4.5',
    code: 'M8.5 8L4.5 12l4 4M15.5 8l4 4-4 4M13.5 5.5l-3 13',
    db: 'M4.5 5.4v6.6c0 1.4 3.4 2.6 7.5 2.6s7.5-1.2 7.5-2.6V5.4M4.5 12v6.6c0 1.4 3.4 2.6 7.5 2.6s7.5-1.2 7.5-2.6V12M12 5.4c-1.4 0-3.4 1.2-7.5 2.6v-6.6C8.6 4.2 10.6 5.4 12 5.4',
    globe: 'M3.5 12h17M12 3.5c2.5 2.3 3.8 5.1 3.8 8.5s-1.3 6.2-3.8 8.5c-2.5-2.3-3.8-5.1-3.8-8.5S9.5 5.8 12 3.5zM12 12c4.7 0 8.5-3.8 8.5-8.5S16.7 3.5 12 3.5',
    shield: 'M12 3l7.5 2.8V12c0 4.6-3.1 7.7-7.5 9.2C7.6 19.7 4.5 16.6 4.5 12V5.8zM9 11.8l2.2 2.2 3.8-4',
    lock: 'M5 10.5h14v9.5H5zM8 10.5V8a4 4 0 0 1 8 0v2.5M12 14.5v2',
    key: 'M8 15.5a4 4 0 1 1 0-8 4 4 0 0 1 0 8M11 12.5l8.5-8.5M16.5 7l3 3',
    bolt: 'M13 2.5L4.5 13.5H11L10 21.5l8.5-11H12z',
    gear: 'M12 2.5v2.5M12 19v2.5M2.5 12h2.5M19 12h2.5M5.3 5.3l1.8 1.8M16.9 16.9l1.8 1.8M18.7 5.3l-1.8 1.8M7.1 16.9l-1.8 1.8M12 12a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4',
    flask: 'M9.5 3.5h5M10.5 3.5v5.6L5 18a2.1 2.1 0 0 0 1.9 3h10.2A2.1 2.1 0 0 0 19 18l-5.5-8.9V3.5M7.5 15h9',
    gamepad: 'M7 8h10a4.6 4.6 0 0 1 4.5 5.5l-.7 3.5a2.7 2.7 0 0 1-4.7 1.2L14.8 16H9.2l-1.3 2.2a2.7 2.7 0 0 1-4.7-1.2l-.7-3.5A4.6 4.6 0 0 1 7 8zM8 11v4M6 13h4M15.5 12h.01M17.8 14h.01',
    target: 'M12 12a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17zM12 12a4.8 4.8 0 1 0 0-9.6 4.8 4.8 0 0 0 0 9.6zM12 12a1.2 1.2 0 1 0 0-2.4 1.2 1.2 0 0 0 0 2.4z',
    doc: 'M7 3.5h6.5l4 4v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2zM13.5 3.5v4h4M8.5 12h7M8.5 15.5h7',
    chart: 'M4 20V11M10 20V4.5M16 20v-8.5M21 20H3',
    cloud: 'M7 18.5h10.5a3.6 3.6 0 0 0 .6-7.1 5.6 5.6 0 0 0-11-1.3A4.3 4.3 0 0 0 7 18.5z',
    network: 'M12 5a2.4 2.4 0 1 0 0 4.8 2.4 2.4 0 0 0 0-4.8zM5 18.5a2.4 2.4 0 1 0 0 4.8 2.4 2.4 0 0 0 0-4.8zM19 18.5a2.4 2.4 0 1 0 0 4.8 2.4 2.4 0 0 0 0-4.8zM12 7.4v4.1M12 11.5l6.3 4.9M12 11.5l-6.3 4.9',
    rocket: 'M12 2.5c3.2 2 5.2 5.7 5.2 10.2l-2.6 3.3h-5.2l-2.6-3.3c0-4.5 2-8.2 5.2-10.2zM12 9a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2zM7 12.5l2.5 2.5M4.5 15l1.4-3.6M17 12.5l-2.5 2.5M19.5 15l-1.4-3.6M12 16v4',
    star: 'M12 3.2l2.7 5.5 6 .9-4.3 4.2 1 6-5.4-2.8L6.6 19.8l1-6L3.3 9.6l6-.9z',
    users: 'M9 8a3.2 3.2 0 1 1 0-6.4 3.2 3.2 0 0 1 0 6.4M3.2 19.5c.6-3.2 2.9-4.8 5.8-4.8s5.2 1.6 5.8 4.8M16.2 9.3a2.8 2.8 0 1 0 0-5.6 2.8 2.8 0 0 0 0 5.6M17.5 14.9c1.9.5 3.1 1.9 3.5 4.1',
    layers: 'M12 3l9 4.7-9 4.7-9-4.7zM3 12.3l9 4.7 9-4.7M3 16.6l9 4.7 9-4.7',
    home: 'M4 11l8-7.2 8 7.2M6 9.6V20h12V9.6',
    clock: 'M12 12a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17zM12 7v5.2l3.4 2',
    flag: 'M5.5 21V4M5.5 4.5c4-2 7.5 1.9 13.5 0v9.5c-6 1.9-9.5-2-13.5 0',
    search: 'M11 11a7 7 0 1 1 0-14 7 7 0 0 1 0 14M16.2 16.2l4.8 4.8',
    map: 'M3.5 6.5L9 4l6 2.5L20.5 4v13.5L15 20l-6-2.5L3.5 20zM9 4v16M15 6.5v13.5',
    palette: 'M12 3.5a8.5 8.5 0 1 0 0 17c1.3 0 2-.9 2-1.9 0-.9-.6-1.4-.6-2.3 0-1 .8-1.8 1.9-1.8h2.2c1.7 0 3-1.3 3-3.1C20.5 6.8 16.7 3.5 12 3.5zM7.8 11a1 1 0 1 0 0-2 1 1 0 0 0 0 2zM10.5 7.4a1 1 0 1 0 0-2 1 1 0 0 0 0 2zM14.5 7.6a1 1 0 1 0 0-2 1 1 0 0 0 0 2z',
    moon: 'M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z',
    sun: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM12 2.5v2.2M12 19.3v2.2M4.2 4.2l1.6 1.6M18.2 18.2l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.2 19.8l1.6-1.6M18.2 5.8l1.6-1.6',
    bold: 'M7 5h5.2a3.4 3.4 0 1 1 0 6.8H7zM7 11.8h6a3.6 3.6 0 1 1 0 7.2H7z',
    italic: 'M14.5 5h4.5M5 19h4.5M14.5 5l-4 14',
    underline: 'M7 4v7.5a5 5 0 1 0 10 0V4M5 20h14',
    h1: 'M4 6v12M4 12h6.5M10.5 6v12',
    h2: 'M4 6v12M4 12h6.5M10.5 6v12',
    'align-left': 'M4 6h16M4 10h10M4 14h16M4 18h10',
    'align-center': 'M4 6h16M7 10h10M4 14h16M7 18h10',
    'align-right': 'M4 6h16M10 10h10M4 14h16M10 18h10',
    chevron: 'M9 6l6 6-6 6',
    back: 'M14.5 5.5L8 12l6.5 6.5',
    download: 'M12 4v11M7.5 11l4.5 4.5 4.5-4.5M5 20h14',
    upload: 'M12 15V4M7.5 8l4.5-4.5 4.5 4.5M5 20h14',
    info: 'M12 12a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17zM12 11v5M12 7.8h.01',
    help: 'M12 12a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17zM9.6 9.2a2.5 2.5 0 1 1 4.9.7c0 1.7-2.5 2-2.5 3.6z',
    reset: 'M4.5 12a7.5 7.5 0 1 0 2.2-5.3M4.5 4.5v3.7h3.7',
    pencil: 'M4 20l.9-3.9 9.5-9.5a2 2 0 1 1 2.8 2.8l-9.5 9.5zM14.5 6.5l3 3',
    folder: 'M3.5 7.5a2 2 0 0 1 2-2h4l2 2.3h7a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z',
    link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 1 0-5.7-5.7l-1.2 1.2M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 1 0 5.7 5.7l1.2-1.2',
    plus: 'M12 5v14M5 12h14',
    x: 'M6 6l12 12M18 6L6 18',
    check: 'M5 12.5l4.5 4.5L19 7.5',
    trash: 'M4.5 6.5h15M9.5 6.5V5a1.5 1.5 0 0 1 1.5-1.5h2a1.5 1.5 0 0 1 1.5 1.5v1.5M6.5 6.5l.8 12a2 2 0 0 0 2 1.8h5.4a2 2 0 0 0 2-1.8l.8-12M10 10.5v5.5M14 10.5v5.5',
    dots: 'M5 12a1.4 1.4 0 1 1 0-2.8 1.4 1.4 0 0 1 0 2.8zM12 12a1.4 1.4 0 1 1 0-2.8 1.4 1.4 0 0 1 0 2.8zM19 12a1.4 1.4 0 1 1 0-2.8 1.4 1.4 0 0 1 0 2.8z',
};

// иконка по умолчанию, если узел не задал иконку
function lcIconHtml(iconId: string, cls = ''): string {
    const id = LC_ICON_PATHS[iconId] ? iconId : 'book';
    return `<svg class="ic ${cls}"><use href="#ic-${id}"/></svg>`;
}

// ============================================================
// Контроллер холста
// ============================================================

export interface LCCanvasOptions {
    root: HTMLElement;              // #learningView (вкладка Обучение)
    getApi: () => LCApiLike | null; // resolves electronAPI.learning
    onReload?: () => void;          // перезагрузка графа после импорта/возврата набора
    onOpenEntity?: (targetType: LCEntityTargetType, targetId: string) => boolean | void;
}

export interface LCCanvasController {
    mount: () => void;
    unmount: () => void;
    render: (summary: { nodes: any[]; links: any[] }) => void;
    isMounted: () => boolean;
    getState: () => LCCanvasState;
}

export function createLearningCanvas(options: LCCanvasOptions): LCCanvasController {
    const { root, getApi, onReload } = options;
    const view = root.querySelector('#learningView') as HTMLElement | null;
    if (!view) {
        // можно создать контроллер, но render не сможет встроиться
    }

    let mounted = false;
    let state: LCCanvasState = lcCreateState([], []);

    // DOM-refs
    let shell: HTMLElement;
    let canvasEl: HTMLElement;
    let worldEl: HTMLElement;
    let edgesSvg: SVGElement;
    let edgeList: SVGElement;
    let nodesEl: HTMLElement;
    let topbarEl: HTMLElement;
    let modeSeg: HTMLElement;
    let statEl: HTMLElement;
    let editToolbar: HTMLElement;
    let pageEl: HTMLElement;
    let pageInner: HTMLElement;
    let pageBack: HTMLElement;
    let pageActions: HTMLElement;
    let ctxMenu: HTMLElement;
    let iconPicker: HTMLElement;
    let modalBackdrop: HTMLElement;
    let modalCard: HTMLElement;
    let toastEl: HTMLElement;

    // узлы -> DOM
    const nodeEls = new Map<string, HTMLElement>();
    const edgeEls = new Map<string, SVGElement>();

    // drag / pan state
    const Pan = { active: false, startX: 0, startY: 0, vx: 0, vy: 0, justPanned: false, moved: false };
    let drag: { id: string; el: HTMLElement; x: number; y: number; sx: number; sy: number; moved: boolean; editing: boolean } | null = null;

    // pending saves
    let dirtyPositions = new Map<string, { x: number; y: number }>();
    let positionTimer: any = null;
    let editTimer: any = null;
    const pendingEdits = new Map<string, () => void>();
    let windowBlurHandler: (() => void) | null = null;

    // Новые темы до подтверждения сервером: локальный id ещё не существует в БД.
    const pendingNodeIds = new Set<string>();
    const removedPendingNodeIds = new Set<string>();

    // api resolve (лениво, с кэшем)
    let apiCache: LCApiLike | null = null;
    let apiCacheTtl = 0;
    function resolveApi(): LCApiLike | null {
        const now = Date.now();
        if (apiCache && now - apiCacheTtl < 5000) return apiCache;
        try {
            const a = getApi ? getApi() : null;
            apiCache = a && typeof a.createTopic === 'function' ? a : null;
            apiCacheTtl = now;
            return apiCache;
        } catch (_) {
            return null;
        }
    }

    function apiFailure(message: string, detail?: any): void {
        const code = detail && typeof detail === 'object' && typeof detail.error === 'string' ? detail.error : '';
        toast(code ? `${message}: ${code}` : message);
        if (detail) console.error('[learning canvas]', message, detail);
    }

    // Единая обработка точечных IPC-вызовов: ошибка не откатывает локальное
    // состояние, а показывает пользователю сообщение.
    function apiCall(run: () => Promise<any>, message: string, onOk?: (res: any) => void, onError?: (detail?: any) => void): void {
        try {
            Promise.resolve(run())
                .then((res: any) => {
                    if (!res || res.ok !== true) {
                        apiFailure(message, res);
                        if (onError) onError(res);
                        return;
                    }
                    if (onOk) onOk(res);
                })
                .catch((err: any) => {
                    apiFailure(message, err);
                    if (onError) onError(err);
                });
        } catch (err) {
            apiFailure(message, err);
            if (onError) onError(err);
        }
    }

    // ============================================================
    // преобразование координат / трансформация
    // ============================================================

    function toWorld(clientX: number, clientY: number): { x: number; y: number } {
        const rect = canvasEl.getBoundingClientRect();
        const v = state.view;
        return { x: (clientX - rect.left - v.x) / v.k, y: (clientY - rect.top - v.y) / v.k };
    }

    function applyTransform(): void {
        const v = state.view;
        worldEl.style.transform = `translate(${v.x}px,${v.y}px) scale(${v.k})`;
        const rect = canvasEl.getBoundingClientRect();
        canvasEl.style.backgroundSize = `${26 * v.k}px ${26 * v.k}px`;
        canvasEl.style.backgroundPosition = `${v.x}px ${v.y}px`;
        if (shell) shell.classList.toggle('lc-labels-hidden', v.k < 0.42);
    }

    function updateModeSeg(): void {
        if (!modeSeg) return;
        const buttons = Array.from(modeSeg.querySelectorAll('button')) as HTMLElement[];
        let activeBtn: HTMLElement | null = null;
        for (const b of buttons) {
            const active = b.dataset.mode === state.mode;
            b.classList.toggle('active', active);
            b.setAttribute('aria-selected', active ? 'true' : 'false');
            if (active) activeBtn = b;
        }
        if (activeBtn) {
            modeSeg.style.setProperty('--lc-seg-w', activeBtn.offsetWidth + 'px');
            modeSeg.style.setProperty('--lc-seg-x', activeBtn.offsetLeft + 'px');
        }
    }

    function zoomAt(factor: number, cx: number | null, cy: number | null): void {
        state = { ...state, view: lcZoomAt(state, factor, cx, cy, canvasEl.getBoundingClientRect()) };
        applyTransform();
    }

    function zoomBy(factor: number): void { zoomAt(factor, null, null); }

    function resetView(): void {
        state = { ...state, view: lcResetView(state, canvasEl.getBoundingClientRect()) };
        applyTransform();
    }

    function initialView(): void {
        state = { ...state, view: lcInitialView(state, canvasEl.getBoundingClientRect()) };
        applyTransform();
    }

    function graphBounds(): { minX: number; minY: number; maxX: number; maxY: number } | null {
        const nodes = state.data.nodes;
        if (!nodes.length) return null;
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const n of nodes) {
            minX = Math.min(minX, n.x - 150); maxX = Math.max(maxX, n.x + 150);
            minY = Math.min(minY, n.y - 70); maxY = Math.max(maxY, n.y + 100);
        }
        return { minX, minY, maxX, maxY };
    }

    // ============================================================
    // рендер
    // ============================================================

    function rebuild(): void {
        nodesEl.innerHTML = '';
        nodeEls.clear();
        for (const n of state.data.nodes) {
            const el = buildNode(n);
            nodesEl.appendChild(el);
            nodeEls.set(n.id, el);
        }
        renderEdges();
        updateNodeStyles();
        if (state.mode === 'edit') refreshEditUI();
    }

    function buildNode(n: LCNode): HTMLElement {
        const el = document.createElement('div');
        el.className = 'lc-node';
        el.dataset.id = n.id;
        const dir = lcDirectionOf(n);
        el.style.left = n.x + 'px';
        el.style.top = n.y + 'px';
        el.style.setProperty('--lc-node-color', dir.color);
        el.innerHTML =
            `<div class="lc-node-disc">${lcIconHtml(n.icon)}</div>` +
            `<div class="lc-node-badge"></div>` +
            `<div class="lc-node-label"><span class="t">${esc(n.title || 'Без названия')}</span></div>`;
        return el;
    }

    function renderEdges(): void {
        const links = state.data.links || [];
        const alive = new Set<string>();
        for (const l of links) {
            alive.add(l.id);
            let g = edgeEls.get(l.id);
            if (!g) {
                g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
                g.dataset.id = l.id;
                const hit = document.createElementNS('http://www.w3.org/2000/svg', 'path');
                hit.setAttribute('class', 'lc-edge-hit');
                const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
                path.setAttribute('class', 'lc-edge-path');
                g.appendChild(hit);
                g.appendChild(path);
                edgeList.appendChild(g);
                edgeEls.set(l.id, g);
            }
        }
        for (const [id, g] of Array.from(edgeEls)) {
            if (!alive.has(id)) { g.remove(); edgeEls.delete(id); }
        }
        updateEdgeGeometry();
        updateEdgeStyles();
    }

    function updateEdgeGeometry(): void {
        for (const l of state.data.links || []) {
            const g = edgeEls.get(l.id);
            if (!g) continue;
            const a = lcNode(state, l.from), b = lcNode(state, l.to);
            if (!a || !b) { g.style.display = 'none'; continue; }
            g.style.display = '';
            const dx = b.x - a.x, dy = b.y - a.y;
            const dist = Math.hypot(dx, dy) || 1;
            const ux = dx / dist, uy = dy / dist;
            const x1 = a.x + ux * (LC_NODE_R + 4), y1 = a.y + uy * (LC_NODE_R + 4);
            const x2 = b.x - ux * (LC_NODE_R + LC_PAD), y2 = b.y - uy * (LC_NODE_R + LC_PAD);
            const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} L ${x2.toFixed(1)} ${y2.toFixed(1)}`;
            const [hit, path] = g.children as unknown as [SVGPathElement, SVGPathElement];
            hit.setAttribute('d', d);
            path.setAttribute('d', d);
            path.setAttribute('marker-end', 'url(#lc-arrow)');
        }
    }

    function updateEdgeStyles(): void {
        const hoverNode = state.hoverNode;
        for (const l of state.data.links || []) {
            const g = edgeEls.get(l.id);
            if (!g) continue;
            const path = g.children[1] as SVGPathElement;
            const active = !!hoverNode && (l.from === hoverNode || l.to === hoverNode);
            path.classList.toggle('lc-edge-active', active);
            path.setAttribute('marker-end', active ? 'url(#lc-arrow-blue)' : 'url(#lc-arrow)');
            let dim = false;
            if (state.filter) {
                const a = lcNode(state, l.from);
                const b = lcNode(state, l.to);
                const da = a ? lcDirectionOf(a).id : null;
                const db = b ? lcDirectionOf(b).id : null;
                if (da !== state.filter || db !== state.filter) dim = true;
            }
            g.classList.toggle('lc-dimmed', dim);
        }
    }

    function updateNodeStyles(): void {
        for (const n of state.data.nodes) {
            const el = nodeEls.get(n.id);
            if (!el) continue;
            const dir = lcDirectionOf(n);
            el.style.setProperty('--lc-node-color', dir.color);
            el.classList.toggle('lc-dimmed', !!(state.filter && dir.id !== state.filter));
            el.classList.toggle('lc-selected', state.mode === 'edit' && state.selectedNode === n.id);
            const p = lcProgressOf(n);
            const has = p.total > 0 && p.percent > 0;
            el.classList.toggle('lc-done', p.percent >= 100);
            el.classList.toggle('lc-has-progress', has && p.percent < 100);
            const badge = el.querySelector('.lc-node-badge') as HTMLElement | null;
            if (badge) {
                if (has) {
                    badge.textContent = p.percent >= 100 ? '✓' : p.percent + '%';
                    badge.style.display = '';
                } else {
                    badge.style.display = 'none';
                }
            }
        }
    }

    function updateNodeLabel(n: LCNode): void {
        const el = nodeEls.get(n.id);
        if (!el) return;
        const t = el.querySelector('.lc-node-label .t');
        if (t) t.textContent = n.title || 'Без названия';
        const disc = el.querySelector('.lc-node-disc');
        if (disc) disc.innerHTML = lcIconHtml(n.icon);
    }

    function moveNodeEl(n: LCNode): void {
        const el = nodeEls.get(n.id);
        if (el) { el.style.left = n.x + 'px'; el.style.top = n.y + 'px'; }
    }

    function updateStats(): void {
        const o = lcOverall(state);
        if (statEl) statEl.textContent = o.percent + '%';
    }

    // ============================================================
    // указатель (холст)
    // ============================================================

    function bindPointer(): void {
        const c = canvasEl;

        c.addEventListener('pointerdown', (e: PointerEvent) => {
            if ((e.target as HTMLElement).closest('#lc-page, #lc-topbar, #lc-edit-toolbar, .lc-menu, .lc-modal-backdrop, .lc-picker')) return;
            const nodeElDom = (e.target as HTMLElement).closest('.lc-node') as HTMLElement | null;
            const edgeG = (e.target as HTMLElement).closest('#lc-edges g') as HTMLElement | null;
            const onEmpty = !nodeElDom && !edgeG;

            // средняя кнопка — всегда панорамирование; ПКМ — по всему холсту, кроме узлов
            if (e.button === 1 || (e.button === 2 && !nodeElDom)) {
                startPan(e);
                e.preventDefault();
                return;
            }
            if (e.button === 0) {
                if (nodeElDom) {
                    const id = nodeElDom.dataset.id!;
                    if (state.mode === 'edit' && state.tool === 'delete') { removeNode(id); return; }
                    if (state.mode === 'edit' && state.tool === 'link') {
                        handleLinkClick(id);
                        return;
                    }
                    if (state.mode === 'edit' && state.tool === 'select') {
                        startNodeDrag(e, nodeElDom, id);
                        return;
                    }
                    if (state.mode === 'learn') {
                        startNodeClick(e, nodeElDom, id);
                        return;
                    }
                    return;
                }
                if (state.mode === 'learn') {
                    startPan(e);
                    return;
                }
                if (state.tool === 'add') {
                    addNodeAtWorld(toWorld(e.clientX, e.clientY));
                    setTool('select');
                    return;
                }
                if (state.tool === 'link' && state.linkFrom) {
                    clearLinkFrom();
                    return;
                }
                selectNode(null);
                return;
            }
        });

        c.addEventListener('contextmenu', (e: MouseEvent) => {
            const nodeElDom = (e.target as HTMLElement).closest('.lc-node') as HTMLElement | null;
            const edgeG = (e.target as HTMLElement).closest('#lc-edges g') as HTMLElement | null;
            e.preventDefault();
            if (Pan.justPanned) { Pan.justPanned = false; return; }
            if (state.mode === 'learn') {
                if (nodeElDom) {
                    const n = lcNode(state, nodeElDom.dataset.id!);
                    if (n) openNodeMenu(e.clientX, e.clientY, n, false);
                }
                return;
            }
            if (nodeElDom) {
                const n = lcNode(state, nodeElDom.dataset.id!);
                if (n) { selectNode(n.id); openNodeMenu(e.clientX, e.clientY, n, true); }
            } else if (edgeG) {
                openEdgeMenu(e.clientX, e.clientY, edgeG.dataset.id!);
            } else if (!(e.target as HTMLElement).closest('.lc-node') && !(e.target as HTMLElement).closest('#lc-edges g')) {
                openCanvasMenu(e.clientX, e.clientY, toWorld(e.clientX, e.clientY));
            }
        });

        c.addEventListener('pointermove', (e: PointerEvent) => {
            if (Pan.active) { onPanMove(e); return; }
            if (drag) { onNodeDragMove(e); return; }
            const nodeElDom = (e.target as HTMLElement).closest('.lc-node') as HTMLElement | null;
            const id = nodeElDom ? nodeElDom.dataset.id || null : null;
            if (id !== state.hoverNode) {
                state = { ...state, hoverNode: id };
                updateEdgeStyles();
            }
        });

        const finish = (e: PointerEvent) => {
            if (Pan.active) endPan(e);
            if (drag) endNodeDrag(e);
        };
        c.addEventListener('pointerup', finish);
        c.addEventListener('pointercancel', finish);
        if (windowBlurHandler) {
            window.removeEventListener('blur', windowBlurHandler);
            windowBlurHandler = null;
        }
        windowBlurHandler = () => {
            if (Pan.active) { Pan.active = false; canvasEl.classList.remove('lc-panning'); }
            if (drag) {
                const d = drag;
                drag = null;
                if (d.editing) d.el.classList.remove('lc-dragging');
            }
        };
        window.addEventListener('blur', windowBlurHandler);

        c.addEventListener('dblclick', (e: MouseEvent) => {
            const under = document.elementFromPoint(e.clientX, e.clientY);
            const onNode = under ? (under.closest('.lc-node') as HTMLElement | null) : null;
            if (onNode) {
                if (state.mode === 'edit' && state.tool !== 'add' && state.tool !== 'delete') openTopic(onNode.dataset.id!);
                return;
            }
            if (state.mode === 'edit') return;
            zoomAt(1.5, e.clientX, e.clientY);
        });

        c.addEventListener('click', (e: MouseEvent) => {
            if (state.mode !== 'edit') return;
            const under = document.elementFromPoint(e.clientX, e.clientY);
            const edgeG = under ? (under.closest('#lc-edges g') as HTMLElement | null) : null;
            if (edgeG) openEdgeMenu(e.clientX, e.clientY, edgeG.dataset.id!);
        });
    }

    // ============================================================
    // панорамирование / зум
    // ============================================================

    function startPan(e: PointerEvent | MouseEvent): void {
        Pan.justPanned = false;
        Pan.moved = false;
        Pan.active = true;
        Pan.startX = e.clientX; Pan.startY = e.clientY;
        Pan.vx = state.view.x; Pan.vy = state.view.y;
        canvasEl.classList.add('lc-panning');
        if (drag) drag = null;
        try { canvasEl.setPointerCapture((e as PointerEvent).pointerId); } catch (_) {}
        closeMenus();
    }

    function onPanMove(e: PointerEvent): void {
        if (!Pan.active) return;
        const dx = e.clientX - Pan.startX, dy = e.clientY - Pan.startY;
        if (!Pan.moved && Math.hypot(dx, dy) > 4) {
            Pan.moved = true;
            Pan.justPanned = true;
            closeMenus();
        }
        state = { ...state, view: lcPan(state, dx, dy) };
        Pan.startX = e.clientX; Pan.startY = e.clientY;
        applyTransform();
    }

    function endPan(e: PointerEvent): void {
        Pan.active = false;
        canvasEl.classList.remove('lc-panning');
        try { canvasEl.releasePointerCapture((e as PointerEvent).pointerId); } catch (_) {}
        if (Pan.justPanned) setTimeout(() => { Pan.justPanned = false; }, 350);
    }

    function bindWheel(): void {
        canvasEl.addEventListener('wheel', (e: WheelEvent) => {
            if ((e.target as HTMLElement).closest('#lc-page')) return;
            e.preventDefault();
            const delta = e.deltaY;
            const intensity = e.ctrlKey ? 0.012 : 0.0018;
            const factor = Math.exp(-delta * intensity);
            zoomAt(factor, e.clientX, e.clientY);
            closeMenus();
        }, { passive: false });
    }

    // ============================================================
    // клик / перетаскивание узла
    // ============================================================

    function startNodeClick(e: PointerEvent, el: HTMLElement, id: string): void {
        const st = { id, el, x: e.clientX, y: e.clientY, moved: false };
        drag = st as any;
        try { canvasEl.setPointerCapture(e.pointerId); } catch (_) {}
    }

    function startNodeDrag(e: PointerEvent, el: HTMLElement, id: string): void {
        const n = lcNode(state, id);
        if (!n) return;
        const st = { id, el, x: e.clientX, y: e.clientY, sx: n.x, sy: n.y, moved: false, editing: true };
        drag = st;
        try { canvasEl.setPointerCapture(e.pointerId); } catch (_) {}
        closeMenus();
    }

    function onNodeDragMove(e: PointerEvent): void {
        const d = drag;
        if (!d) return;
        const dx = e.clientX - d.x, dy = e.clientY - d.y;
        if (!d.moved) {
            if (Math.hypot(dx, dy) < LC_DRAG_THRESHOLD) return;
            d.moved = true;
            if (d.editing) {
                d.el.classList.add('lc-dragging');
                selectNode(d.id);
            }
        }
        if (d.editing) {
            const wx = d.sx + dx / state.view.k;
            const wy = d.sy + dy / state.view.k;
            const moved = lcMoveNode(state, d.id, wx, wy);
            state = moved;
            const cur = lcNode(state, d.id);
            if (cur) moveNodeEl(cur);
            updateEdgeGeometry();
            schedulePositionSave(d.id, cur ? cur.x : d.sx, cur ? cur.y : d.sy);
        }
    }

    function endNodeDrag(e: PointerEvent): void {
        const d = drag;
        drag = null;
        if (!d) return;
        try { canvasEl.releasePointerCapture(e.pointerId); } catch (_) {}
        if (d.editing) {
            d.el.classList.remove('lc-dragging');
            if (d.moved) {
                const cur = lcNode(state, d.id);
                if (cur) {
                    dirtyPositions.set(d.id, { x: cur.x, y: cur.y });
                    flushPositionSave();
                }
            } else {
                selectNode(d.id);
            }
            return;
        }
        if (!d.moved) openTopic(d.id);
    }

    // ============================================================
    // создание узла / связи / удаление
    // ============================================================

    function addNodeAtWorld(pos: { x: number; y: number }, opts: { title?: string } = {}): void {
        const api = resolveApi();
        const local = lcAddNode(state, { x: pos.x, y: pos.y, title: opts.title });
        state = local.state;
        const el = buildNode(local.node);
        nodesEl.appendChild(el);
        nodeEls.set(local.node.id, el);
        updateNodeStyles();
        updateStats();
        selectNode(local.node.id);
        const cleanupPending = () => {
            pendingNodeIds.delete(local.node.id);
            removedPendingNodeIds.delete(local.node.id);
            for (const key of Array.from(pendingEdits.keys())) {
                if (key.startsWith(`topic:${local.node.id}:`)) pendingEdits.delete(key);
            }
            dirtyPositions.delete(local.node.id);
        };
        const apiCreate = () => {
            if (!api || !api.createTopic) { toast('Создание тем доступно только в приложении'); return; }
            pendingNodeIds.add(local.node.id);
            apiCall(() => api.createTopic!({
                title: local.node.title,
                subtitle: local.node.subtitle,
                icon: local.node.icon,
                iconColor: local.node.iconColor,
                x: local.node.x,
                y: local.node.y,
            }), 'Ошибка создания темы', (res) => {
                const serverNode = res.node;
                pendingNodeIds.delete(local.node.id);
                if (!serverNode || !serverNode.id) {
                    removedPendingNodeIds.delete(local.node.id);
                    toast('Ошибка создания темы');
                    return;
                }
                if (removedPendingNodeIds.has(local.node.id)) {
                    // тему успели удалить, пока шло создание — удаляем и на сервере
                    removedPendingNodeIds.delete(local.node.id);
                    if (api && api.deleteTopic) {
                        apiCall(() => api.deleteTopic!(serverNode.id), 'Ошибка удаления темы');
                    }
                    return;
                }
                // сохраняем правки/перемещения, сделанные до подтверждения создания
                const current = lcNode(state, local.node.id);
                for (const key of Array.from(pendingEdits.keys())) {
                    if (key.startsWith(`topic:${local.node.id}:`)) pendingEdits.delete(key);
                }
                dirtyPositions.delete(local.node.id);
                const merged: LCNode = {
                    ...(serverNode as LCNode),
                    title: current ? current.title : local.node.title,
                    subtitle: current ? current.subtitle : local.node.subtitle,
                    icon: current ? current.icon : local.node.icon,
                    iconColor: current ? current.iconColor : local.node.iconColor,
                    x: current ? current.x : local.node.x,
                    y: current ? current.y : local.node.y,
                    chapters: (current && current.chapters) || [],
                };
                // подменяем локальный id на серверный (в узлах и связях)
                state = {
                    ...state,
                    data: {
                        nodes: state.data.nodes.map(n => n.id === local.node.id ? merged : n),
                        links: state.data.links.map(l => ({
                            ...l,
                            from: l.from === local.node.id ? serverNode.id : l.from,
                            to: l.to === local.node.id ? serverNode.id : l.to,
                        })),
                    },
                };
                const oldEl = nodeEls.get(local.node.id);
                if (oldEl) {
                    const newEl = buildNode(lcNode(state, serverNode.id)!);
                    oldEl.replaceWith(newEl);
                    nodeEls.delete(local.node.id);
                    nodeEls.set(serverNode.id, newEl);
                    selectNode(serverNode.id);
                }
                updateNodeStyles();
                renderEdges();
                updateStats();
                // досохраняем поля, изменённые до присвоения серверного id
                const patch: Partial<LCNode> = {};
                if (merged.title !== local.node.title) patch.title = merged.title;
                if (merged.subtitle !== local.node.subtitle) patch.subtitle = merged.subtitle;
                if (merged.icon !== local.node.icon) patch.icon = merged.icon;
                if (merged.iconColor !== local.node.iconColor) patch.iconColor = merged.iconColor;
                if (merged.x !== local.node.x || merged.y !== local.node.y) { patch.x = merged.x; patch.y = merged.y; }
                if (Object.keys(patch).length && api && api.updateTopic) {
                    apiCall(() => api.updateTopic!(serverNode.id, patch), 'Ошибка сохранения темы');
                }
            }, () => {
                pendingNodeIds.delete(local.node.id);
                removedPendingNodeIds.delete(local.node.id);
                dirtyPositions.delete(local.node.id);
                for (const key of Array.from(pendingEdits.keys())) {
                    if (key.startsWith(`topic:${local.node.id}:`)) pendingEdits.delete(key);
                }
            });
        };
        if (!opts.title) {
            const label = el.querySelector('.lc-node-label .t');
            if (label) {
                el.classList.add('lc-pulse');
                setTimeout(() => el.classList.remove('lc-pulse'), 2300);
            }
            toast('Тема добавлена. Назовите её: правый клик по узлу → «Переименовать»');
        }
        apiCreate();
    }

    function handleLinkClick(id: string): void {
        if (!state.linkFrom) {
            state = { ...state, linkFrom: id };
            refreshEditUI();
            toast('Выберите второй узел — связь пойдёт от первого ко второму');
            return;
        }
        if (state.linkFrom === id) { clearLinkFrom(); return; }
        const from = state.linkFrom, to = id;
        if (pendingNodeIds.has(from) || pendingNodeIds.has(to)) {
            toast('Тема ещё сохраняется, повторите связывание через мгновение');
            clearLinkFrom();
            return;
        }
        if (lcHasLink(state, from, to)) {
            toast('Такая связь уже есть');
            clearLinkFrom();
            return;
        }
        const api = resolveApi();
        const local = lcAddLink(state, from, to);
        if (!local) { clearLinkFrom(); return; }
        state = local.state;
        renderEdges();
        toast('Связь создана');
        if (api && api.createLink) {
            apiCall(() => api.createLink!({ from, to }), 'Ошибка сохранения связи', (res) => {
                const serverLink = res.link;
                if (serverLink && serverLink.id) {
                    state = {
                        ...state,
                        data: { ...state.data, links: state.data.links.map(l => l.id === local.link.id ? { ...serverLink } : l) },
                    };
                    renderEdges();
                }
            });
        }
        clearLinkFrom();
    }

    function clearLinkFrom(): void {
        state = { ...state, linkFrom: null };
        refreshEditUI();
    }

    function removeNode(id: string): void {
        const n = lcNode(state, id);
        if (!n) return;
        const cnt = (n.chapters || []).length;
        confirmDialog(
            'Удалить тему?' +
            '\n\n«' + esc(n.title || 'Без названия') + '»' + (cnt ? ' и её ' + cnt + ' глав' : '') +
            ' будут удалены вместе со связями и отметками о прохождении. Это действие нельзя отменить.'
        ).then((ok) => {
            if (!ok) return;
            const api = resolveApi();
            const wasPending = pendingNodeIds.has(id);
            if (wasPending) removedPendingNodeIds.add(id);
            state = lcRemoveNode(state, id);
            const el = nodeEls.get(id);
            if (el) el.remove();
            nodeEls.delete(id);
            if (state.selectedNode === id) state = { ...state, selectedNode: null };
            if (state.linkFrom === id) state = { ...state, linkFrom: null };
            renderEdges();
            updateStats();
            refreshEditUI();
            if (!wasPending && api && api.deleteTopic) {
                apiCall(() => api.deleteTopic!(id), 'Ошибка удаления темы');
            }
            toast('Тема удалена');
        });
    }

    // ============================================================
    // выделение
    // ============================================================

    function selectNode(id: string | null): void {
        if (state.selectedNode === id) return;
        state = { ...state, selectedNode: id };
        updateNodeSelection();
        refreshEditUI();
    }

    function updateNodeSelection(): void {
        for (const [id, el] of nodeEls) {
            el.classList.toggle('lc-selected', state.mode === 'edit' && state.selectedNode === id);
        }
    }

    // ============================================================
    // контекстные меню
    // ============================================================

    function closeMenus(): void {
        const m = document.getElementById('lc-ctx-menu');
        if (m) m.classList.add('hidden');
        const p = document.getElementById('lc-icon-picker');
        if (p) p.classList.add('hidden');
        const mainMenu = document.getElementById('lc-main-menu');
        if (mainMenu) mainMenu.classList.add('hidden');
        const mainBtn = document.getElementById('lc-main-menu-btn');
        if (mainBtn) mainBtn.setAttribute('aria-expanded', 'false');
    }

    function dataAction(
        method: 'exportJson' | 'importJson' | 'exportBundle' | 'importBundle' | 'restoreSeed' | 'openDataFolder'
    ): void {
        const api = resolveApi();
        const fn = api && (api as any)[method];
        if (typeof fn !== 'function') {
            toast('Канал обучения недоступен');
            return;
        }
        const isImport = method === 'importJson' || method === 'importBundle' || method === 'restoreSeed';
        apiCall(
            () => fn.call(api),
            'Ошибка операции с данными обучения',
            (res: any) => {
                if (res && res.canceled) {
                    toast('Действие отменено');
                    return;
                }
                const counts = res && res.counts;
                const countText = counts
                    ? ` (тем: ${counts.nodes || 0}, глав: ${counts.chapters || 0}` +
                      (counts.attachments ? `, вложений: ${counts.attachments}` : '') +
                      ')'
                    : '';
                if (method === 'exportJson') {
                    toast(`LearnNow JSON сохранён${res && res.fileName ? ': ' + res.fileName : ''}${countText}`);
                    return;
                }
                if (method === 'exportBundle') {
                    toast(`Portable-архив сохранён${res && res.fileName ? ': ' + res.fileName : ''}${countText}`);
                    return;
                }
                if (method === 'openDataFolder') {
                    toast('Папка данных открыта');
                    return;
                }
                if (isImport) {
                    const message =
                        method === 'restoreSeed'
                            ? `Стартовый набор восстановлен${countText}`
                            : `Учебный граф импортирован${countText}`;
                    const backup = res && res.backup && res.backup.name;
                    toast(backup ? `${message}. Точка восстановления: ${backup}` : message);
                    // Не даём отложенным сохранениям старого графа перезаписать импорт.
                    clearPendingSaves();
                    if (typeof onReload === 'function') onReload();
                    else reload();
                }
            }
        );
    }

    function toggleMainMenu(): void {
        const menu = document.getElementById('lc-main-menu');
        const btn = document.getElementById('lc-main-menu-btn');
        if (!menu || !btn) return;
        if (!menu.classList.contains('hidden')) {
            closeMenus();
            return;
        }
        closeMenus();
        menu.innerHTML = '';
        menu.appendChild(menuLabel('Данные обучения'));
        menu.appendChild(menuItem('download', 'Экспорт LearnNow JSON', () => dataAction('exportJson')));
        menu.appendChild(menuItem('upload', 'Импорт LearnNow JSON', () => dataAction('importJson')));
        menu.appendChild(menuSep());
        menu.appendChild(menuItem('db', 'Экспорт portable-архива', () => dataAction('exportBundle')));
        menu.appendChild(menuItem('db', 'Импорт portable-архива', () => dataAction('importBundle')));
        menu.appendChild(menuSep());
        menu.appendChild(menuItem('reset', 'Вернуть стартовый набор', () => dataAction('restoreSeed')));
        menu.appendChild(menuItem('folder', 'Открыть папку данных', () => dataAction('openDataFolder')));
        const r = btn.getBoundingClientRect();
        placeMenu(menu, r.left, r.bottom + 6);
        btn.setAttribute('aria-expanded', 'true');
    }

    function placeMenu(menu: HTMLElement, x: number, y: number): void {
        menu.classList.remove('hidden');
        const appRect = shell.getBoundingClientRect();
        const r = menu.getBoundingClientRect();
        // x/y приходят в координатах окна (clientX/clientY), а меню позиционируется
        // относительно .lc-shell (position: relative).
        let px = x - appRect.left, py = y - appRect.top;
        if (px < 8) px = 8;
        if (py < 8) py = 8;
        if (px + r.width > appRect.width - 8) px = Math.max(8, appRect.width - r.width - 8);
        if (py + r.height > appRect.height - 8) py = Math.max(8, appRect.height - r.height - 8);
        menu.style.left = px + 'px';
        menu.style.top = py + 'px';
    }

    function menuItem(icon: string, label: string, fn: () => void, cls?: string): HTMLElement {
        const b = document.createElement('button');
        b.className = 'lc-menu-item' + (cls ? ' ' + cls : '');
        b.innerHTML = lcIconHtml(icon, 'ic-18') + '<span>' + esc(label) + '</span>';
        b.addEventListener('click', (ev) => { ev.stopPropagation(); closeMenus(); fn(); });
        return b;
    }
    function menuSep(): HTMLElement { const d = document.createElement('div'); d.className = 'lc-menu-sep'; return d; }
    function menuLabel(text: string): HTMLElement { const d = document.createElement('div'); d.className = 'lc-menu-label'; d.textContent = text; return d; }

    function openNodeMenu(x: number, y: number, n: LCNode, editMode: boolean): void {
        const menu = document.getElementById('lc-ctx-menu')!;
        menu.innerHTML = '';
        menu.appendChild(menuItem('doc', 'Открыть тему', () => openTopic(n.id)));
        if (state.mode === 'edit') {
            menu.appendChild(menuItem('check', 'Отметить тему пройденной', () => setTopicDone(n.id, true)));
            menu.appendChild(menuItem('reset', 'Сбросить прогресс темы', () => setTopicDone(n.id, false)));
        }
        if (editMode) {
            menu.appendChild(menuSep());
            menu.appendChild(menuItem('pencil', 'Переименовать', () => promptRename(n)));
            menu.appendChild(menuItem('doc', 'Подпись / этап', () => promptSubtitle(n)));
            menu.appendChild(menuItem('palette', 'Иконка', () => openIconPicker(n, x, y)));
            menu.appendChild(menuItem('flag', 'Направление', () => openDirectionPicker(n, x, y)));
            menu.appendChild(menuItem('link', 'Связать с другой темой', () => { state = { ...state, linkFrom: n.id }; setTool('link'); }));
            menu.appendChild(menuItem('target', 'Поставить в центр', () => centerOn(n.id)));
            menu.appendChild(menuSep());
            menu.appendChild(menuItem('trash', 'Удалить тему', () => removeNode(n.id), 'lc-danger'));
        }
        placeMenu(menu, x, y);
    }

    function openEdgeMenu(x: number, y: number, linkId: string): void {
        const menu = document.getElementById('lc-ctx-menu')!;
        menu.innerHTML = '';
        menu.appendChild(menuLabel('Связь'));
        menu.appendChild(menuItem('trash', 'Удалить связь', () => {
            const api = resolveApi();
            state = lcRemoveLink(state, linkId);
            renderEdges();
            toast('Связь удалена');
            if (api && api.deleteLink) {
                apiCall(() => api.deleteLink!(linkId), 'Ошибка удаления связи');
            }
        }, 'lc-danger'));
        placeMenu(menu, x, y);
    }

    function openCanvasMenu(x: number, y: number, world: { x: number; y: number }): void {
        const menu = document.getElementById('lc-ctx-menu')!;
        menu.innerHTML = '';
        menu.appendChild(menuLabel('Холст'));
        menu.appendChild(menuItem('plus', 'Добавить тему здесь', () => {
            setTool('add');
            addNodeAtWorld(world);
            setTool('select');
        }));
        menu.appendChild(menuItem('reset', 'Сбросить масштаб', () => resetView()));
        placeMenu(menu, x, y);
    }

    // ============================================================
    // правки узла (переименование, подпись, иконка, направление)
    // ============================================================

    function scheduleEditSoon(key: string, fn: () => void): void {
        pendingEdits.set(key, fn);
        if (editTimer) clearTimeout(editTimer);
        editTimer = setTimeout(flushPendingEdits, LC_DEBOUNCE_MS);
    }

    function flushPendingEdits(): void {
        if (editTimer) { clearTimeout(editTimer); editTimer = null; }
        if (!pendingEdits.size) return;
        const tasks: Array<() => void> = [];
        for (const [key, fn] of Array.from(pendingEdits.entries())) {
            const m = /^topic:(.+):(?:title|subtitle|icon|iconColor)$/.exec(key);
            // Правки темы, ещё не получившей серверный id, отправим после подтверждения
            // создания (иначе updateTopic уйдёт с несуществующим временным id).
            if (m && pendingNodeIds.has(m[1])) continue;
            pendingEdits.delete(key);
            tasks.push(fn);
        }
        for (const fn of tasks) {
            try { fn(); } catch (err) { console.error('[learning canvas] pending edit failed', err); }
        }
    }

    function promptRename(n: LCNode): void {
        promptDialog('Название темы', [{ id: 'title', label: 'Название', value: n.title || '', placeholder: 'Например: Основы сетей' }], 'Сохранить').then((v) => {
            if (!v) return;
            const val = (v.title || '').trim() || 'Без названия';
            state = {
                ...state,
                data: { ...state.data, nodes: state.data.nodes.map(x => x.id === n.id ? { ...x, title: val } : x) },
            };
            updateNodeLabel(lcNode(state, n.id)!);
            updateNodeStyles();
            scheduleEditSoon(`topic:${n.id}:title`, () => {
                const api = resolveApi();
                if (api && api.updateTopic) {
                    apiCall(() => api.updateTopic!(n.id, { title: val }), 'Ошибка сохранения названия');
                }
            });
        });
    }

    function promptSubtitle(n: LCNode): void {
        promptDialog('Подпись под названием', [{ id: 'subtitle', label: 'Подпись', value: n.subtitle || '', placeholder: 'Короткая подпись' }], 'Сохранить').then((v) => {
            if (!v) return;
            const val = (v.subtitle || '').trim();
            state = {
                ...state,
                data: { ...state.data, nodes: state.data.nodes.map(x => x.id === n.id ? { ...x, subtitle: val } : x) },
            };
            updateNodeLabel(lcNode(state, n.id)!);
            scheduleEditSoon(`topic:${n.id}:subtitle`, () => {
                const api = resolveApi();
                if (api && api.updateTopic) {
                    apiCall(() => api.updateTopic!(n.id, { subtitle: val }), 'Ошибка сохранения подписи');
                }
            });
        });
    }

    function openIconPicker(n: LCNode, x: number, y: number): void {
        const picker = document.getElementById('lc-icon-picker')!;
        picker.innerHTML = '';
        const cap = document.createElement('div');
        cap.className = 'lc-menu-label';
        cap.textContent = 'Иконка темы';
        picker.appendChild(cap);
        const grid = document.createElement('div');
        grid.className = 'lc-picker-grid';
        const current = LC_ICON_PATHS[n.icon] ? n.icon : 'book';
        for (const id of Object.keys(LC_ICON_PATHS)) {
            const b = document.createElement('button');
            b.className = 'lc-picker-cell' + (current === id ? ' active' : '');
            b.title = id;
            b.innerHTML = lcIconHtml(id, '');
            b.addEventListener('click', (ev) => {
                ev.stopPropagation();
                state = {
                    ...state,
                    data: { ...state.data, nodes: state.data.nodes.map(x => x.id === n.id ? { ...x, icon: id } : x) },
                };
                updateNodeLabel(lcNode(state, n.id)!);
                if (pageOpen && pageCurrentId === n.id) {
                    const pageIcon = document.getElementById('lc-topic-icon');
                    if (pageIcon) pageIcon.innerHTML = lcIconHtml(id);
                }
                scheduleEditSoon(`topic:${n.id}:icon`, () => {
                    const api = resolveApi();
                    if (api && api.updateTopic) {
                        apiCall(() => api.updateTopic!(n.id, { icon: id }), 'Ошибка сохранения иконки');
                    }
                });
                closeMenus();
            });
            grid.appendChild(b);
        }
        picker.appendChild(grid);
        placeMenu(picker, x, y);
    }

    function openDirectionPicker(n: LCNode, x: number, y: number): void {
        const picker = document.getElementById('lc-icon-picker')!;
        picker.innerHTML = '';
        const cap = document.createElement('div');
        cap.className = 'lc-menu-label';
        cap.textContent = 'Направление';
        picker.appendChild(cap);
        const list = document.createElement('div');
        list.className = 'lc-dir-list';
        const cur = lcDirectionOf(n);
        for (const d of LC_DIRECTIONS) {
            const b = document.createElement('button');
            b.className = 'lc-menu-item' + (cur.id === d.id ? ' active' : '');
            b.innerHTML = `<span class="lc-stat-dot" style="background:${d.color}"></span><span>${esc(d.name)}</span>`;
            b.addEventListener('click', (ev) => {
                ev.stopPropagation();
                state = {
                    ...state,
                    data: { ...state.data, nodes: state.data.nodes.map(x => x.id === n.id ? { ...x, iconColor: d.id } : x) },
                };
                updateNodeStyles();
                updateEdgeStyles();
                if (pageOpen && pageCurrentId === n.id) {
                    const fresh = lcNode(state, n.id);
                    const dir = lcDirectionOf(fresh);
                    const pageIcon = document.getElementById('lc-topic-icon');
                    if (pageIcon) pageIcon.style.setProperty('--lc-node-color', dir.color);
                    const dot = document.getElementById('lc-topic-dir-dot');
                    if (dot) (dot as HTMLElement).style.background = dir.color;
                    const dn = document.getElementById('lc-topic-dir-name');
                    if (dn) dn.textContent = dir.name;
                }
                scheduleEditSoon(`topic:${n.id}:iconColor`, () => {
                    const api = resolveApi();
                    if (api && api.updateTopic) {
                        apiCall(() => api.updateTopic!(n.id, { iconColor: d.id }), 'Ошибка сохранения направления');
                    }
                });
                closeMenus();
            });
            list.appendChild(b);
        }
        picker.appendChild(list);
        placeMenu(picker, x, y);
    }

    function setTopicDone(nodeId: string, done: boolean): void {
        const before = lcNode(state, nodeId);
        if (!before) return;
        const loadedChapters = before.chapters && before.chapters.length ? before.chapters : null;
        const total = loadedChapters ? loadedChapters.length : (before.chapterCount || 0);
        state = {
            ...state,
            data: {
                ...state.data,
                nodes: state.data.nodes.map(n => n.id !== nodeId ? n : {
                    ...n,
                    chapters: loadedChapters ? loadedChapters.map(c => ({ ...c, done })) : n.chapters,
                    doneCount: done ? total : 0,
                }),
            },
        };
        updateNodeStyles();
        updateStats();
        const fresh = lcNode(state, nodeId);
        if (pageOpen && pageCurrentId === nodeId && fresh) {
            updateTopicProgress(fresh);
            if (fresh.chapters) renderTopicChapters(fresh, fresh.chapters);
        }
        const api = resolveApi();
        const setChapterDone = api && api.setChapterDone;
        if (!setChapterDone) return;
        if (loadedChapters) {
            // отмечаем все главы темы
            loadedChapters.forEach((c) => {
                apiCall(() => setChapterDone(nodeId, c.id, done), 'Ошибка обновления прогресса');
            });
            return;
        }
        // В сводке графа есть только счётчики — подгружаем главы, чтобы сохранить отметки.
        if (api && api.getTopic && total > 0) {
            apiCall(() => api.getTopic!(nodeId), 'Ошибка обновления прогресса', (res) => {
                const raw = Array.isArray(res.topic && res.topic.chapters) ? res.topic.chapters : [];
                const chapters: LCChapter[] = raw.map((c: any, index: number) => ({
                    id: String(c.id || ''),
                    title: c.title || '',
                    done: !!c.done,
                    content: c.content || '',
                    order: typeof c.order === 'number' ? c.order : index,
                })).filter((c: LCChapter) => !!c.id);
                const target = lcNode(state, nodeId);
                if (!target) return;
                state = {
                    ...state,
                    data: {
                        ...state.data,
                        nodes: state.data.nodes.map(n => n.id !== nodeId ? n : {
                            ...n,
                            chapters: chapters.map(c => ({ ...c, done })),
                            chapterCount: chapters.length,
                            doneCount: done ? chapters.length : 0,
                        }),
                    },
                };
                chapters.forEach((c) => {
                    apiCall(() => setChapterDone(nodeId, c.id, done), 'Ошибка обновления прогресса');
                });
                updateNodeStyles();
                updateStats();
                const updated = lcNode(state, nodeId);
                if (pageOpen && pageCurrentId === nodeId && updated) {
                    updateTopicProgress(updated);
                    renderTopicChapters(updated, updated.chapters || []);
                }
            });
        }
    }

    // ============================================================
    // страница темы
    // ============================================================

    let pageOpen = false;
    let pageCurrentId: string | null = null;
    const previewChapters = new Set<string>();
    let dragChapterId: string | null = null;
    let lastChapterDragAt = 0;

    // --- Связи темы/глав с сущностями Monolith (заметки, задачи/календарь) ---
    let pageEntityLinks: LCEntityLink[] = [];
    let pageLinkTargets: LCLinkTargets | null = null;
    let pageLinksLoading = false;
    let pageLinksError = false;
    let pageLinksUnavailable = false;
    let linkFormOpen = false;
    let linkTargetsLoading = false;
    let linkFormSaving = false;
    let linkFormError = '';
    let linksReqSeq = 0;
    let pageNodeRef: LCNode | null = null;
    let pageChaptersRef: LCChapter[] = [];

    function resetEntityLinkState(): void {
        linksReqSeq += 1;
        pageEntityLinks = [];
        pageLinkTargets = null;
        pageLinksLoading = false;
        pageLinksError = false;
        pageLinksUnavailable = false;
        linkFormOpen = false;
        linkTargetsLoading = false;
        linkFormSaving = false;
        linkFormError = '';
    }

    function normalizeEntityTarget(raw: any): LCEntityTarget {
        const t = raw && typeof raw === 'object' ? raw : {};
        const state = t.state === 'available' || t.state === 'deleted' || t.state === 'missing'
            ? t.state
            : 'missing';
        return {
            state,
            available: state === 'available' && t.available !== false,
            deleted: state === 'deleted' || !!t.deleted,
            title: t.title == null ? '' : String(t.title),
            date: t.date == null ? undefined : String(t.date),
            start: t.start == null ? undefined : String(t.start),
            done: !!t.done,
        };
    }

    function normalizeEntityLink(raw: any): LCEntityLink | null {
        if (!raw || typeof raw !== 'object') return null;
        const id = raw.id == null ? '' : String(raw.id);
        const targetType = raw.targetType === 'task' ? 'task' : raw.targetType === 'note' ? 'note' : '';
        const targetId = raw.targetId == null ? '' : String(raw.targetId);
        if (!id || !targetType || !targetId) return null;
        return {
            id,
            nodeId: raw.nodeId == null ? '' : String(raw.nodeId),
            chapterId: raw.chapterId == null || raw.chapterId === '' ? null : String(raw.chapterId),
            targetType,
            targetId,
            linkType: raw.linkType == null ? '' : String(raw.linkType),
            createdAt: raw.createdAt == null ? undefined : String(raw.createdAt),
            target: normalizeEntityTarget(raw.target),
        };
    }

    function normalizeLinkTargets(raw: any): LCLinkTargets {
        const source = raw && typeof raw === 'object' ? raw : {};
        const notes = (Array.isArray(source.notes) ? source.notes : [])
            .map((item: any) => {
                if (!item || typeof item !== 'object') return null;
                const id = item.id == null ? '' : String(item.id);
                if (!id) return null;
                const title = item.title == null ? '' : String(item.title);
                return { id, title: title || 'Без названия' };
            })
            .filter(Boolean) as Array<{ id: string; title: string }>;
        const tasks = (Array.isArray(source.tasks) ? source.tasks : [])
            .map((item: any) => {
                if (!item || typeof item !== 'object') return null;
                const id = item.id == null ? '' : String(item.id);
                if (!id) return null;
                const title = item.title == null ? '' : String(item.title);
                return {
                    id,
                    title: title || 'Задача',
                    date: item.date == null ? undefined : String(item.date),
                    start: item.start == null ? undefined : String(item.start),
                    done: !!item.done,
                };
            })
            .filter(Boolean) as LCLinkTargets['tasks'];
        return { notes, tasks };
    }

    function entityTargetTypeLabel(type: string): string {
        if (type === 'note') return 'Заметка';
        if (type === 'task') return 'Задача';
        return 'Объект';
    }

    function entityOwnerLabel(link: LCEntityLink, chapters: LCChapter[]): string {
        if (!link.chapterId) return 'Тема';
        const index = chapters.findIndex((chapter) => chapter.id === link.chapterId);
        if (index < 0) return 'Глава';
        const chapter = chapters[index];
        return `Глава ${index + 1}: ${chapter.title || 'Без названия'}`;
    }

    function entityTargetLabel(link: LCEntityLink): string {
        const target = link.target;
        if (!target || target.state === 'missing') return `Не найдено: ${link.targetId}`;
        const title = target.title || link.targetId;
        if (target.state === 'deleted') return `Удалено: ${title}`;
        if (link.targetType === 'task' && target.date) {
            return `${title} (${target.date}${target.start ? ', ' + target.start : ''})`;
        }
        return title;
    }

    function entityTargetStateLabel(link: LCEntityLink): string {
        if (!link.target || link.target.state === 'missing') return 'Не найдено';
        if (link.target.state === 'deleted') return 'Удалено';
        return '';
    }

    function targetOptionLabel(item: { title: string; date?: string; start?: string }): string {
        const date = item.date ? ` — ${item.date}${item.start ? ', ' + item.start : ''}` : '';
        return `${item.title || 'Без названия'}${date}`;
    }

    function openEntityLink(link: LCEntityLink): void {
        if (!link.target || link.target.state !== 'available' || !link.target.available) {
            toast('Связанная запись недоступна');
            return;
        }
        const windowHandler =
            typeof window !== 'undefined' && typeof (window as any).__openLearningEntity === 'function'
                ? (window as any).__openLearningEntity
                : null;
        const handler = options.onOpenEntity || windowHandler;
        if (typeof handler !== 'function') {
            toast('Переход к связанной записи недоступен');
            return;
        }
        let opened: any = true;
        try {
            opened = options.onOpenEntity
                ? options.onOpenEntity(link.targetType as LCEntityTargetType, link.targetId)
                : windowHandler.call(window, link.targetType, link.targetId);
        } catch (err) {
            console.error('[learning canvas] open entity failed', err);
            opened = false;
        }
        if (opened === false) toast('Связанная запись не найдена');
    }

    function loadEntityLinks(nodeId: string): void {
        const api = resolveApi();
        const seq = ++linksReqSeq;
        pageLinksError = false;
        linkFormOpen = false;
        linkTargetsLoading = false;
        linkFormError = '';
        if (!api || !api.getEntityLinks) {
            pageLinksLoading = false;
            pageLinksUnavailable = true;
            if (pageOpen && pageCurrentId === nodeId && pageNodeRef) {
                renderTopicLinks(pageNodeRef, pageChaptersRef);
            }
            return;
        }
        pageLinksUnavailable = false;
        pageLinksLoading = true;
        if (pageOpen && pageCurrentId === nodeId && pageNodeRef) {
            renderTopicLinks(pageNodeRef, pageChaptersRef);
        }
        apiCall(
            () => api.getEntityLinks!(nodeId),
            'Не удалось загрузить связи',
            (res) => {
                if (!pageOpen || pageCurrentId !== nodeId || seq !== linksReqSeq) return;
                pageLinksLoading = false;
                pageLinksError = false;
                const raw = Array.isArray(res.links) ? res.links : [];
                pageEntityLinks = raw.map(normalizeEntityLink).filter(Boolean) as LCEntityLink[];
                if (pageNodeRef) renderTopicLinks(pageNodeRef, pageChaptersRef);
            },
            () => {
                if (!pageOpen || pageCurrentId !== nodeId || seq !== linksReqSeq) return;
                pageLinksLoading = false;
                pageLinksError = true;
                if (pageNodeRef) renderTopicLinks(pageNodeRef, pageChaptersRef);
            }
        );
    }

    function openLinkForm(node: LCNode, chapters: LCChapter[]): void {
        const api = resolveApi();
        if (!api || !api.getLinkTargets || !api.createEntityLink) {
            toast('Управление связями доступно только в приложении');
            return;
        }
        if (linkFormOpen) return;
        linkFormOpen = true;
        linkFormError = '';
        pageNodeRef = node;
        pageChaptersRef = chapters;
        if (pageLinkTargets) {
            renderTopicLinks(node, chapters);
            return;
        }
        linkTargetsLoading = true;
        renderTopicLinks(node, chapters);
        const seq = linksReqSeq;
        apiCall(
            () => api.getLinkTargets!(),
            'Не удалось загрузить заметки и задачи',
            (res) => {
                if (!pageOpen || pageCurrentId !== node.id || seq !== linksReqSeq) return;
                linkTargetsLoading = false;
                pageLinkTargets = normalizeLinkTargets(res.targets);
                linkFormError = '';
                renderTopicLinks(pageNodeRef || node, pageChaptersRef);
            },
            () => {
                if (!pageOpen || pageCurrentId !== node.id || seq !== linksReqSeq) return;
                linkTargetsLoading = false;
                pageLinkTargets = null;
                linkFormError = 'Не удалось загрузить список заметок и задач.';
                renderTopicLinks(pageNodeRef || node, pageChaptersRef);
            }
        );
    }

    function saveEntityLinkForm(node: LCNode, chapters: LCChapter[]): void {
        const box = document.getElementById('lc-entity-links');
        if (!box || linkFormSaving) return;
        const api = resolveApi();
        if (!api || !api.createEntityLink) {
            toast('Создание связей недоступно');
            return;
        }
        const ownerEl = box.querySelector('#lc-link-owner') as HTMLSelectElement | null;
        const targetEl = box.querySelector('#lc-link-target') as HTMLSelectElement | null;
        const typeEl = box.querySelector('#lc-link-type') as HTMLInputElement | null;
        if (!ownerEl || !targetEl || !typeEl) return;
        const selectedOption = targetEl.options[targetEl.selectedIndex] as HTMLOptionElement | undefined;
        const targetType = selectedOption ? selectedOption.dataset.targetType || '' : '';
        const targetId = selectedOption ? selectedOption.dataset.targetId || '' : '';
        if ((targetType !== 'note' && targetType !== 'task') || !targetId) {
            toast('Выберите заметку или задачу');
            return;
        }
        const linkType = (typeEl.value || '').trim();
        if (!linkType) {
            toast('Укажите тип связи');
            if (typeof typeEl.focus === 'function') typeEl.focus();
            return;
        }
        const chapterId = ownerEl.value ? ownerEl.value : null;
        linkFormSaving = true;
        linkFormError = '';
        const saveBtn = box.querySelector('#lc-link-save') as HTMLButtonElement | null;
        if (saveBtn) {
            saveBtn.disabled = true;
            saveBtn.textContent = 'Сохранение…';
        }
        const nodeId = node.id;
        apiCall(
            () =>
                api.createEntityLink!({
                    nodeId,
                    chapterId,
                    targetType: targetType as LCEntityTargetType,
                    targetId,
                    linkType,
                }),
            'Не удалось создать связь',
            (res) => {
                linkFormSaving = false;
                if (!pageOpen || pageCurrentId !== nodeId) return;
                const created = normalizeEntityLink(res.link);
                if (created) {
                    pageEntityLinks = [...pageEntityLinks, created];
                    linkFormOpen = false;
                    linkFormError = '';
                    toast('Связь создана');
                    renderTopicLinks(pageNodeRef || node, pageChaptersRef);
                } else {
                    linkFormOpen = false;
                    loadEntityLinks(nodeId);
                }
            },
            () => {
                linkFormSaving = false;
                if (!pageOpen || pageCurrentId !== nodeId) return;
                const form = document.getElementById('lc-link-form');
                if (!form) {
                    renderTopicLinks(pageNodeRef || node, pageChaptersRef);
                    return;
                }
                const btn = form.querySelector('#lc-link-save') as HTMLButtonElement | null;
                if (btn) {
                    btn.disabled = false;
                    btn.textContent = 'Сохранить связь';
                }
                const cancel = form.querySelector('#lc-link-cancel') as HTMLButtonElement | null;
                if (cancel) cancel.disabled = false;
                let errEl = form.querySelector('.lc-links-error') as HTMLElement | null;
                if (!errEl) {
                    errEl = document.createElement('p');
                    errEl.className = 'lc-links-error';
                    const actions = form.querySelector('.lc-links-form-actions');
                    if (actions && actions.parentNode) actions.parentNode.insertBefore(errEl, actions);
                    else form.appendChild(errEl);
                }
                errEl.textContent = 'Не удалось сохранить связь.';
            }
        );
    }

    function deleteEntityLinkById(node: LCNode, id: string): void {
        const api = resolveApi();
        if (!id || !api || !api.deleteEntityLink) {
            toast('Удаление связей недоступно');
            return;
        }
        const nodeId = node.id;
        apiCall(
            () => api.deleteEntityLink!(id),
            'Не удалось удалить связь',
            () => {
                if (!pageOpen || pageCurrentId !== nodeId) return;
                pageEntityLinks = pageEntityLinks.filter((link) => link.id !== id);
                toast('Связь удалена');
                renderTopicLinks(pageNodeRef || node, pageChaptersRef);
            }
        );
    }

    function renderTopicLinks(node: LCNode, chapters: LCChapter[]): void {
        const box = document.getElementById('lc-entity-links');
        if (!box) return;
        const api = resolveApi();
        const canRead = !!(api && api.getEntityLinks);
        const canCreate = !!(api && api.createEntityLink);
        const canDelete = !!(api && api.deleteEntityLink);

        let listHtml = '';
        if (!canRead || pageLinksUnavailable) {
            listHtml = `<p class="lc-links-empty">Связи недоступны в этой версии приложения.</p>`;
        } else if (pageLinksLoading) {
            listHtml = `<p class="lc-links-empty">Загрузка связей…</p>`;
        } else if (pageLinksError && !pageEntityLinks.length) {
            listHtml = `<p class="lc-links-empty">Не удалось загрузить связи.</p>`;
        } else if (!pageEntityLinks.length) {
            listHtml = `<p class="lc-links-empty">Связей с заметками и задачами пока нет.</p>`;
        } else {
            listHtml = pageEntityLinks
                .map((link) => {
                    const stateLabel = entityTargetStateLabel(link);
                    const available = !!(link.target && link.target.available && link.target.state === 'available');
                    return (
                        `<div class="lc-link-item${available ? '' : ' lc-link-unavailable'}" data-link-id="${esc(link.id)}" data-target-type="${esc(link.targetType)}">` +
                        `<div class="lc-link-main">` +
                        `<div class="lc-link-meta">` +
                        `<span class="lc-link-type">${esc(link.linkType || 'Без типа')}</span>` +
                        `<span class="lc-link-owner">${esc(entityOwnerLabel(link, chapters))}</span>` +
                        `<span class="lc-link-kind">${esc(entityTargetTypeLabel(link.targetType))}</span>` +
                        `</div>` +
                        `<div class="lc-link-target${available ? '' : ' lc-link-target-muted'}">${esc(entityTargetLabel(link))}</div>` +
                        `</div>` +
                        `<div class="lc-link-actions">` +
                        (available
                            ? `<button type="button" class="lc-btn lc-sm lc-link-open" data-link-open="${esc(link.id)}">Открыть</button>`
                            : `<span class="lc-link-status">${esc(stateLabel)}</span>`) +
                        (canDelete
                            ? `<button type="button" class="lc-btn lc-sm lc-danger lc-link-delete" data-link-delete="${esc(link.id)}" title="Удалить связь">${lcIconHtml('trash')}Удалить</button>`
                            : '') +
                        `</div>` +
                        `</div>`
                    );
                })
                .join('');
        }

        const addButton =
            canRead && canCreate
                ? `<button type="button" class="lc-btn lc-sm lc-primary" id="lc-links-add-btn"${linkFormOpen ? ' disabled' : ''}>${lcIconHtml('plus')} Добавить связь</button>`
                : '';
        let formHtml = '';
        if (linkFormOpen) {
            if (linkTargetsLoading) {
                formHtml = `<div class="lc-links-form" id="lc-link-form"><p class="lc-links-empty">Загрузка заметок и задач…</p></div>`;
            } else if (!pageLinkTargets) {
                formHtml = `<div class="lc-links-form" id="lc-link-form"><p class="lc-links-empty">${esc(linkFormError || 'Не удалось загрузить список заметок и задач.')}</p></div>`;
            } else {
                const notes = pageLinkTargets.notes;
                const tasks = pageLinkTargets.tasks;
                const hasTargets = notes.length + tasks.length > 0;
                const ownerOptions = [`<option value="">Тема: ${esc(node.title || 'Без названия')}</option>`]
                    .concat(
                        chapters.map(
                            (chapter, index) =>
                                `<option value="${esc(chapter.id)}">Глава ${index + 1}: ${esc(chapter.title || 'Без названия')}</option>`
                        )
                    )
                    .join('');
                const noteOptions = notes
                    .map(
                        (note) =>
                            `<option value="note:${esc(note.id)}" data-target-type="note" data-target-id="${esc(note.id)}">${esc(note.title)}</option>`
                    )
                    .join('');
                const taskOptions = tasks
                    .map(
                        (task) =>
                            `<option value="task:${esc(task.id)}" data-target-type="task" data-target-id="${esc(task.id)}">${esc(targetOptionLabel(task))}</option>`
                    )
                    .join('');
                const targetOptions = hasTargets
                    ? (notes.length ? `<optgroup label="Заметки">${noteOptions}</optgroup>` : '') +
                      (tasks.length ? `<optgroup label="Задачи (календарь)">${taskOptions}</optgroup>` : '')
                    : `<option value="">Нет доступных заметок и задач</option>`;
                formHtml =
                    `<div class="lc-links-form" id="lc-link-form">` +
                    `<div class="lc-links-form-row">` +
                    `<label class="lc-field"><span>От кого</span><select class="lc-input" id="lc-link-owner">${ownerOptions}</select></label>` +
                    `<label class="lc-field"><span>Связать с</span><select class="lc-input" id="lc-link-target"${hasTargets ? '' : ' disabled'}>${targetOptions}</select></label>` +
                    `</div>` +
                    `<label class="lc-field"><span>Тип связи</span><input class="lc-input" id="lc-link-type" type="text" maxlength="256" placeholder="Например: конспект, практика, повторение" autocomplete="off"></label>` +
                    (linkFormError ? `<p class="lc-links-error">${esc(linkFormError)}</p>` : '') +
                    `<div class="lc-links-form-actions">` +
                    `<button type="button" class="lc-btn lc-sm lc-primary" id="lc-link-save"${hasTargets && !linkFormSaving ? '' : ' disabled'}>${linkFormSaving ? 'Сохранение…' : 'Сохранить связь'}</button>` +
                    `<button type="button" class="lc-btn lc-sm" id="lc-link-cancel"${linkFormSaving ? ' disabled' : ''}>Отмена</button>` +
                    `</div>` +
                    `</div>`;
            }
        }

        box.innerHTML =
            `<div class="lc-links-head">` +
            `<div><div class="lc-links-title">Связи с Monolith</div><div class="lc-links-sub">Заметки и задачи, связанные с темой или отдельной главой</div></div>` +
            addButton +
            `</div>` +
            `<div class="lc-links-list" id="lc-links-list">${listHtml}</div>` +
            formHtml;

        const addBtn = box.querySelector('#lc-links-add-btn') as HTMLButtonElement | null;
        if (addBtn) {
            addBtn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                openLinkForm(node, chapters);
            });
        }
        const cancelBtn = box.querySelector('#lc-link-cancel') as HTMLButtonElement | null;
        if (cancelBtn) {
            cancelBtn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (linkFormSaving) return;
                linkFormOpen = false;
                linkFormError = '';
                renderTopicLinks(pageNodeRef || node, pageChaptersRef);
            });
        }
        const saveBtn = box.querySelector('#lc-link-save') as HTMLButtonElement | null;
        if (saveBtn) {
            saveBtn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                saveEntityLinkForm(node, chapters);
            });
        }
        box.querySelectorAll('[data-link-open]').forEach((el) => {
            el.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                const id = (el as HTMLElement).dataset.linkOpen || '';
                const link = pageEntityLinks.find((item) => item.id === id);
                if (link) openEntityLink(link);
            });
        });
        box.querySelectorAll('[data-link-delete]').forEach((el) => {
            el.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                const id = (el as HTMLElement).dataset.linkDelete || '';
                deleteEntityLinkById(node, id);
            });
        });
    }

    function openTopic(id: string): void {
        closeMenus();
        if (state.mode === 'edit' && state.tool !== 'select') setTool('select');
        if (pendingNodeIds.has(id)) {
            toast('Тема ещё сохраняется, откройте её через мгновение');
            return;
        }
        const api = resolveApi();
        if (!api || !api.getTopic) {
            toast('Открытие темы доступно только в приложении');
            return;
        }
        apiCall(() => api.getTopic!(id), 'Не удалось открыть тему', (res) => {
            const topic = res.topic;
            if (!topic || !topic.node) { toast('Не удалось открыть тему'); return; }
            const rawChapters = Array.isArray(topic.chapters) ? topic.chapters : [];
            const chapters: LCChapter[] = rawChapters.map((c: any, index: number) => ({
                id: String(c.id || ''),
                title: c.title || '',
                done: !!c.done,
                content: c.content || '',
                order: typeof c.order === 'number' ? c.order : index,
            })).filter((c: LCChapter) => !!c.id);
            const rawNode = topic.node;
            const node: LCNode = {
                id: rawNode.id || id,
                title: rawNode.title || 'Без названия',
                subtitle: rawNode.subtitle || '',
                icon: rawNode.icon || 'book',
                iconColor: rawNode.iconColor || '',
                x: typeof rawNode.x === 'number' ? rawNode.x : 0,
                y: typeof rawNode.y === 'number' ? rawNode.y : 0,
                order: typeof rawNode.order === 'number' ? rawNode.order : 0,
                chapters,
                chapterCount: chapters.length,
                doneCount: chapters.filter((c) => c.done).length,
            };
            // Синхронизируем локальный узел с сервером (полный список глав).
            state = {
                ...state,
                data: { ...state.data, nodes: state.data.nodes.map(n => n.id === id ? node : n) },
            };
            pageCurrentId = id;
            pageOpen = true;
            resetEntityLinkState();
            renderTopicPage(node, chapters);
            pageEl.classList.remove('hidden');
            pageEl.setAttribute('aria-hidden', 'false');
            updateNodeStyles();
            updateStats();
            if (pageBack && typeof pageBack.focus === 'function') pageBack.focus();
            loadEntityLinks(id);
        });
    }

    function closeTopic(): void {
        pageOpen = false;
        pageCurrentId = null;
        resetEntityLinkState();
        pageNodeRef = null;
        pageChaptersRef = [];
        pageEl.classList.add('hidden');
        pageEl.setAttribute('aria-hidden', 'true');
        updateNodeStyles();
    }

    function renderTopicPage(n: LCNode, chapters: LCChapter[]): void {
        const edit = state.mode === 'edit';
        const prog = lcProgressOf(n);
        pageNodeRef = n;
        pageChaptersRef = chapters;
        pageInner.innerHTML =
            `<div class="lc-topic-head">` +
            `<div class="lc-topic-icon${edit ? ' pickable' : ''}" id="lc-topic-icon" title="${edit ? 'Сменить иконку' : ''}">${lcIconHtml(n.icon)}</div>` +
            `<div class="lc-topic-sub" id="lc-topic-sub"${edit ? ' contenteditable="true" spellcheck="false"' : ''}>${esc(n.subtitle || '')}</div>` +
            `<h1 class="lc-topic-title" id="lc-topic-title"${edit ? ' contenteditable="true" spellcheck="false"' : ''}>${esc(n.title || 'Без названия')}</h1>` +
            (edit ? `<button class="lc-btn lc-sm lc-topic-dir-btn" id="lc-topic-dir-btn" title="Сменить направление"><span class="lc-stat-dot" id="lc-topic-dir-dot"></span><span id="lc-topic-dir-name"></span></button>` : '') +
            `</div>` +
            `<div class="lc-progress-block">` +
            `<div class="lc-progress-bar"><div class="lc-progress-fill" id="lc-prog-fill" style="width:${prog.percent}%"></div></div>` +
            `<div class="lc-progress-caption"><span><b id="lc-prog-count">${prog.done} из ${prog.total}</b> глав пройдено</span><span id="lc-prog-pct">${prog.percent}%</span></div>` +
            `</div>` +
            `<div class="lc-entity-links" id="lc-entity-links"></div>` +
            `<div class="lc-chapters" id="lc-chapters-list"></div>` +
            (edit ? `<div class="lc-add-row"><button class="lc-btn lc-primary" id="lc-add-chapter-btn">${lcIconHtml('plus')} Добавить главу</button></div>` : '') +
            `<div id="lc-finished-wrap"></div>`;
        pageActions.innerHTML = edit
            ? `<button class="lc-btn lc-danger" id="lc-page-delete-btn">${lcIconHtml('trash')}Удалить тему</button>`
            : '';
        renderTopicChapters(n, chapters);
        updateTopicProgress(n);
        bindTopicHeader(n);
        const dir = lcDirectionOf(n);
        const iconEl = document.getElementById('lc-topic-icon');
        if (iconEl) iconEl.style.setProperty('--lc-node-color', dir.color);
        if (edit) {
            const dot = document.getElementById('lc-topic-dir-dot'), dn = document.getElementById('lc-topic-dir-name');
            if (dot) (dot as HTMLElement).style.background = dir.color;
            if (dn) dn.textContent = dir.name;
            const del = document.getElementById('lc-page-delete-btn');
            if (del) del.addEventListener('click', () => { closeTopic(); removeNode(n.id); });
            const addBtn = document.getElementById('lc-add-chapter-btn');
            if (addBtn) addBtn.addEventListener('click', () => addChapter(n));
        }
    }

    function renderTopicChapters(n: LCNode, chapters: LCChapter[]): void {
        const list = document.getElementById('lc-chapters-list');
        if (!list) return;
        // Сохраняем раскрытые главы при перерисовке (порядок, добавление, удаление).
        const openIds = new Set<string>();
        list.querySelectorAll('.lc-chapter.open').forEach((el) => {
            const id = (el as HTMLElement).dataset.id;
            if (id) openIds.add(id);
        });
        list.innerHTML = '';
        const edit = state.mode === 'edit';
        chapters.forEach((ch, idx) => {
            const wrap = buildTopicChapter(n, ch, idx);
            list.appendChild(wrap);
            if (openIds.has(ch.id)) {
                wrap.classList.add('open');
                const body = wrap.querySelector('.lc-chapter-body') as HTMLElement | null;
                if (body) body.style.maxHeight = 'none';
                const inner = wrap.querySelector('.lc-chapter-inner') as HTMLElement | null;
                if (inner) {
                    if (edit) {
                        const freshNode = lcNode(state, n.id) || n;
                        const freshCh = (freshNode.chapters || []).find((c) => c.id === ch.id) || ch;
                        fillTopicChapterBody(wrap, inner, freshNode, freshCh);
                    } else {
                        inner.innerHTML = lcMdToHtml(ch.content);
                    }
                }
            }
        });
        if (pageOpen && pageCurrentId === n.id) renderTopicLinks(n, chapters);
    }

    function buildTopicChapter(n: LCNode, ch: LCChapter, idx: number): HTMLElement {
        const edit = state.mode === 'edit';
        const wrap = document.createElement('div');
        wrap.className = 'lc-chapter' + (ch.done ? ' lc-done' : '');
        wrap.dataset.id = ch.id;
        wrap.innerHTML =
            `<div class="lc-chapter-head">` +
            (edit ? `<span class="lc-chapter-drag" title="Перетащите, чтобы изменить порядок">⋮⋮</span>` : '') +
            `<span class="lc-chapter-num">${ch.done ? '✓' : idx + 1}</span>` +
            `<div class="lc-chapter-title">${esc(ch.title || 'Глава ' + (idx + 1))}</div>` +
            `<span class="lc-chapter-chev">${lcIconHtml('chevron')}</span>` +
            `<button type="button" class="lc-done-btn" title="${ch.done ? 'Снять отметку' : 'Отметить главу как пройденную'}">${lcIconHtml('check')}</button>` +
            `</div>` +
            `<div class="lc-chapter-body"><div class="lc-chapter-inner"></div></div>`;
        const inner = wrap.querySelector('.lc-chapter-inner')! as HTMLElement;
        const head = wrap.querySelector('.lc-chapter-head')! as HTMLElement;
        head.addEventListener('click', (e) => {
            if ((e.target as HTMLElement).closest('.lc-done-btn, .lc-chapter-drag')) return;
            if (Date.now() - lastChapterDragAt < 220) return;
            toggleTopicChapter(wrap, ch, inner, n);
        });
        if (edit) {
            head.setAttribute('draggable', 'true');
            head.classList.add('lc-draggable');
            head.addEventListener('dragstart', (e) => {
                const ev = e as DragEvent;
                if ((ev.target as HTMLElement).closest('button')) { ev.preventDefault(); return; }
                dragChapterId = ch.id;
                if (ev.dataTransfer) {
                    ev.dataTransfer.effectAllowed = 'move';
                    try { ev.dataTransfer.setData('text/plain', ch.id); } catch (_) {}
                }
                wrap.classList.add('lc-dragging');
            });
            head.addEventListener('dragend', onChapterDragEnd);
        }
        const doneBtn = wrap.querySelector('.lc-done-btn')! as HTMLElement;
        doneBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const nodeNow = lcNode(state, n.id);
            const chNow = nodeNow?.chapters?.find(c => c.id === ch.id) || ch;
            const next = !chNow.done;
            const chapters = (nodeNow?.chapters || []).map(c => c.id === ch.id ? { ...c, done: next } : c);
            state = {
                ...state,
                data: {
                    ...state.data,
                    nodes: state.data.nodes.map(x => x.id === n.id ? {
                        ...x,
                        chapters,
                        chapterCount: chapters.length,
                        doneCount: chapters.filter(c => c.done).length,
                    } : x),
                },
            };
            wrap.classList.toggle('lc-done', next);
            (wrap.querySelector('.lc-chapter-num') as HTMLElement).textContent = next ? '✓' : String(idx + 1);
            doneBtn.title = next ? 'Снять отметку' : 'Отметить главу как пройденную';
            const fresh = lcNode(state, n.id) || nodeNow || n;
            updateTopicProgress(fresh);
            updateNodeStyles();
            updateStats();
            const api = resolveApi();
            if (api && api.setChapterDone) {
                apiCall(() => api.setChapterDone!(n.id, ch.id, next), 'Ошибка обновления главы');
            }
        });
        // Свёрнутые главы не наполняются до раскрытия: их редакторы и
        // Markdown (включая изображения) создаются только в toggleTopicChapter.
        return wrap;
    }

    function toggleTopicChapter(wrap: HTMLElement, ch: LCChapter, inner: HTMLElement, n: LCNode): void {
        const isOpen = wrap.classList.contains('open');
        if (isOpen) {
            wrap.classList.remove('open');
            inner.innerHTML = '';
        } else {
            const edit = state.mode === 'edit';
            const freshNode = lcNode(state, n.id) || n;
            const freshCh = (freshNode.chapters || []).find((c) => c.id === ch.id) || ch;
            if (edit) {
                fillTopicChapterBody(wrap, inner, freshNode, freshCh);
            } else {
                inner.innerHTML = lcMdToHtml(freshCh.content);
            }
            wrap.classList.add('open');
            const body = wrap.querySelector('.lc-chapter-body') as HTMLElement | null;
            if (body) body.style.maxHeight = 'none';
        }
    }

    function fillTopicChapterBody(wrap: HTMLElement, inner: HTMLElement, n: LCNode, ch: LCChapter): void {
        const edit = state.mode === 'edit';
        // Берём актуальную версию главы из состояния: после ввода текста closure
        // переданного объекта может быть устаревшей.
        const live = (lcNode(state, n.id)?.chapters || []).find((c) => c.id === ch.id) || ch;
        if (!edit) { inner.innerHTML = lcMdToHtml(live.content); return; }
        const showPreview = previewChapters.has(ch.id);
        const nodeNow = lcNode(state, n.id) || n;
        const chaptersNow = nodeNow.chapters || [];
        const idx = Math.max(0, chaptersNow.findIndex((c) => c.id === ch.id));
        const canUp = idx > 0;
        const canDown = idx < chaptersNow.length - 1;
        inner.innerHTML =
            `<div class="lc-chapter-editor">` +
            `<div class="lc-field"><label>Название главы</label><input class="lc-input" data-role="title" value="${esc(live.title)}" placeholder="Название главы"></div>` +
            `<div class="lc-field"><label>Содержимое</label>` +
            `<div class="lc-md-toolbar${showPreview ? ' hidden' : ''}" data-role="toolbar">` +
            `<button type="button" class="lc-btn lc-sm lc-icon-btn" data-fmt="bold" title="Жирный (**текст**)">${lcIconHtml('bold')}</button>` +
            `<button type="button" class="lc-btn lc-sm lc-icon-btn" data-fmt="italic" title="Курсив (*текст*)">${lcIconHtml('italic')}</button>` +
            `<button type="button" class="lc-btn lc-sm lc-icon-btn" data-fmt="underline" title="Подчёркнутый (__текст__)">${lcIconHtml('underline')}</button>` +
            `<button type="button" class="lc-btn lc-sm lc-icon-btn" data-fmt="h1" title="Заголовок (# текст)">${lcIconHtml('h1')}</button>` +
            `<button type="button" class="lc-btn lc-sm lc-icon-btn" data-fmt="h2" title="Подзаголовок (## текст)">${lcIconHtml('h2')}</button>` +
            `<button type="button" class="lc-btn lc-sm lc-icon-btn" data-fmt="left" title="Выравнивание слева (:::left)">${lcIconHtml('align-left')}</button>` +
            `<button type="button" class="lc-btn lc-sm lc-icon-btn" data-fmt="center" title="Выравнивание по центру (:::center)">${lcIconHtml('align-center')}</button>` +
            `<button type="button" class="lc-btn lc-sm lc-icon-btn" data-fmt="right" title="Выравнивание справа (:::right)">${lcIconHtml('align-right')}</button>` +
            `</div>` +
            `<div class="lc-editor-content-row">` +
            `<textarea class="lc-textarea${showPreview ? ' hidden' : ''}" data-role="content" placeholder="Текст главы. Разметка: **жирный**, *курсив*, __подчёркнутый__, # заголовок, ## подзаголовок, :::center … :::, - список, &gt; цитата, &#96;&#96;&#96;код&#96;&#96;&#96;, ![подпись](url), [ссылка](url)">${esc(live.content)}</textarea>` +
            `</div></div>` +
            `<div class="lc-editor-tools">` +
            `<button type="button" class="lc-btn lc-sm" data-action="add-img">${lcIconHtml('download')}Изображение</button>` +
            `<button type="button" class="lc-btn lc-sm" data-action="preview">${showPreview ? 'Редактор' : 'Предпросмотр'}</button>` +
            `<button type="button" class="lc-btn lc-sm lc-icon-btn" data-action="up" title="Выше"${canUp ? '' : ' disabled'}>▲</button>` +
            `<button type="button" class="lc-btn lc-sm lc-icon-btn" data-action="down" title="Ниже"${canDown ? '' : ' disabled'}>▼</button>` +
            `<button type="button" class="lc-btn lc-sm lc-danger" data-action="del">${lcIconHtml('trash')}Удалить</button>` +
            `</div>` +
            `<div data-role="preview" class="lc-preview${showPreview ? '' : ' hidden'}">${showPreview ? lcMdToHtml(live.content) : ''}</div>` +
            `</div>`;
        const titleInput = inner.querySelector('[data-role="title"]') as HTMLInputElement;
        const contentArea = inner.querySelector('[data-role="content"]') as HTMLTextAreaElement;
        const previewDiv = inner.querySelector('[data-role="preview"]') as HTMLElement;
        const toolbar = inner.querySelector('[data-role="toolbar"]') as HTMLElement;
        const titleLabel = wrap.querySelector('.lc-chapter-title') as HTMLElement | null;
        const onTitle = () => {
            const val = titleInput.value;
            state = {
                ...state,
                data: { ...state.data, nodes: state.data.nodes.map(x => x.id === n.id ? { ...x, chapters: (x.chapters || []).map(c => c.id === ch.id ? { ...c, title: val } : c) } : x) },
            };
            if (titleLabel) titleLabel.textContent = val || ('Глава ' + (idx + 1));
            scheduleEditSoon(`chapter:${ch.id}:title`, () => {
                const api = resolveApi();
                if (api && api.updateChapter) {
                    apiCall(() => api.updateChapter!(n.id, ch.id, { title: val }), 'Ошибка сохранения главы');
                }
            });
        };
        titleInput.addEventListener('input', onTitle);
        titleInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); titleInput.blur(); } });
        const onContent = () => {
            const val = contentArea.value;
            state = {
                ...state,
                data: { ...state.data, nodes: state.data.nodes.map(x => x.id === n.id ? { ...x, chapters: (x.chapters || []).map(c => c.id === ch.id ? { ...c, content: val } : c) } : x) },
            };
            if (previewChapters.has(ch.id)) previewDiv.innerHTML = lcMdToHtml(val);
            scheduleEditSoon(`chapter:${ch.id}:content`, () => {
                const api = resolveApi();
                if (api && api.updateChapter) {
                    apiCall(() => api.updateChapter!(n.id, ch.id, { content: val }), 'Ошибка сохранения главы');
                }
            });
        };
        contentArea.addEventListener('input', onContent);
        inner.querySelectorAll('[data-fmt]').forEach((btn) => {
            btn.addEventListener('click', (e) => {
                e.preventDefault();
                const fmt = (btn as HTMLElement).dataset.fmt;
                if (fmt === 'bold') lcApplyInlineFormat(contentArea, '**', '**', 'жирный');
                else if (fmt === 'italic') lcApplyInlineFormat(contentArea, '*', '*', 'курсив');
                else if (fmt === 'underline') lcApplyInlineFormat(contentArea, '__', '__', 'подчёркнутый');
                else if (fmt === 'h1') lcApplyHeading(contentArea, '# ');
                else if (fmt === 'h2') lcApplyHeading(contentArea, '## ');
                else if (fmt === 'left' || fmt === 'center' || fmt === 'right') lcApplyAlign(contentArea, fmt);
            });
        });
        const previewBtn = inner.querySelector('[data-action="preview"]') as HTMLElement;
        previewBtn.addEventListener('click', () => {
            if (previewChapters.has(ch.id)) {
                previewChapters.delete(ch.id);
                previewDiv.classList.add('hidden');
                contentArea.classList.remove('hidden');
                toolbar.classList.remove('hidden');
                previewBtn.textContent = 'Предпросмотр';
            } else {
                previewChapters.add(ch.id);
                previewDiv.innerHTML = lcMdToHtml(contentArea.value);
                previewDiv.classList.remove('hidden');
                contentArea.classList.add('hidden');
                toolbar.classList.add('hidden');
                previewBtn.textContent = 'Редактор';
            }
        });
        const addImgBtn = inner.querySelector('[data-action="add-img"]') as HTMLElement;
        addImgBtn.addEventListener('click', () => {
            const api = resolveApi();
            if (!api || !api.addImage) { toast('Добавление изображений доступно только в приложении'); return; }
            // Позицию курсора фиксируем до открытия native-диалога.
            const start = typeof contentArea.selectionStart === 'number' ? contentArea.selectionStart : contentArea.value.length;
            const end = typeof contentArea.selectionEnd === 'number' ? contentArea.selectionEnd : start;
            apiCall(() => api.addImage!(), 'Ошибка добавления изображения', (res) => {
                if (!res || res.canceled) return;
                const att = res.attachment;
                const url = att && typeof att.url === 'string' ? att.url : '';
                if (!url || lcImageSrcKind(url) !== 'asset') { toast('Не удалось добавить изображение'); return; }
                const snippet = '![изображение](' + url + ')\n';
                const v = contentArea.value;
                const s = Math.max(0, Math.min(start, v.length));
                const e = Math.max(s, Math.min(end, v.length));
                const before = v.slice(0, s);
                const after = v.slice(e);
                const nl = before && !before.endsWith('\n') ? '\n' : '';
                contentArea.value = before + nl + snippet + after;
                contentArea.dispatchEvent(new Event('input', { bubbles: true }));
                contentArea.focus();
                const pos = before.length + nl.length + snippet.length;
                contentArea.setSelectionRange(pos, pos);
                toast('Изображение добавлено');
            });
        });
        (inner.querySelector('[data-action="up"]') as HTMLElement).addEventListener('click', () => moveChapter(n, ch.id, -1));
        (inner.querySelector('[data-action="down"]') as HTMLElement).addEventListener('click', () => moveChapter(n, ch.id, 1));
        const delBtn = inner.querySelector('[data-action="del"]') as HTMLElement;
        delBtn.addEventListener('click', () => {
            confirmDialog('Удалить главу?').then((ok) => {
                if (!ok) return;
                for (const key of Array.from(pendingEdits.keys())) {
                    if (key.startsWith(`chapter:${ch.id}:`)) pendingEdits.delete(key);
                }
                previewChapters.delete(ch.id);
                const current = lcNode(state, n.id);
                if (!current || !(current.chapters || []).some(c => c.id === ch.id)) return;
                const before = current.chapters || [];
                // После удаления уплотняем order (0..n-1), чтобы не копить разрывы.
                const remaining = before.filter(c => c.id !== ch.id).map((c, index) => c.order === index ? c : { ...c, order: index });
                state = {
                    ...state,
                    data: {
                        ...state.data,
                        nodes: state.data.nodes.map(x => {
                            if (x.id !== n.id) return x;
                            return { ...x, chapters: remaining, chapterCount: remaining.length, doneCount: remaining.filter(c => c.done).length };
                        }),
                    },
                };
                const fresh = lcNode(state, n.id) || n;
                pageEntityLinks = pageEntityLinks.filter((link) => link.chapterId !== ch.id);
                renderTopicChapters(fresh, fresh.chapters || []);
                updateTopicProgress(fresh);
                updateNodeStyles();
                updateStats();
                const api = resolveApi();
                if (api && api.deleteChapter) {
                    apiCall(() => api.deleteChapter!(n.id, ch.id), 'Ошибка удаления главы');
                }
                if (api && api.updateChapter) {
                    for (const c of remaining) {
                        const old = before.find(b => b.id === c.id);
                        if (old && old.order !== c.order) {
                            apiCall(() => api.updateChapter!(n.id, c.id, { order: c.order }), 'Ошибка сохранения порядка глав');
                        }
                    }
                }
                toast('Глава удалена');
            });
        });
    }

    function addChapter(n: LCNode): void {
        const api = resolveApi();
        const existing = lcNode(state, n.id)?.chapters || n.chapters || [];
        const order = existing.reduce((max, c) => Math.max(max, typeof c.order === 'number' && Number.isFinite(c.order) ? c.order : -1), -1) + 1;
        const draft: Partial<LCChapter> = { title: '', done: false, content: '', order };
        const addLocal = (chapter: LCChapter): void => {
            const target = lcNode(state, n.id);
            if (!target) return;
            state = {
                ...state,
                data: {
                    ...state.data,
                    nodes: state.data.nodes.map(x => x.id !== n.id ? x : {
                        ...x,
                        chapters: [...(x.chapters || []), chapter],
                        chapterCount: (x.chapters || []).length + 1,
                        doneCount: [...(x.chapters || []), chapter].filter(c => c.done).length,
                    }),
                },
            };
            const fresh = lcNode(state, n.id)!;
            renderTopicChapters(fresh, fresh.chapters || []);
            updateTopicProgress(fresh);
            updateNodeStyles();
            updateStats();
            const list = document.getElementById('lc-chapters-list');
            const el = list?.lastElementChild as HTMLElement | null;
            if (el) {
                el.classList.add('open');
                const body = el.querySelector('.lc-chapter-body') as HTMLElement | null;
                if (body) body.style.maxHeight = 'none';
                const inner = el.querySelector('.lc-chapter-inner')! as HTMLElement;
                const chapterNow = fresh.chapters![fresh.chapters!.length - 1];
                fillTopicChapterBody(el, inner, fresh, chapterNow);
                requestAnimationFrame(() => {
                    const b = el.querySelector('.lc-chapter-body') as HTMLElement | null;
                    if (b) b.style.maxHeight = 'none';
                    const input = el.querySelector('[data-role="title"]') as HTMLInputElement | null;
                    if (input) input.focus({ preventScroll: true });
                });
            }
        };
        if (api && api.createChapter) {
            apiCall(() => api.createChapter!(n.id, draft), 'Ошибка создания главы', (res) => {
                const serverChapter = res.chapter;
                if (serverChapter && serverChapter.id) {
                    addLocal({
                        id: String(serverChapter.id),
                        title: serverChapter.title || '',
                        done: !!serverChapter.done,
                        content: serverChapter.content || '',
                        order: typeof serverChapter.order === 'number' ? serverChapter.order : order,
                    });
                } else {
                    toast('Ошибка создания главы');
                }
            });
        } else {
            addLocal({ id: `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`, title: '', done: false, content: '', order });
        }
    }

    // Перестановка глав: локально сразу, затем точечно сохраняем изменившиеся order.
    function applyChapterOrder(n: LCNode, next: LCChapter[]): void {
        const fresh = lcNode(state, n.id);
        if (!fresh) return;
        const prevOrder = new Map((fresh.chapters || []).map((c) => [c.id, c.order]));
        state = {
            ...state,
            data: {
                ...state.data,
                nodes: state.data.nodes.map((x) => x.id !== n.id ? x : {
                    ...x,
                    chapters: next,
                    chapterCount: next.length,
                    doneCount: next.filter((c) => c.done).length,
                }),
            },
        };
        const updated = lcNode(state, n.id)!;
        renderTopicChapters(updated, next);
        updateTopicProgress(updated);
        updateNodeStyles();
        updateStats();
        const api = resolveApi();
        for (const c of next) {
            if (prevOrder.get(c.id) === c.order) continue;
            if (api && api.updateChapter) {
                apiCall(() => api.updateChapter!(n.id, c.id, { order: c.order }), 'Ошибка сохранения порядка глав');
            }
        }
    }

    function moveChapter(n: LCNode, chapterId: string, dir: -1 | 1): void {
        const fresh = lcNode(state, n.id);
        if (!fresh) return;
        const next = lcMoveChapterBy(fresh.chapters || [], chapterId, dir);
        if (!next) return;
        applyChapterOrder(fresh, next);
    }

    function onChapterDragOver(e: DragEvent): void {
        if (!dragChapterId) return;
        const target = (e.target as HTMLElement | null)?.closest?.('.lc-chapter') as HTMLElement | null;
        e.preventDefault();
        if (e.dataTransfer) {
            try { e.dataTransfer.dropEffect = 'move'; } catch (_) {}
        }
        pageInner.querySelectorAll('.lc-chapter').forEach((el) => el.classList.remove('lc-drag-over-top', 'lc-drag-over-bottom'));
        if (!target) return;
        const rect = target.getBoundingClientRect();
        const before = (e.clientY - rect.top) < rect.height / 2;
        target.classList.add(before ? 'lc-drag-over-top' : 'lc-drag-over-bottom');
    }

    function onChapterDrop(e: DragEvent): void {
        if (!dragChapterId) return;
        e.preventDefault();
        const dragId = dragChapterId;
        dragChapterId = null;
        lastChapterDragAt = Date.now();
        const target = (e.target as HTMLElement | null)?.closest?.('.lc-chapter') as HTMLElement | null;
        pageInner.querySelectorAll('.lc-chapter').forEach((el) => el.classList.remove('lc-drag-over-top', 'lc-drag-over-bottom', 'lc-dragging'));
        if (!target || !pageOpen || !pageCurrentId) return;
        const targetId = target.dataset.id;
        if (!targetId || targetId === dragId) return;
        const fresh = lcNode(state, pageCurrentId);
        if (!fresh) return;
        const rect = target.getBoundingClientRect();
        const before = (e.clientY - rect.top) < rect.height / 2;
        const next = lcReorderChapters(fresh.chapters || [], dragId, targetId, before);
        if (!next) return;
        applyChapterOrder(fresh, next);
    }

    function onChapterDragEnd(): void {
        dragChapterId = null;
        lastChapterDragAt = Date.now();
        if (!pageInner) return;
        pageInner.querySelectorAll('.lc-chapter').forEach((el) => el.classList.remove('lc-drag-over-top', 'lc-drag-over-bottom', 'lc-dragging'));
    }

    function updateTopicProgress(n: LCNode): void {
        const fresh = lcNode(state, n.id) || n;
        const prog = lcProgressOf(fresh);
        const fill = document.getElementById('lc-prog-fill');
        if (fill) fill.style.width = prog.percent + '%';
        const count = document.getElementById('lc-prog-count');
        if (count) count.textContent = prog.done + ' из ' + prog.total;
        const pct = document.getElementById('lc-prog-pct');
        if (pct) pct.textContent = prog.percent + '%';
        const fin = document.getElementById('lc-finished-wrap');
        if (fin) fin.innerHTML = (prog.total > 0 && prog.percent === 100)
            ? `<div class="lc-finished-banner">${lcIconHtml('check')} Тема пройдена полностью</div>` : '';
        updateStats();
    }

    function bindTopicHeader(n: LCNode): void {
        const edit = state.mode === 'edit';
        const title = document.getElementById('lc-topic-title');
        const sub = document.getElementById('lc-topic-sub');
        const icon = document.getElementById('lc-topic-icon');
        if (edit && title) {
            title.addEventListener('input', () => {
                const val = title.textContent.replace(/\s+/g, ' ').trim() || 'Без названия';
                state = {
                    ...state,
                    data: { ...state.data, nodes: state.data.nodes.map(x => x.id === n.id ? { ...x, title: val } : x) },
                };
                updateNodeLabel(lcNode(state, n.id)!);
                scheduleEditSoon(`topic:${n.id}:title`, () => {
                    const api = resolveApi();
                    const node = lcNode(state, n.id);
                    if (!node || !api || !api.updateTopic) return;
                    apiCall(() => api.updateTopic!(n.id, { title: node.title }), 'Ошибка сохранения темы');
                });
            });
            title.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); (title as HTMLElement).blur(); } });
        }
        if (edit && sub) {
            sub.addEventListener('input', () => {
                const val = sub.textContent.replace(/\s+/g, ' ').trim();
                state = {
                    ...state,
                    data: { ...state.data, nodes: state.data.nodes.map(x => x.id === n.id ? { ...x, subtitle: val } : x) },
                };
                scheduleEditSoon(`topic:${n.id}:subtitle`, () => {
                    const api = resolveApi();
                    const node = lcNode(state, n.id);
                    if (!node || !api || !api.updateTopic) return;
                    apiCall(() => api.updateTopic!(n.id, { subtitle: node.subtitle }), 'Ошибка сохранения темы');
                });
            });
            sub.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); (sub as HTMLElement).blur(); } });
        }
        if (edit && icon) {
            icon.addEventListener('click', (e) => {
                e.stopPropagation();
                const r = icon.getBoundingClientRect();
                openIconPicker(n, r.left, r.bottom + 6);
            });
        }
        const dirBtn = document.getElementById('lc-topic-dir-btn');
        if (edit && dirBtn) {
            dirBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                const r = dirBtn.getBoundingClientRect();
                openDirectionPicker(n, r.left, r.bottom + 6);
            });
        }
    }

    // ============================================================
    // безопасное открытие ссылок из Markdown
    // ============================================================

    function openExternalLink(rawHref: string): void {
        const raw = String(rawHref || '').trim();
        // Браузер игнорирует управляющие символы/пробелы внутри схемы,
        // поэтому проверяем нормализованную строку и только http(s):
        // именно такие URL принимает IPC open-external (с диалогом подтверждения).
        const normalized = raw.replace(/[\u0000-\u0020\u007f]+/g, '');
        if (!/^https?:\/\//i.test(normalized) || !lcIsSafeUrl(normalized)) {
            toast('Ссылка заблокирована: разрешены только http и https');
            return;
        }
        try {
            const elApi = window.electronAPI;
            if (!elApi || typeof elApi.openExternal !== 'function') {
                toast('Открытие внешних ссылок доступно только в приложении');
                return;
            }
            Promise.resolve(elApi.openExternal(normalized)).catch(() => {});
        } catch (_) {
            toast('Не удалось открыть ссылку');
        }
    }

    function onShellLinkClick(e: MouseEvent): void {
        const target = e.target as HTMLElement | null;
        if (!target || typeof target.closest !== 'function') return;
        const a = target.closest('a') as HTMLAnchorElement | null;
        if (!a || !shell || !shell.contains(a)) return;
        if (!a.closest('.lc-md, #lc-page')) return;
        e.preventDefault();
        e.stopPropagation();
        openExternalLink(a.getAttribute('href') || '');
    }

    // Загрузка внешнего изображения только по явному действию пользователя.
    // Сеть недоступна renderer'у: main скачивает безопасный HTTPS-ресурс,
    // проверяет тип/размер и сохраняет его вложением, возвращая monolith-asset URL.
    function loadExternalImage(btn: HTMLElement): void {
        if (btn.dataset.loading === '1') return;
        const holder = btn.closest('[data-ext-src]') as HTMLElement | null;
        const rawSrc = holder?.dataset.extSrc || '';
        const info = lcExternalImageUrl(rawSrc);
        if (!info.ok) {
            toast('Недопустимый адрес изображения: разрешены только безопасные HTTPS-ссылки');
            return;
        }
        const wrap = btn.closest('.lc-chapter') as HTMLElement | null;
        const chapterId = wrap?.dataset.id || '';
        const nodeId = pageCurrentId;
        if (!wrap || !chapterId || !nodeId) return;
        const api = resolveApi();
        if (!api || !api.downloadImage) {
            toast('Загрузка внешних изображений доступна только в приложении');
            return;
        }
        btn.dataset.loading = '1';
        btn.setAttribute('aria-busy', 'true');
        btn.textContent = 'Загрузка…';
        const restore = () => {
            if (!btn.isConnected) return;
            delete btn.dataset.loading;
            btn.removeAttribute('aria-busy');
            btn.textContent = 'Загрузить изображение';
        };
        apiCall(
            () => api.downloadImage!(info.url),
            'Не удалось загрузить изображение',
            (res) => {
                const assetUrl = res && res.attachment && typeof res.attachment.url === 'string'
                    ? res.attachment.url
                    : '';
                if (!assetUrl || lcImageSrcKind(assetUrl) !== 'asset') {
                    toast('Не удалось загрузить изображение');
                    restore();
                    return;
                }
                const nodeNow = lcNode(state, nodeId);
                const chNow = (nodeNow?.chapters || []).find((c) => c.id === chapterId);
                if (!nodeNow || !chNow) { restore(); return; }
                const oldContent = chNow.content || '';
                const newContent = lcReplaceImageUrl(oldContent, info.url, assetUrl);
                if (newContent === oldContent) {
                    toast('Не удалось обновить ссылку на изображение');
                    restore();
                    return;
                }
                // Убираем отложенное сохранение старого текста, чтобы таймер
                // не перезаписал уже заменённую ссылку.
                const pendingKey = `chapter:${chapterId}:content`;
                if (pendingEdits.delete(pendingKey) && pendingEdits.size === 0 && editTimer) {
                    clearTimeout(editTimer);
                    editTimer = null;
                }
                state = {
                    ...state,
                    data: {
                        ...state.data,
                        nodes: state.data.nodes.map((x) => x.id !== nodeId ? x : {
                            ...x,
                            chapters: (x.chapters || []).map((c) => c.id === chapterId ? { ...c, content: newContent } : c),
                        }),
                    },
                };
                if (state.mode === 'edit') {
                    const area = wrap.querySelector('[data-role="content"]') as HTMLTextAreaElement | null;
                    if (area) area.value = newContent;
                    const previewDiv = wrap.querySelector('[data-role="preview"]') as HTMLElement | null;
                    if (previewDiv && !previewDiv.classList.contains('hidden')) {
                        previewDiv.innerHTML = lcMdToHtml(newContent);
                    }
                } else if (wrap.classList.contains('open')) {
                    const inner = wrap.querySelector('.lc-chapter-inner') as HTMLElement | null;
                    if (inner) inner.innerHTML = lcMdToHtml(newContent);
                }
                if (api.updateChapter) {
                    apiCall(
                        () => api.updateChapter!(nodeId, chapterId, { content: newContent }),
                        'Ошибка сохранения главы'
                    );
                }
                toast('Изображение загружено и сохранено как вложение');
            },
            restore
        );
    }

    function onExternalImageClick(e: MouseEvent): void {
        const target = e.target as HTMLElement | null;
        if (!target || typeof target.closest !== 'function' || !shell) return;
        const btn = target.closest('[data-action="load-external-image"]') as HTMLElement | null;
        if (!btn || !shell.contains(btn)) return;
        e.preventDefault();
        e.stopPropagation();
        loadExternalImage(btn);
    }

    // ============================================================
    // режимы и инструменты
    // ============================================================

    function setMode(mode: LCMode): void {
        state = { ...state, mode, tool: 'select', linkFrom: null };
        shell.setAttribute('data-mode', mode);
        updateModeSeg();
        if (mode === 'edit' && state.filter) {
            state = { ...state, filter: null };
            updateNodeStyles();
            updateEdgeStyles();
        }
        updateNodeSelection();
        refreshEditUI();
        closeMenus();
        // Как в LearnNow: на открытой странице темы смена режима перерисовывает её
        // (в «Редакции» появляются поля редактирования), а не закрывает.
        if (pageOpen && pageCurrentId) {
            const fresh = lcNode(state, pageCurrentId);
            if (fresh) {
                renderTopicPage(fresh, fresh.chapters || []);
                pageEl.classList.remove('hidden');
                pageEl.setAttribute('aria-hidden', 'false');
            } else {
                closeTopic();
            }
        }
    }

    function setTool(tool: LCTool): void {
        state = { ...state, tool };
        if (tool !== 'link') state = { ...state, linkFrom: null };
        shell.classList.remove('lc-tool-select', 'lc-tool-add', 'lc-tool-link');
        shell.classList.add('lc-tool-' + (tool === 'delete' ? 'add' : tool));
        shell.classList.toggle('lc-tool-delete', tool === 'delete');
        refreshEditUI();
    }

    function refreshEditUI(): void {
        updateNodeSelection();
        renderEditToolbar();
    }

    function setFilter(dirId: string | null): void {
        state = { ...state, filter: dirId || null };
        updateNodeStyles();
        updateEdgeStyles();
    }

    function centerOn(id: string): void {
        const n = lcNode(state, id);
        if (!n) return;
        const rect = canvasEl.getBoundingClientRect();
        state = {
            ...state,
            view: { x: rect.width / 2 - n.x * state.view.k, y: rect.height / 2 - n.y * state.view.k, k: state.view.k },
        };
        applyTransform();
    }

    // ============================================================
    // панель редактирования
    // ============================================================

    function renderEditToolbar(): void {
        const tb = editToolbar;
        if (!tb) return;
        if (state.mode !== 'edit') { tb.classList.add('hidden'); tb.innerHTML = ''; return; }
        tb.classList.remove('hidden');
        const tool = state.tool;
        const linkFrom = state.linkFrom;
        const sel = state.selectedNode;
        const selNode = sel ? lcNode(state, sel) : null;
        const hints: Record<string, string> = {
            select: 'Перетаскивайте темы мышью. Двойной клик по теме — открыть её страницу. Правый клик — меню темы.',
            add: 'Кликните по свободному месту холста — тема появится там.',
            link: linkFrom ? 'Источник выбран. Кликните по теме-получателю — появится стрелка «от → к».' : 'Кликните по теме-источнику, затем по теме-получателю.',
            delete: 'Кликните по теме, чтобы удалить её вместе со связями.',
        };
        tb.innerHTML =
            `<h4>Редактирование</h4>` +
            `<p class="lc-hint">${esc(hints[tool] || '')}</p>` +
            `<div class="lc-sep-line"></div>` +
            `<div class="lc-tb-list">` +
            `<button class="lc-btn${tool === 'add' ? ' active' : ''}" data-tool="add">${lcIconHtml('plus')}Добавить тему</button>` +
            `<button class="lc-btn${tool === 'link' ? ' active' : ''}" data-tool="link">${lcIconHtml('link')}${linkFrom ? 'Выберите получателя…' : 'Связать темы'}</button>` +
            `<button class="lc-btn${tool === 'select' ? ' active' : ''}" data-tool="select">${lcIconHtml('map')}Выделять и перемещать</button>` +
            (linkFrom ? `<button class="lc-btn" data-tool="cancel-link">${lcIconHtml('x')}Отменить связывание</button>` : '') +
            `</div>` +
            (selNode ? `<div class="lc-sep-line"></div><div class="lc-tb-list">` +
            `<button class="lc-btn" id="lc-tb-open-topic">${lcIconHtml('doc')}Открыть</button>` +
            `<button class="lc-btn" id="lc-tb-direction">${lcIconHtml('flag')}Направление</button>` +
            `</div>` : '') +
            `<div class="lc-sep-line"></div>` +
            `<div class="lc-tb-list">` +
            `<button class="lc-btn" id="lc-tb-reset-view">${lcIconHtml('reset')}Показать весь граф</button>` +
            `</div>`;
        tb.querySelectorAll('[data-tool]').forEach((b) => {
            b.addEventListener('click', () => {
                const t = (b as HTMLElement).dataset.tool!;
                if (t === 'cancel-link') { setTool('select'); return; }
                setTool(state.tool === t ? 'select' : (t as LCTool));
            });
        });
        const openBtn = document.getElementById('lc-tb-open-topic');
        if (openBtn) openBtn.addEventListener('click', () => { if (sel) openTopic(sel); });
        const dirBtn = document.getElementById('lc-tb-direction');
        if (dirBtn) dirBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const n = sel ? lcNode(state, sel) : null;
            if (!n) return;
            const r = (dirBtn as HTMLElement).getBoundingClientRect();
            openDirectionPicker(n, r.left, r.bottom + 6);
        });
        const rv = document.getElementById('lc-tb-reset-view');
        if (rv) rv.addEventListener('click', () => resetView());
    }

    // ============================================================
    // сохранение координат (debounce)
    // ============================================================

    function schedulePositionSave(id: string, x: number, y: number): void {
        dirtyPositions.set(id, { x, y });
        if (positionTimer) clearTimeout(positionTimer);
        positionTimer = setTimeout(flushPositionSave, LC_DEBOUNCE_MS);
    }

    function flushPositionSave(): void {
        if (positionTimer) { clearTimeout(positionTimer); positionTimer = null; }
        if (dirtyPositions.size === 0) return;
        const api = resolveApi();
        const pending: Array<[string, { x: number; y: number }]> = [];
        for (const [id, pos] of Array.from(dirtyPositions.entries())) {
            dirtyPositions.delete(id);
            // Координаты новой темы отправим после присвоения серверного id
            // (их досохранит обработчик createTopic).
            if (pendingNodeIds.has(id)) continue;
            pending.push([id, pos]);
        }
        if (pending.length === 0) return;
        if (!api || !api.updateTopic) {
            toast('Сохранение координат доступно только в приложении');
            return;
        }
        for (const [id, pos] of pending) {
            // локальное состояние не откатываем при ошибке сохранения
            apiCall(() => api.updateTopic!(id, { x: pos.x, y: pos.y }), 'Ошибка сохранения позиции темы');
        }
    }

    // сброс ожидающих сохранений при уходе с вкладки: отправляем всё, что успели накопить
    function clearPendingSaves(): void {
        flushPositionSave();
        flushPendingEdits();
    }

    // ============================================================
    // горячие клавиши (только на вкладке «Обучение», не в input/textarea/contenteditable и модалках)
    // ============================================================

    function onKeyDown(e: KeyboardEvent): void {
        if (!mounted) return;
        if (!canvasEl || !document.contains(canvasEl)) return;
        if (lcIsTypingOrModal(e)) return;
        if (e.key === 'Escape') {
            const back = document.getElementById('lc-modal-backdrop');
            if (back && !back.classList.contains('hidden')) { back.classList.add('hidden'); (document.getElementById('lc-modal-card') as HTMLElement).innerHTML = ''; return; }
            if (document.getElementById('lc-ctx-menu')?.classList.contains('hidden') === false || document.getElementById('lc-icon-picker')?.classList.contains('hidden') === false || document.getElementById('lc-main-menu')?.classList.contains('hidden') === false) { closeMenus(); return; }
            if (state.mode === 'edit' && state.tool !== 'select') { setTool('select'); return; }
            if (pageOpen) { closeTopic(); return; }
            return;
        }
        // остальные горячие клавиши требуют холста
        if (!canvasEl) return;
        if (e.ctrlKey || e.metaKey) {
            if (e.key === '0') { e.preventDefault(); resetView(); return; }
            if (e.key === '1') { e.preventDefault(); setMode('learn'); return; }
            if (e.key === '2') { e.preventDefault(); setMode('edit'); return; }
            return;
        }
        if (e.key === '1') { setMode('learn'); return; }
        if (e.key === '2') { setMode('edit'); return; }
        // Как в LearnNow: на открытой странице темы остальные клавиши холста не мешают.
        if (pageOpen) return;
        if (e.key === '+' || e.key === '=') {
            if (state.mode === 'edit') { setTool('add'); toast('Кликните по холсту, чтобы поставить тему'); }
            return;
        }
        const step = e.shiftKey ? 260 : 90;
        if (e.key === 'ArrowLeft') { state = { ...state, view: lcPan(state, step, 0) }; applyTransform(); return; }
        if (e.key === 'ArrowRight') { state = { ...state, view: lcPan(state, -step, 0) }; applyTransform(); return; }
        if (e.key === 'ArrowUp') { state = { ...state, view: lcPan(state, 0, step) }; applyTransform(); return; }
        if (e.key === 'ArrowDown') { state = { ...state, view: lcPan(state, 0, -step) }; applyTransform(); return; }
    }

    // ============================================================
    // сборка DOM оболочки холста
    // ============================================================

    function buildShell(): void {
        if (!view) return;
        view.innerHTML = '';
        const doc = view.ownerDocument;
        shell = doc.createElement('div');
        shell.className = 'lc-shell';
        shell.setAttribute('data-mode', state.mode);
        shell.innerHTML =
            `<div id="lc-canvas">` +
            `<div id="lc-world">` +
            `<svg id="lc-edges" style="position:absolute;left:0;top:0;width:1px;height:1px;overflow:visible;pointer-events:none">` +
            `<defs>` +
            `<marker id="lc-arrow" viewBox="0 0 10 10" refX="8.2" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0.5 1.2L8.8 5L0.5 8.8" fill="none" stroke="#c2c2c9" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></marker>` +
            `<marker id="lc-arrow-blue" viewBox="0 0 10 10" refX="8.2" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0.5 1.2L8.8 5L0.5 8.8" fill="none" stroke="#0a84ff" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></marker>` +
            `</defs><g id="lc-edge-list"></g></svg>` +
            `<div id="lc-nodes"></div>` +
            `</div>` +
            `</div>` +
            `<div id="lc-toast"></div>` +
            `<div id="lc-topbar">` +
            `<div class="lc-pill lc-brand"><span class="lc-logo">${lcIconHtml('map')}</span><span class="lc-brand-name">LearnNow</span></div>` +
            `<div class="lc-seg" id="lc-mode-seg" role="tablist">` +
            `<button data-mode="learn" role="tab">Учёба</button>` +
            `<button data-mode="edit" role="tab">Редакция</button>` +
            `</div>` +
            `<div class="lc-pill lc-stat" id="lc-top-stat" title="Общий прогресс по всем темам"><span class="lc-stat-dot"></span><span id="lc-stat-text">0%</span></div>` +
            `<button class="lc-pill lc-data-btn" id="lc-main-menu-btn" type="button" title="Импорт, экспорт и данные обучения" aria-haspopup="menu" aria-expanded="false">${lcIconHtml('dots')}<span>Данные</span></button>` +
            `</div>` +
            `<div id="lc-edit-toolbar" class="hidden"></div>` +
            `<section id="lc-page" class="lc-page hidden" aria-hidden="true">` +
            `<div class="lc-page-head"><button class="lc-btn lc-back" id="lc-page-back">${lcIconHtml('back')}Холст</button><div class="lc-page-actions" id="lc-page-actions"></div></div>` +
            `<div class="lc-page-scroll" id="lc-page-scroll"><div class="lc-page-inner" id="lc-page-inner"></div></div>` +
            `</section>` +
            `<div id="lc-ctx-menu" class="lc-menu hidden"></div>` +
            `<div id="lc-main-menu" class="lc-menu hidden" role="menu"></div>` +
            `<div id="lc-icon-picker" class="lc-picker hidden"></div>` +
            `<div id="lc-modal-backdrop" class="lc-modal-backdrop hidden"><div id="lc-modal-card" class="lc-modal-card"></div></div>` +
            `</div>`;
        view.appendChild(shell);

        canvasEl = document.getElementById('lc-canvas')!;
        worldEl = document.getElementById('lc-world')!;
        edgesSvg = document.getElementById('lc-edges')! as unknown as SVGElement;
        edgeList = document.getElementById('lc-edge-list')! as unknown as SVGElement;
        nodesEl = document.getElementById('lc-nodes')!;
        topbarEl = document.getElementById('lc-topbar')!;
        modeSeg = document.getElementById('lc-mode-seg')!;
        statEl = document.getElementById('lc-stat-text')!;
        editToolbar = document.getElementById('lc-edit-toolbar')!;
        pageEl = document.getElementById('lc-page')!;
        pageInner = document.getElementById('lc-page-inner')!;
        pageBack = document.getElementById('lc-page-back')!;
        pageActions = document.getElementById('lc-page-actions')!;
        ctxMenu = document.getElementById('lc-ctx-menu')!;
        iconPicker = document.getElementById('lc-icon-picker')!;
        modalBackdrop = document.getElementById('lc-modal-backdrop')!;
        modalCard = document.getElementById('lc-modal-card')!;
        toastEl = document.getElementById('lc-toast')!;

        // инжектим спрайт иконок один раз
        if (!document.getElementById(LC_SPRITE_ID)) {
            const spr = doc.createElement('div');
            spr.innerHTML = lcSpriteHtml();
            doc.body.appendChild(spr.firstChild as HTMLElement);
        }
        edgeEls.clear();
        nodeEls.clear();

        // режим / инструменты
        $$('#lc-mode-seg button').forEach((b) => {
            b.addEventListener('click', () => setMode((b as HTMLElement).dataset.mode as LCMode));
        });
        const mainMenuBtn = document.getElementById('lc-main-menu-btn');
        if (mainMenuBtn) {
            mainMenuBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                toggleMainMenu();
            });
        }
        pageBack.addEventListener('click', () => closeTopic());
        pageInner.addEventListener('dragover', onChapterDragOver);
        pageInner.addEventListener('drop', onChapterDrop);
        shell.addEventListener('click', onShellLinkClick);
        shell.addEventListener('click', onExternalImageClick);
        shell.addEventListener('auxclick', onShellLinkClick);
        updateModeSeg();

        bindPointer();
        bindWheel();
    }

    // ============================================================
    // монтирование / рендер / размонтирование
    // ============================================================

    function mount(): void {
        if (mounted) return;
        mounted = true;
        buildShell();
        document.addEventListener('keydown', onKeyDown);
        // начальный вид зададим при первом render
    }

    function unmount(): void {
        if (!mounted) return;
        mounted = false;
        clearPendingSaves();
        if (windowBlurHandler) {
            window.removeEventListener('blur', windowBlurHandler);
            windowBlurHandler = null;
        }
        document.removeEventListener('keydown', onKeyDown);
        closeMenus();
        if (pageOpen) closeTopic();
        previewChapters.clear();
        dragChapterId = null;
        if (shell) {
            shell.classList.remove('lc-labels-hidden');
            shell.classList.remove('lc-panning');
        }
        document.body.classList.remove('lc-labels-hidden');
        if (view) view.innerHTML = '';
        // state не сбрасываем: незавершённый createTopic может дочитать локальные
        // правки и досохранить их уже с серверным id.
    }

    function render(summary: { nodes: any[]; links: any[] }): void {
        if (!mounted || !view) return;
        // Перед заменой локального состояния данными сервера досохраняем ожидающие правки.
        clearPendingSaves();
        // при перезагрузке вкладки view мог быть очищен renderLoading() — перестроим оболочку
        if (!canvasEl || !document.contains(canvasEl)) {
            buildShell();
        }
        const nodes: LCNode[] = (summary.nodes || []).map((n: any) => ({
            id: n.id, title: n.title || 'Без названия', subtitle: n.subtitle || '',
            icon: n.icon || 'book', iconColor: n.iconColor || '', x: n.x ?? 0, y: n.y ?? 0,
            order: n.order ?? 0, chapterCount: n.chapterCount, doneCount: n.doneCount,
        }));
        const links: LCLink[] = (summary.links || []).map((l: any) => ({ id: l.id, from: l.from, to: l.to, order: l.order ?? 0 }));
        state = lcCreateState(nodes, links);
        if (pageOpen) closeTopic();
        previewChapters.clear();
        dragChapterId = null;
        if (shell) shell.setAttribute('data-mode', state.mode);
        rebuild();
        updateModeSeg();
        initialView();
        updateStats();
        renderEditToolbar();
    }

    function reload(): void {
        if (!mounted) return;
        // ре-read не требуется: внешний модуль learning.ts вызывает load() и render()
    }

    return {
        mount,
        unmount,
        render,
        isMounted: () => mounted,
        getState: () => state,
    };
}

// ============================================================
// markdown-lite (упрощённо, из LearnNow page.js)
// ============================================================

// Допустимые схемы для ссылок/URL. Управляющие символы и пробелы внутри схемы
// нормализуются, чтобы не пропустить "java\tscript:".
function lcUrlScheme(url: string): { scheme: string; norm: string } {
    const norm = String(url || '').trim().replace(/[\u0000-\u0020\u007f]+/g, '');
    const m = /^([a-z][a-z0-9+.-]*):/i.exec(norm);
    return { scheme: m ? m[1].toLowerCase() : '', norm };
}

function lcIsSafeUrl(url: string, allowDataImage = false): boolean {
    const u = String(url || '').trim();
    if (!u) return false;
    const { scheme, norm } = lcUrlScheme(u);
    if (!scheme) return true; // относительный путь или якорь
    if (scheme === 'http' || scheme === 'https' || scheme === 'mailto' || scheme === 'monolith-asset') {
        return true;
    }
    if (allowDataImage && scheme === 'data') {
        return /^data:image\/(png|jpe?g|gif|webp);/i.test(norm);
    }
    return false;
}

type LCImageSrcKind = 'asset' | 'data' | 'external' | 'blocked';

function lcIsPublicIPv4(host: string): boolean {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (!m) return false;
    const [a, b, c, d] = m.slice(1).map(Number);
    if ([a, b, c, d].some((n) => n < 0 || n > 255)) return false;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
    if (a === 192 && b === 168) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    if (a === 198 && b === 51 && c === 100) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    return true;
}

// Проверка внешнего URL до показа кнопки загрузки и до IPC-вызова.
// Повторяется в main-процессе (там — авторитетная проверка перед сетью).
export function lcExternalImageUrl(raw: string): { ok: boolean; url: string; host: string } {
    const bad = { ok: false, url: '', host: '' };
    const s = String(raw || '').trim();
    if (!s || s.length > 4096 || /[\u0000-\u0020\u007f]/.test(s)) return bad;
    let u: URL;
    try {
        u = new URL(s);
    } catch (_) {
        return bad;
    }
    if (u.protocol !== 'https:' || u.username || u.password) return bad;
    if (u.port && u.port !== '443') return bad;
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    if (!host || host.includes(':') || host.startsWith('[') || !host.includes('.')) return bad;
    if (
        host === 'localhost' ||
        host.endsWith('.localhost') ||
        host.endsWith('.local') ||
        host.endsWith('.internal') ||
        host.endsWith('.lan') ||
        host.endsWith('.home.arpa')
    ) return bad;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host) && !lcIsPublicIPv4(host)) return bad;
    return { ok: true, url: s, host };
}

// Изображения в главах: только вложения Monolith (monolith-asset://att-…) и
// встроенные data:image/*. Безопасные внешние HTTPS-URL показываются
// заглушкой с кнопкой явной загрузки; остальные URL блокируются.
function lcImageSrcKind(url: string): LCImageSrcKind {
    const u = String(url || '').trim();
    if (!u) return 'blocked';
    const { scheme, norm } = lcUrlScheme(u);
    if (scheme === 'monolith-asset') {
        return /^monolith-asset:\/\/att-[a-f0-9]{32}$/i.test(norm) ? 'asset' : 'blocked';
    }
    if (scheme === 'data') {
        return /^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=]+$/i.test(norm) ? 'data' : 'blocked';
    }
    if (scheme === 'https') return lcExternalImageUrl(u).ok ? 'external' : 'blocked';
    return 'blocked';
}

// Заменяет URL у строк Markdown-изображений с тем же адресом (после явной
// загрузки внешнего изображения в хранилище вложений).
export function lcReplaceImageUrl(md: string, oldUrl: string, newUrl: string): string {
    const oldTrim = String(oldUrl || '').trim();
    if (!oldTrim || !newUrl) return String(md || '');
    return String(md || '').split('\n').map((line) => {
        const m = /^(\s*!\[[^\]]*\]\()(.*)(\)\s*)$/.exec(line);
        if (!m || m[2].trim() !== oldTrim) return line;
        return m[1] + newUrl + m[3];
    }).join('\n');
}

function lcMdBlocks(src: string): string {
    const lines = String(src || '').replace(/\r\n?/g, '\n').split('\n');
    let html = '', i = 0, para: string[] = [];
    const flush = () => { if (para.length) { html += '<p>' + para.map(lcInline).join('<br>') + '</p>'; para = []; } };
    while (i < lines.length) {
        const line = lines[i];
        if (/^```/.test(line)) {
            flush(); i++;
            const buf: string[] = [];
            while (i < lines.length && !/^```/.test(lines[i])) { buf.push(lines[i]); i++; }
            i++;
            html += '<pre><code>' + esc(buf.join('\n')) + '</code></pre>';
            continue;
        }
        const align = line.match(/^:::(left|center|right)\s*$/);
        if (align) {
            flush(); i++;
            const buf: string[] = [];
            while (i < lines.length && !/^:::\s*$/.test(lines[i])) { buf.push(lines[i]); i++; }
            if (i < lines.length) i++;
            const innerSrc = buf.join('\n');
            html += `<div class="lc-md-align lc-md-align-${align[1]}">` + (innerSrc.trim() ? lcMdBlocks(innerSrc) : '') + '</div>';
            continue;
        }
        const img = line.match(/^\s*!\[([^\]]*)\]\((.*)\)\s*$/);
        if (img) {
            flush();
            const alt = img[1];
            const url = img[2].trim();
            const kind = lcImageSrcKind(url);
            if (kind === 'asset' || kind === 'data') {
                html += `<img alt="${esc(alt)}" src="${esc(lcUrlScheme(url).norm)}" loading="lazy" decoding="async">`;
            } else if (kind === 'external') {
                const info = lcExternalImageUrl(url);
                html +=
                    `<div class="lc-md-blocked lc-md-blocked-img lc-md-ext-img" data-ext-src="${esc(info.url)}">` +
                    `<div class="lc-md-ext-info">` +
                    `<span class="lc-md-ext-title">${esc(alt || 'Внешнее изображение')}</span>` +
                    `<span class="lc-md-ext-host">${esc(info.host)}</span>` +
                    `<code class="lc-md-ext-url">${esc(info.url)}</code>` +
                    `</div>` +
                    `<button type="button" class="lc-btn lc-sm lc-md-ext-load" data-action="load-external-image">Загрузить изображение</button>` +
                    `</div>`;
            } else {
                html += `<span class="lc-md-blocked lc-md-blocked-img">${esc(alt || 'Изображение')} — изображение заблокировано: разрешены только безопасные HTTPS-ссылки</span>`;
            }
            i++; continue;
        }
        const h = line.match(/^(#{1,3})\s+(.*)$/);
        if (h) { flush(); html += `<h${h[1].length}>${lcInline(esc(h[2]))}</h${h[1].length}>`; i++; continue; }
        if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) { flush(); html += '<hr>'; i++; continue; }
        if (/^>\s?/.test(line)) {
            flush();
            const buf: string[] = [];
            while (i < lines.length && /^>\s?/.test(lines[i])) { buf.push(lines[i].replace(/^>\s?/, '')); i++; }
            html += '<blockquote>' + buf.map((l) => lcInline(esc(l))).join('<br>') + '</blockquote>';
            continue;
        }
        if (/^\s*[-*]\s+/.test(line)) { flush(); const buf: string[] = []; while (i < lines.length) { const m = lines[i].match(/^\s*[-*]\s+(.*)$/); if (!m) break; buf.push('<li>' + lcInline(esc(m[1])) + '</li>'); i++; } html += '<ul>' + buf.join('') + '</ul>'; continue; }
        if (/^\s*\d+[.)]\s+/.test(line)) { flush(); const buf: string[] = []; while (i < lines.length) { const m = lines[i].match(/^\s*\d+[.)]\s+(.*)$/); if (!m) break; buf.push('<li>' + lcInline(esc(m[1])) + '</li>'); i++; } html += '<ol>' + buf.join('') + '</ol>'; continue; }
        if (!line.trim()) { flush(); i++; continue; }
        para.push(esc(line)); i++;
    }
    flush();
    return html;
}

export function lcMdToHtml(src: string): string {
    if (!src || !src.trim()) return '<div class="lc-md-empty">Содержимое главы пока не заполнено.</div>';
    const body = lcMdBlocks(src);
    if (!body) return '<div class="lc-md-empty">Содержимое главы пока не заполнено.</div>';
    return '<div class="lc-md">' + body + '</div>';
}

function lcInline(s: string): string {
    const codes: string[] = [];
    s = s.replace(/`([^`]+)`/g, (m, c) => { codes.push(c); return '\u0000' + (codes.length - 1) + '\u0000'; });
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    s = s.replace(/__([^_]+)__/g, '<u>$1</u>');
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, t, rawUrl) => {
        // К URL применяется то же экранирование, что и ко всему тексту строки;
        // протокол проверяем до подстановки в href (опасные схемы → обычный текст).
        const url = rawUrl.replace(/&amp;/g, '&');
        if (!lcIsSafeUrl(url)) return t;
        const { scheme } = lcUrlScheme(url);
        // Ссылки ведут только во внешний http(s) через подтверждаемый openExternal;
        // mailto/относительные/прочие оставляем текстом.
        if (scheme !== 'http' && scheme !== 'https') return t;
        return '<a href="' + rawUrl + '" target="_blank" rel="noreferrer">' + t + '</a>';
    });
    s = s.replace(/\u0000(\d+)\u0000/g, (m, i) => '<code>' + codes[+i] + '</code>');
    return s;
}

// ============================================================
// форматирование текста главы (кнопки панели редактора)
// ============================================================

function lcApplyInlineFormat(area: HTMLTextAreaElement, before: string, after: string, placeholder: string): void {
    const start = area.selectionStart || 0;
    const end = area.selectionEnd || 0;
    const v = area.value;
    const sel = v.slice(start, end);
    const text = sel || placeholder;
    area.value = v.slice(0, start) + before + text + after + v.slice(end);
    area.dispatchEvent(new Event('input', { bubbles: true }));
    area.focus();
    const s = start + before.length;
    area.setSelectionRange(s, s + text.length);
}

function lcApplyHeading(area: HTMLTextAreaElement, prefix: string): void {
    const start = area.selectionStart || 0;
    const end = area.selectionEnd || 0;
    const v = area.value;
    const lineStart = start > 0 ? v.lastIndexOf('\n', start - 1) + 1 : 0;
    let lineEnd = v.indexOf('\n', end);
    if (lineEnd === -1) lineEnd = v.length;
    const lines = v.slice(lineStart, lineEnd).split('\n');
    const nonEmpty = lines.filter((l) => l.trim());
    const allHave = nonEmpty.length > 0 && nonEmpty.every((l) => l.startsWith(prefix));
    const newLines = lines.map((l) => {
        if (!l.trim()) return l;
        if (allHave) return l.startsWith(prefix) ? l.slice(prefix.length) : l;
        return prefix + l.replace(/^#{1,3}\s+/, '');
    });
    const newBlock = newLines.join('\n');
    area.value = v.slice(0, lineStart) + newBlock + v.slice(lineEnd);
    area.dispatchEvent(new Event('input', { bubbles: true }));
    area.focus();
    area.setSelectionRange(lineStart, lineStart + newBlock.length);
}

function lcApplyAlign(area: HTMLTextAreaElement, dir: 'left' | 'center' | 'right'): void {
    const start = area.selectionStart || 0;
    const end = area.selectionEnd || 0;
    const v = area.value;
    const open = ':::' + dir + '\n';
    const close = '\n:::';
    if (start !== end) {
        const sel = v.slice(start, end);
        area.value = v.slice(0, start) + open + sel + close + v.slice(end);
        area.dispatchEvent(new Event('input', { bubbles: true }));
        area.focus();
        area.setSelectionRange(start + open.length, start + open.length + sel.length);
        return;
    }
    const lineStart = start > 0 ? v.lastIndexOf('\n', start - 1) + 1 : 0;
    let lineEnd = v.indexOf('\n', start);
    if (lineEnd === -1) lineEnd = v.length;
    const line = v.slice(lineStart, lineEnd);
    if (line.trim()) {
        area.value = v.slice(0, lineStart) + open + line + close + v.slice(lineEnd);
        area.dispatchEvent(new Event('input', { bubbles: true }));
        area.focus();
        area.setSelectionRange(lineStart + open.length, lineStart + open.length + line.length);
    } else {
        const block = ':::' + dir + '\n\n:::';
        area.value = v.slice(0, start) + block + v.slice(end);
        area.dispatchEvent(new Event('input', { bubbles: true }));
        area.focus();
        const pos = start + open.length;
        area.setSelectionRange(pos, pos);
    }
}
