import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    createLearningFeature,
    initLearning,
    type LearningBridge,
} from './learning';

const ROOT_HTML = `
    <div id="work-learning" class="work-content hidden learning-page">
        <div class="learning-shell">
            <button id="learningRefreshBtn" type="button" data-learning-action="refresh">Обновить</button>
            <div id="learningView" data-state="idle" aria-live="polite" aria-busy="false"></div>
        </div>
    </div>
    <div id="promptModal" class="modal hidden">
        <div id="promptModalTitle"></div>
        <div id="promptModalFields"></div>
        <button id="promptOkBtn" class="btn-primary">OK</button>
        <button id="promptCancelBtn" class="btn-secondary">Отмена</button>
        <span class="close-prompt-modal"></span>
    </div>
`;

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

async function flush(times = 4): Promise<void> {
    for (let i = 0; i < times; i += 1) await Promise.resolve();
}

function sampleSummary() {
    return {
        meta: { version: 1 },
        nodes: [
            {
                id: 'n1',
                title: 'Python',
                subtitle: 'Основы',
                icon: '🐍',
                chapterCount: 3,
                doneCount: 2,
            },
            {
                id: 'n2',
                title: '<img src=x onerror=alert(1)>',
                subtitle: '',
                icon: '',
                chapterCount: 1,
                doneCount: 1,
            },
        ],
        links: [
            { id: 'e1', from: 'n1', to: 'n2' },
            { id: 'e2', from: 'n2', to: 'n1' },
        ],
    };
}

let root: HTMLElement;
let view: HTMLElement;
let refreshBtn: HTMLButtonElement;
let bridges: LearningBridge[];

function makeBridge(api: any, timeoutMs?: number): LearningBridge {
    const bridge = createLearningFeature({
        root,
        getApi: () => api,
        timeoutMs,
    });
    bridges.push(bridge);
    return bridge;
}

beforeEach(() => {
    document.body.innerHTML = ROOT_HTML;
    root = document.getElementById('work-learning') as HTMLElement;
    view = document.getElementById('learningView') as HTMLElement;
    refreshBtn = document.getElementById('learningRefreshBtn') as HTMLButtonElement;
    bridges = [];
});

afterEach(() => {
    bridges.forEach((bridge) => bridge.unmount());
    vi.useRealTimers();
    document.body.innerHTML = '';
    delete (window as any).electronAPI;
});

describe('feature-модуль обучения: lifecycle', () => {
    it('монтируется по явному вызову, показывает загрузку и рендерит краткий граф', async () => {
        const pending = deferred<any>();
        const api = { getGraphSummary: vi.fn(() => pending.promise) };
        const bridge = makeBridge(api, 5000);

        expect(bridge.getState()).toBe('idle');
        expect(bridge.isMounted()).toBe(false);
        expect(api.getGraphSummary).not.toHaveBeenCalled();

        bridge.mount();
        expect(bridge.isMounted()).toBe(true);
        expect(bridge.getState()).toBe('loading');
        expect(view.dataset.state).toBe('loading');
        expect(view.getAttribute('aria-busy')).toBe('true');
        expect(refreshBtn.disabled).toBe(true);
        expect(view.querySelector('.learning-state-loading')?.textContent).toContain('Загружаем учебный граф');
        expect(view.querySelector('.learning-spinner')).not.toBeNull();
        expect(api.getGraphSummary).toHaveBeenCalledTimes(1);

        pending.resolve({ ok: true, summary: sampleSummary() });
        await flush();

        expect(bridge.getState()).toBe('ready');
        expect(view.dataset.state).toBe('ready');
        expect(view.getAttribute('aria-busy')).toBe('false');
        expect(refreshBtn.disabled).toBe(false);

        // Холст отрисован вместо списка тем.
        expect(view.querySelector('#lc-canvas')).not.toBeNull();
        expect(view.querySelector('.learning-topic-card')).toBeNull();

        const nodes = Array.from(view.querySelectorAll('.lc-node'));
        expect(nodes).toHaveLength(2);
        expect(nodes[0].textContent).toContain('Python');
        // Python: 2 done из 3 глав → 67%; вторая тема: 1/1 → 100%. Всего 3/4 = 75%.
        expect(view.querySelector('#lc-stat-text')?.textContent).toBe('75%');

        // Пользовательский заголовок выводится только как текст, без HTML-инъекции.
        expect(view.querySelector('img')).toBeNull();
        expect(nodes[1].textContent).toContain('<img src=x onerror=alert(1)>');

        // Две связи отрисованы как рёбра.
        const edges = Array.from(view.querySelectorAll('#lc-edges .lc-edge-path'));
        expect(edges).toHaveLength(2);
    });

    it('показывает пустое состояние для пустого графа', async () => {
        const api = {
            getGraphSummary: vi.fn(async () => ({
                ok: true,
                summary: { nodes: [], links: [] },
            })),
        };
        const bridge = makeBridge(api);

        bridge.mount();
        await flush();

        expect(bridge.getState()).toBe('empty');
        expect(view.dataset.state).toBe('empty');
        expect(view.querySelector('.learning-state-empty')).not.toBeNull();
        expect(view.textContent).toContain('Учебный граф пока пуст');
        expect(view.querySelector('.learning-state-error')).toBeNull();
    });

    it('показывает понятную ошибку и повторяет загрузку по кнопке', async () => {
        const api = {
            getGraphSummary: vi
                .fn()
                .mockResolvedValueOnce({ ok: false, error: 'no_db' })
                .mockResolvedValueOnce({
                    ok: true,
                    summary: {
                        nodes: [{ id: 'n1', title: 'Тема', chapterCount: 0, doneCount: 0 }],
                        links: [],
                    },
                }),
        };
        const bridge = makeBridge(api);

        bridge.mount();
        await flush();

        expect(bridge.getState()).toBe('error');
        expect(view.dataset.state).toBe('error');
        expect(view.querySelector('.learning-state-error')?.getAttribute('role')).toBe('alert');
        expect(view.textContent).toContain('Хранилище обучения ещё не готово');
        expect(view.textContent).not.toContain('no_db');

        const retry = view.querySelector('[data-learning-action="retry"]') as HTMLButtonElement;
        expect(retry).not.toBeNull();
        retry.click();

        expect(bridge.getState()).toBe('loading');
        await flush();

        expect(bridge.getState()).toBe('ready');
        expect(api.getGraphSummary).toHaveBeenCalledTimes(2);
        expect(view.textContent).toContain('Тема');
        expect(view.querySelector('#lc-canvas')).not.toBeNull();
        expect(view.querySelectorAll('.lc-node')).toHaveLength(1);
    });

    it('обрабатывает недоступный API, исключение и некорректный ответ без утечки деталей', async () => {
        const unavailable = makeBridge(null);
        unavailable.mount();
        expect(unavailable.getState()).toBe('error');
        expect(view.textContent).toContain('Канал обучения недоступен');

        unavailable.unmount();
        const throwing = makeBridge({
            getGraphSummary: () => {
                throw new Error('SECRET_PATH C:\\Users\\private');
            },
        });
        throwing.mount();
        await flush();
        expect(throwing.getState()).toBe('error');
        expect(view.textContent).not.toContain('SECRET_PATH');
        expect(view.textContent).not.toContain('private');
        expect(view.querySelector('.learning-state-error')).not.toBeNull();

        throwing.unmount();
        const malformed = makeBridge({
            getGraphSummary: async () => ({ ok: true, summary: { nodes: 'bad', links: [] } }),
        });
        malformed.mount();
        await flush();
        expect(malformed.getState()).toBe('error');
        expect(view.textContent).toContain('Не удалось загрузить учебный граф');

        const brokenFactory = createLearningFeature({
            root,
            getApi: () => {
                throw new Error('factory exploded');
            },
        });
        bridges.push(brokenFactory);
        brokenFactory.mount();
        expect(brokenFactory.getState()).toBe('error');
        expect(view.textContent).not.toContain('exploded');
    });

    it('не допускает повторной загрузки и повторной регистрации обработчиков при повторном mount', async () => {
        const api = {
            getGraphSummary: vi.fn(async () => ({
                ok: true,
                summary: { nodes: [{ id: 'n1', title: 'Тема' }], links: [] },
            })),
        };
        const bridge = makeBridge(api);
        const addSpy = vi.spyOn(root, 'addEventListener');
        const removeSpy = vi.spyOn(root, 'removeEventListener');

        bridge.mount();
        bridge.mount();
        bridge.mount();
        expect(addSpy).toHaveBeenCalledTimes(1);
        expect(api.getGraphSummary).toHaveBeenCalledTimes(1);

        await flush();
        expect(bridge.getState()).toBe('ready');

        refreshBtn.click();
        expect(api.getGraphSummary).toHaveBeenCalledTimes(2);
        await flush();
        expect(bridge.getState()).toBe('ready');

        bridge.unmount();
        expect(bridge.isMounted()).toBe(false);
        expect(bridge.getState()).toBe('idle');
        expect(removeSpy).toHaveBeenCalledTimes(1);
        expect(removeSpy.mock.calls[0][0]).toBe('click');

        bridge.unmount();
        expect(removeSpy).toHaveBeenCalledTimes(1);

        refreshBtn.click();
        expect(api.getGraphSummary).toHaveBeenCalledTimes(2);

        bridge.mount();
        expect(addSpy).toHaveBeenCalledTimes(2);
        expect(api.getGraphSummary).toHaveBeenCalledTimes(3);
        await flush();
        expect(bridge.getState()).toBe('ready');
    });

    it('снимает таймер при уходе с вкладки и игнорирует устаревший ответ', async () => {
        vi.useFakeTimers();
        const pending = deferred<any>();
        const api = { getGraphSummary: vi.fn(() => pending.promise) };
        const bridge = makeBridge(api, 100);

        bridge.mount();
        expect(bridge.getState()).toBe('loading');
        expect(vi.getTimerCount()).toBe(1);

        bridge.unmount();
        expect(vi.getTimerCount()).toBe(0);
        expect(bridge.getState()).toBe('idle');

        // Поздний ответ после ухода с вкладки не должен менять состояние/разметку.
        pending.resolve({
            ok: true,
            summary: { nodes: [{ id: 'n1', title: 'Устаревшая тема' }], links: [] },
        });
        await flush();
        expect(bridge.getState()).toBe('idle');
        expect(view.textContent).not.toContain('Устаревшая тема');
        expect(view.textContent).not.toContain('Загружаем учебный граф');

        // Повторный вход запускает новую загрузку; старый таймер не срабатывает.
        const fresh = deferred<any>();
        api.getGraphSummary.mockImplementationOnce(() => fresh.promise);
        bridge.mount();
        expect(bridge.getState()).toBe('loading');
        expect(vi.getTimerCount()).toBe(1);

        vi.advanceTimersByTime(100);
        expect(bridge.getState()).toBe('error');
        expect(view.textContent).toContain('Ответ не пришёл вовремя');
        expect(vi.getTimerCount()).toBe(0);

        fresh.resolve({
            ok: true,
            summary: { nodes: [{ id: 'n2', title: 'Поздний ответ' }], links: [] },
        });
        await flush();
        expect(bridge.getState()).toBe('error');
        expect(view.textContent).not.toContain('Поздний ответ');
    });

    it('игнорирует ответ предыдущего монтирования после быстрого переключения вкладок', async () => {
        const first = deferred<any>();
        const second = deferred<any>();
        const api = {
            getGraphSummary: vi
                .fn()
                .mockImplementationOnce(() => first.promise)
                .mockImplementationOnce(() => second.promise),
        };
        const bridge = makeBridge(api);

        bridge.mount();
        bridge.unmount();
        bridge.mount();

        second.resolve({
            ok: true,
            summary: { nodes: [{ id: 'n2', title: 'Новая тема' }], links: [] },
        });
        await flush();
        expect(bridge.getState()).toBe('ready');
        expect(view.textContent).toContain('Новая тема');

        first.resolve({
            ok: true,
            summary: { nodes: [{ id: 'n1', title: 'Старая тема' }], links: [] },
        });
        await flush();
        expect(bridge.getState()).toBe('ready');
        expect(view.textContent).toContain('Новая тема');
        expect(view.textContent).not.toContain('Старая тема');
    });

    it('возвращает один и тот же контроллер при повторном initLearning', () => {
        const api = { getGraphSummary: async () => ({ ok: true, summary: { nodes: [], links: [] } }) };
        const first = initLearning({ root, getApi: () => api });
        const second = initLearning({ root, getApi: () => api });
        expect(second).toBe(first);
        expect(first.isMounted()).toBe(false);
        expect(first.getState()).toBe('idle');
    });
});
