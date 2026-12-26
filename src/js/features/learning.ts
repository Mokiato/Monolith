// Feature-модуль вкладки «Обучение».
// Жизненный цикл явный: mount() при открытии вкладки, unmount() при уходе.
// Все временные DOM-обработчики и таймеры принадлежат контроллеру и снимаются в unmount().
// При загрузке графа рендерится холст LearnNow (см. learning-canvas.ts).

import { createLearningCanvas, type LCCanvasController } from './learning-canvas';

export type LearningViewState = 'idle' | 'loading' | 'ready' | 'empty' | 'error';

export interface LearningApiLike {
    getGraphSummary?: () => Promise<unknown> | unknown;
}

export interface LearningFeatureOptions {
    root?: HTMLElement | null;
    getApi?: () => LearningApiLike | null | undefined;
    timeoutMs?: number;
}

export interface LearningBridge {
    mount: () => void;
    unmount: () => void;
    reload: () => void;
    isMounted: () => boolean;
    getState: () => LearningViewState;
}

interface NormalizedNode {
    id: string;
    title: string;
    subtitle: string;
    icon: string;
    iconColor: string;
    x: number;
    y: number;
    order: number;
    chapterCount: number;
    doneCount: number;
}

interface NormalizedLink {
    id: string;
    from: string;
    to: string;
}

const DEFAULT_LOAD_TIMEOUT_MS = 15000;
const MAX_TITLE_LENGTH = 500;
const MAX_SUBTITLE_LENGTH = 500;
const MAX_ICON_LENGTH = 100;
const MAX_ID_LENGTH = 128;

let sharedBridge: LearningBridge | null = null;

function isRecord(value: unknown): value is Record<string, any> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function asText(value: unknown, maxLength: number): string {
    if (typeof value === 'string') return value.trim().slice(0, maxLength);
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return '';
}

function asCount(value: unknown): number {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function normalizeSummary(raw: unknown): { nodes: NormalizedNode[]; links: NormalizedLink[] } | null {
    if (!isRecord(raw) || !Array.isArray(raw.nodes) || !Array.isArray(raw.links)) return null;

    const nodes: NormalizedNode[] = raw.nodes.filter(isRecord).map((node, index) => {
        const chapterCount = asCount(node.chapterCount);
        const doneCount = Math.min(asCount(node.doneCount), chapterCount);
        return {
            id: asText(node.id, MAX_ID_LENGTH) || `node-${index}`,
            title: asText(node.title, MAX_TITLE_LENGTH) || 'Без названия',
            subtitle: asText(node.subtitle, MAX_SUBTITLE_LENGTH),
            icon: asText(node.icon, MAX_ICON_LENGTH),
            iconColor: asText(node.iconColor, MAX_ICON_LENGTH),
            x: typeof node.x === 'number' && Number.isFinite(node.x) ? node.x : 0,
            y: typeof node.y === 'number' && Number.isFinite(node.y) ? node.y : 0,
            order: typeof node.order === 'number' && Number.isFinite(node.order) ? node.order : 0,
            chapterCount,
            doneCount,
        };
    });

    const links: NormalizedLink[] = raw.links
        .filter(isRecord)
        .map((link, index) => ({
            id: asText(link.id, MAX_ID_LENGTH) || `link-${index}`,
            from: asText(link.from, MAX_ID_LENGTH),
            to: asText(link.to, MAX_ID_LENGTH),
        }))
        .filter(link => link.from && link.to);

    return { nodes, links };
}

function errorMessage(code: string | null): string {
    switch (code) {
        case 'timeout':
            return 'Ответ не пришёл вовремя. Попробуйте обновить экран ещё раз.';
        case 'no_db':
            return 'Хранилище обучения ещё не готово. Попробуйте обновить экран.';
        case 'unavailable':
            return 'Канал обучения недоступен. Перезапустите приложение или попробуйте ещё раз.';
        default:
            return 'Не удалось загрузить учебный граф. Попробуйте ещё раз.';
    }
}

function makeElement(doc: Document, tag: string, className = '', text = ''): HTMLElement {
    const el = doc.createElement(tag) as HTMLElement;
    if (className) el.className = className;
    if (text) el.textContent = text;
    return el;
}

export function createLearningFeature(options: LearningFeatureOptions = {}): LearningBridge {
    const root =
        options.root !== undefined ? options.root : document.getElementById('work-learning');
    const view = root ? (root.querySelector('#learningView') as HTMLElement | null) : null;
    const refreshBtn = root
        ? (root.querySelector('#learningRefreshBtn') as HTMLButtonElement | null)
        : null;

    const getApi =
        options.getApi ||
        (() => {
            const electronApi = (window as any).electronAPI;
            return electronApi && electronApi.learning ? electronApi.learning : null;
        });

    const timeoutMs =
        typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
            ? options.timeoutMs
            : DEFAULT_LOAD_TIMEOUT_MS;

    let mounted = false;
    let state: LearningViewState = 'idle';
    let requestSeq = 0;
    let loadTimer: number | null = null;
    let canvasCtrl: LCCanvasController | null = null;

    function clearLoadTimer(): void {
        if (loadTimer !== null) {
            window.clearTimeout(loadTimer);
            loadTimer = null;
        }
    }

    function setState(next: LearningViewState): void {
        state = next;
        if (view) {
            view.dataset.state = next;
            view.setAttribute('aria-busy', next === 'loading' ? 'true' : 'false');
        }
        if (refreshBtn) {
            refreshBtn.disabled = next === 'loading';
        }
    }

    function renderLoading(): void {
        if (!view) return;
        const doc = view.ownerDocument;
        const box = makeElement(doc, 'div', 'learning-state learning-state-loading');
        box.setAttribute('role', 'status');
        const spinner = makeElement(doc, 'span', 'learning-spinner');
        spinner.setAttribute('aria-hidden', 'true');
        const title = makeElement(doc, 'h3', '', 'Загружаем учебный граф');
        const text = makeElement(doc, 'p', '', 'Получаем темы, главы и связи…');
        box.append(spinner, title, text);
        view.replaceChildren(box);
    }

    function renderError(code: string | null): void {
        if (!view) return;
        const doc = view.ownerDocument;
        const box = makeElement(doc, 'div', 'learning-state learning-state-error');
        box.setAttribute('role', 'alert');
        const icon = makeElement(doc, 'span', 'learning-state-icon', '!');
        icon.setAttribute('aria-hidden', 'true');
        const title = makeElement(doc, 'h3', '', 'Не удалось загрузить обучение');
        const text = makeElement(doc, 'p', '', errorMessage(code));
        const retry = makeElement(doc, 'button', 'btn-primary learning-state-btn', 'Повторить');
        retry.setAttribute('type', 'button');
        retry.dataset.learningAction = 'retry';
        box.append(icon, title, text, retry);
        view.replaceChildren(box);
    }

    function renderEmpty(): void {
        if (!view) return;
        const doc = view.ownerDocument;
        const box = makeElement(doc, 'div', 'learning-state learning-state-empty');
        box.setAttribute('role', 'status');
        const icon = makeElement(doc, 'span', 'learning-state-icon', '📚');
        icon.setAttribute('aria-hidden', 'true');
        const title = makeElement(doc, 'h3', '', 'Учебный граф пока пуст');
        const text = makeElement(
            doc,
            'p',
            '',
            'Здесь появятся темы и связи между ними. Обновите экран после импорта или добавления материалов.'
        );
        box.append(icon, title, text);
        view.replaceChildren(box);
    }

    function renderStat(doc: Document, label: string, value: number): HTMLElement {
        const stat = makeElement(doc, 'div', 'learning-stat');
        const labelEl = makeElement(doc, 'span', 'learning-stat-label', label);
        const valueEl = makeElement(doc, 'span', 'learning-stat-value', String(value));
        stat.append(labelEl, valueEl);
        return stat;
    }

    function renderTopicCard(doc: Document, node: NormalizedNode, linksCount: number): HTMLElement {
        const card = makeElement(doc, 'article', 'learning-topic-card');
        card.dataset.nodeId = node.id;

        const head = makeElement(doc, 'div', 'learning-topic-head');
        const icon = makeElement(doc, 'span', 'learning-topic-icon', node.icon || node.title.charAt(0).toUpperCase());
        icon.setAttribute('aria-hidden', 'true');
        const info = makeElement(doc, 'div', 'learning-topic-info');
        const title = makeElement(doc, 'div', 'learning-topic-title', node.title);
        info.append(title);
        if (node.subtitle) info.append(makeElement(doc, 'div', 'learning-topic-subtitle', node.subtitle));
        head.append(icon, info);

        const meta = makeElement(doc, 'div', 'learning-topic-meta');
        const count = makeElement(
            doc,
            'span',
            'learning-topic-count',
            node.chapterCount > 0
                ? `Главы: ${node.doneCount} / ${node.chapterCount}`
                : 'Глав пока нет'
        );
        meta.append(count);
        if (node.chapterCount > 0 && node.doneCount === node.chapterCount) {
            meta.append(makeElement(doc, 'span', 'learning-topic-badge complete', 'Пройдено'));
        } else if (linksCount > 0) {
            meta.append(makeElement(doc, 'span', 'learning-topic-badge', `Связи: ${linksCount}`));
        }

        const progress = makeElement(doc, 'div', 'learning-progress');
        const percent = node.chapterCount > 0 ? Math.round((node.doneCount / node.chapterCount) * 100) : 0;
        progress.setAttribute('role', 'progressbar');
        progress.setAttribute('aria-label', `Пройдено глав: ${node.title}`);
        progress.setAttribute('aria-valuemin', '0');
        progress.setAttribute('aria-valuemax', String(node.chapterCount));
        progress.setAttribute('aria-valuenow', String(node.doneCount));
        const fill = makeElement(doc, 'div', 'learning-progress-fill');
        fill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
        progress.append(fill);

        card.append(head, meta, progress);
        return card;
    }

    function renderReady(summary: { nodes: NormalizedNode[]; links: NormalizedLink[] }): void {
        if (!view) return;
        view.replaceChildren();
        if (!canvasCtrl) {
            canvasCtrl = createLearningCanvas({
                root: root as HTMLElement,
                getApi,
                onReload: () => {
                    if (mounted) load();
                },
            });
            canvasCtrl.mount();
        }
        canvasCtrl.render(summary);
        setState('ready');
    }

    function resolveApi(): LearningApiLike | null {
        try {
            const api = getApi();
            return api && typeof api.getGraphSummary === 'function' ? api : null;
        } catch (_) {
            return null;
        }
    }

    function load(): void {
        if (!mounted || !view) return;
        clearLoadTimer();
        const seq = ++requestSeq;
        setState('loading');
        renderLoading();

        const api = resolveApi();
        if (!api || typeof api.getGraphSummary !== 'function') {
            setState('error');
            renderError('unavailable');
            return;
        }

        loadTimer = window.setTimeout(() => {
            if (!mounted || seq !== requestSeq) return;
            loadTimer = null;
            requestSeq += 1;
            setState('error');
            renderError('timeout');
        }, timeoutMs);

        let request: Promise<any>;
        try {
            request = Promise.resolve(api.getGraphSummary());
        } catch (_) {
            clearLoadTimer();
            setState('error');
            renderError('unavailable');
            return;
        }

        request
            .then((res: any) => {
                if (!mounted || seq !== requestSeq) return;
                clearLoadTimer();
                if (!res || res.ok !== true) {
                    setState('error');
                    renderError(typeof (res && res.error) === 'string' ? res.error : null);
                    return;
                }
                const summary = normalizeSummary(res.summary);
                if (!summary) {
                    setState('error');
                    renderError('invalid_response');
                    return;
                }
                if (summary.nodes.length === 0) {
                    setState('empty');
                    renderEmpty();
                    return;
                }
                setState('ready');
                renderReady(summary);
            })
            .catch(() => {
                if (!mounted || seq !== requestSeq) return;
                clearLoadTimer();
                setState('error');
                renderError('unavailable');
            });
    }

    function handleRootClick(event: Event): void {
        const target = event.target as HTMLElement | null;
        const actionEl = target && typeof target.closest === 'function'
            ? (target.closest('[data-learning-action]') as HTMLElement | null)
            : null;
        if (!actionEl || !root || !root.contains(actionEl)) return;
        const action = actionEl.getAttribute('data-learning-action');
        if (action === 'refresh' || action === 'retry') {
            event.preventDefault();
            load();
        }
    }

    function mount(): void {
        if (!root || !view || mounted) return;
        mounted = true;
        root.addEventListener('click', handleRootClick);
        load();
    }

    function unmount(): void {
        if (!root || !mounted) return;
        mounted = false;
        requestSeq += 1;
        clearLoadTimer();
        root.removeEventListener('click', handleRootClick);
        if (canvasCtrl) {
            canvasCtrl.unmount();
            canvasCtrl = null;
        }
        if (view) view.replaceChildren();
        setState('idle');
    }

    function reload(): void {
        if (!mounted) return;
        load();
    }

    return {
        mount,
        unmount,
        reload,
        isMounted: () => mounted,
        getState: () => state,
    };
}

export function initLearning(options?: LearningFeatureOptions): LearningBridge {
    if (!sharedBridge) sharedBridge = createLearningFeature(options);
    return sharedBridge;
}
