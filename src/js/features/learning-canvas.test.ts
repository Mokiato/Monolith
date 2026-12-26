// Тесты чистых функций графа холста LearnNow и жизненного цикла контроллера.
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    lcAddLink,
    lcAddNode,
    lcCreateState,
    lcDirectionOf,
    lcExternalImageUrl,
    lcHasLink,
    lcInitialView,
    lcMdToHtml,
    lcMoveNode,
    lcOverall,
    lcProgressOf,
    lcPan,
    lcRemoveLink,
    lcRemoveNode,
    lcReplaceImageUrl,
    lcResetView,
    lcMoveChapterBy,
    lcReorderChapters,
    lcZoomAt,
    type LCNode,
    type LCLink,
    createLearningCanvas,
    LC_MIN_K,
    LC_MAX_K,
} from './learning-canvas';

const rect = { left: 0, top: 0, width: 800, height: 600 } as DOMRect;

function node(id: string, x = 0, y = 0, chapters: any[] = []): LCNode {
    return { id, title: `Тема ${id}`, subtitle: '', icon: 'book', iconColor: '', x, y, order: 0, chapters };
}

describe('чистые функции графа', () => {
    it('lcZoomAt ограничивает масштаб и зуммирует к курсором', () => {
        const state = lcCreateState([], []);
        const far = lcZoomAt(state, 100, 400, 300, rect);
        expect(far.k).toBe(LC_MAX_K);
        const near = lcZoomAt(state, 0.001, 400, 300, rect);
        expect(near.k).toBe(LC_MIN_K);
        // зум к центру, когда курсор не задан
        const center = lcZoomAt(state, 2, null, null, rect);
        expect(center.k).toBe(2);
        // при зуме к центру точка экрана под курсором остаётся на месте в мировых координатах
        expect(center.x).toBe(-rect.width / 2);
        expect(center.y).toBe(-rect.height / 2);
        // зум к позиции курсора
        const atCursor = lcZoomAt(state, 2, 100, 100, rect);
        expect(atCursor.k).toBe(2);
        expect(atCursor.x).not.toBe(rect.width / 2);
    });

    it('lcPan сдвигает вид', () => {
        const state = lcCreateState([], []);
        state.view = { x: 10, y: 20, k: 1 };
        const panned = lcPan(state, 50, -30);
        expect(panned.x).toBe(60);
        expect(panned.y).toBe(-10);
        expect(panned.k).toBe(1);
    });

    it('lcAddNode создаёт узел, lcRemoveNode удаляет его и связи', () => {
        const state = lcCreateState(
            [node('a'), node('b')],
            [{ id: 'e1', from: 'a', to: 'b', order: 0 }]
        );
        const added = lcAddNode(state, { x: 5, y: 7, title: 'Новая' });
        expect(added.state.data.nodes).toHaveLength(3);
        expect(added.node.title).toBe('Новая');
        expect(added.node.x).toBe(5);
        expect(added.node.y).toBe(7);

        const removed = lcRemoveNode(added.state, 'a');
        expect(removed.data.nodes).toHaveLength(2);
        expect(removed.data.links).toHaveLength(0); // связь с удалённым узлом тоже удалена
    });

    it('lcAddLink / lcRemoveLink', () => {
        const state = lcCreateState([node('a'), node('b')], []);
        const added = lcAddLink(state, 'a', 'b');
        expect(added).not.toBeNull();
        if (!added) throw new Error('expected link');
        expect(added.state.data.links).toHaveLength(1);
        // дубликат не создаётся
        expect(lcAddLink(added.state, 'a', 'b')).toBeNull();
        // связь на самого себя не создаётся
        expect(lcAddLink(added.state, 'a', 'a')).toBeNull();
        const removed = lcRemoveLink(added.state, 'e_');
        expect(removed.data.links).toHaveLength(1); // id не совпал
        const removed2 = lcRemoveLink(added.state, added.link.id);
        expect(removed2.data.links).toHaveLength(0);
    });

    it('lcHasLink', () => {
        const state = lcCreateState(
            [node('a'), node('b')],
            [{ id: 'e1', from: 'a', to: 'b', order: 0 }]
        );
        expect(lcHasLink(state, 'a', 'b')).toBe(true);
        expect(lcHasLink(state, 'b', 'a')).toBe(false);
    });

    it('lcMoveNode перемещает узел', () => {
        const state = lcCreateState([node('a', 10, 20)], []);
        const moved = lcMoveNode(state, 'a', 100, 200);
        const n = moved.data.nodes[0];
        expect(n.x).toBe(100);
        expect(n.y).toBe(200);
    });

    it('lcResetView центрирует граф', () => {
        const state = lcCreateState([node('a', 1000, 1000)], []);
        const view = lcResetView(state, rect);
        expect(view.k).toBeGreaterThan(0);
        expect(view.k).toBeLessThanOrEqual(1.05);
        // пустой граф — центр холста
        const empty = lcResetView(lcCreateState([], []), rect);
        expect(empty.x).toBe(rect.width / 2);
        expect(empty.y).toBe(rect.height / 2);
    });

    it('lcInitialView задаёт стартовый вид', () => {
        const state = lcCreateState([], []);
        const view = lcInitialView(state, rect);
        expect(view.k).toBe(0.62);
    });

    it('lcProgressOf считает по главам и по сводке', () => {
        const withChapters = node('a', 0, 0, [
            { id: 'c1', title: '1', done: true, content: '', order: 0 },
            { id: 'c2', title: '2', done: false, content: '', order: 1 },
        ]);
        expect(lcProgressOf(withChapters)).toEqual({ total: 2, done: 1, percent: 50 });
        const summaryNode = { ...node('a'), chapterCount: 4, doneCount: 3 };
        expect(lcProgressOf(summaryNode)).toEqual({ total: 4, done: 3, percent: 75 });
        expect(lcProgressOf({ ...node('a'), chapterCount: 0, doneCount: 0 })).toEqual({ total: 0, done: 0, percent: 0 });
    });

    it('lcOverall считает общий прогресс', () => {
        const state = lcCreateState(
            [
                node('a', 0, 0, [{ id: 'c1', title: '1', done: true, content: '', order: 0 }]),
                { ...node('b'), chapterCount: 2, doneCount: 1 },
            ],
            []
        );
        expect(lcOverall(state)).toEqual({ total: 3, done: 2, percent: 67 });
    });

    it('lcDirectionOf возвращает направление по умолчанию, по цвету и по префиксу', () => {
        expect(lcDirectionOf(null).id).toBe('basics');
        expect(lcDirectionOf({ ...node('x'), iconColor: 'ai' }).id).toBe('ai');
        expect(lcDirectionOf({ ...node('x'), iconColor: '#0a9396' }).id).toBe('ai');
        expect(lcDirectionOf({ ...node('L2'), iconColor: '' }).id).toBe('security');
    });

    it('lcMdToHtml экранирует пользовательский HTML и разметку', () => {
        const html = lcMdToHtml('# Заголовок\n\n**жирный** <script>alert(1)</script>\n\n- пункт');
        expect(html).toContain('<h1>Заголовок</h1>');
        expect(html).toContain('<strong>жирный</strong>');
        expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
        expect(html).not.toContain('<script>');
        expect(html).toContain('<li>пункт</li>');
        // опасные протоколы не попадают в href/src, безопасные — остаются
        const unsafe = lcMdToHtml('[клик](javascript:alert(1))\n\n![x](javascript:alert(1))');
        expect(unsafe).not.toContain('javascript:');
        // обход через управляющие символы/пробелы внутри схемы тоже блокируется
        const unsafeTab = lcMdToHtml('![x](java\tscript:alert(1))\n\n![y]( javascript:alert(1))');
        expect(unsafeTab).not.toContain('src="java');
        expect(unsafeTab).not.toContain('src=" javascript');
        expect(unsafeTab).not.toContain('href="java');
        const safe = lcMdToHtml('[ссылка](https://example.com)\n\n![картинка](monolith-asset://att-0123456789abcdef0123456789abcdef)');
        expect(safe).toContain('href="https://example.com"');
        expect(safe).toContain('src="monolith-asset://att-0123456789abcdef0123456789abcdef"');
    });

    it('lcMdToHtml экранирует HTML в цитатах, списках, заголовках и коде', () => {
        const quote = lcMdToHtml('> <img src=x onerror=alert(1)>\n> **жирный**');
        expect(quote).not.toContain('<img');
        expect(quote).toContain('&lt;img src=x onerror=alert(1)&gt;');
        expect(quote).toContain('<blockquote>');
        expect(quote).toContain('<strong>жирный</strong>');

        const list = lcMdToHtml('- <script>alert(1)</script>\n- *курсив*');
        expect(list).not.toContain('<script>');
        expect(list).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
        expect(list).toContain('<em>курсив</em>');

        const heading = lcMdToHtml('## <b onmouseover="x">T</b>');
        expect(heading).not.toContain('<b ');
        expect(heading).toContain('&lt;b onmouseover=&quot;x&quot;&gt;T&lt;/b&gt;');

        const code = lcMdToHtml('```\n<script>alert(1)</script>\n```');
        expect(code).toContain('<pre><code>&lt;script&gt;alert(1)&lt;/script&gt;</code></pre>');
        expect(code).not.toContain('<script>');

        const inline = lcMdToHtml('текст `<b>x</b>` и <i>y</i>');
        expect(inline).toContain('<code>&lt;b&gt;x&lt;/b&gt;</code>');
        expect(inline).toContain('&lt;i&gt;y&lt;/i&gt;');
        expect(inline).not.toContain('<i>y</i>');
    });

    it('lcMdToHtml не загружает внешние изображения автоматически: placeholder с доменом/адресом и кнопкой', () => {
        const extUrl = 'https://cdn.example.com/track.png';
        const ext = lcMdToHtml('![схема](' + extUrl + ')');
        expect(ext).not.toContain('<img');
        // В placeholder URL лежит только в data-ext-src, но не в src изображения/ссылки.
        expect(ext).not.toMatch(/\ssrc="https?:/i);
        expect(ext).not.toContain('href="https://');
        expect(ext).toContain('lc-md-blocked-img');
        expect(ext).toContain('lc-md-ext-img');
        expect(ext).toContain('data-ext-src="' + extUrl + '"');
        expect(ext).toContain('cdn.example.com');
        expect(ext).toContain(extUrl);
        expect(ext).toContain('Загрузить изображение');
        expect(ext).toContain('схема');

        // Небезопасные/не-HTTPS URL блокируются и не получают кнопку загрузки.
        const unsafeUrls = [
            'http://cdn.example.com/a.png',
            '//cdn.example.com/a.png',
            'img/a.png',
            'https://localhost/a.png',
            'https://127.0.0.1/a.png',
            'https://10.0.0.1/a.png',
            'https://169.254.169.254/a.png',
            'https://user:pass@cdn.example.com/a.png',
            'https://cdn.example.com:8443/a.png',
            'https://bad_host/a.png',
            'javascript:alert(1)',
            'file:///C:/Windows/win.ini',
        ];
        for (const url of unsafeUrls) {
            const blocked = lcMdToHtml('![x](' + url + ')');
            expect(blocked).not.toContain('<img');
            expect(blocked).not.toContain('load-external-image');
            expect(blocked).not.toContain('data-ext-src');
            expect(blocked).toContain('lc-md-blocked');
        }

        const dataImg = lcMdToHtml('![pixel](data:image/png;base64,iVBORw0KGgo=)');
        expect(dataImg).toContain('<img alt="pixel" src="data:image/png;base64,iVBORw0KGgo=" loading="lazy" decoding="async">');
        const dataSvg = lcMdToHtml('![svg](data:image/svg+xml;base64,PHN2Zz4=)');
        expect(dataSvg).not.toContain('<img');
        expect(dataSvg).toContain('lc-md-blocked');

        const okAsset = lcMdToHtml('![asset](monolith-asset://att-0123456789abcdef0123456789abcdef)');
        expect(okAsset).toContain('src="monolith-asset://att-0123456789abcdef0123456789abcdef" loading="lazy" decoding="async"');
        const badAsset = lcMdToHtml('![x](monolith-asset://att-nothex)');
        expect(badAsset).not.toContain('<img');
        expect(badAsset).toContain('lc-md-blocked');
    });

    it('lcExternalImageUrl и lcReplaceImageUrl проверяют HTTPS и заменяют только нужный URL', () => {
        expect(lcExternalImageUrl('https://cdn.example.com/pic.png?size=2')).toEqual({
            ok: true,
            url: 'https://cdn.example.com/pic.png?size=2',
            host: 'cdn.example.com',
        });
        for (const bad of [
            '',
            'http://cdn.example.com/pic.png',
            'https://localhost/pic.png',
            'https://127.0.0.1/pic.png',
            'https://[::1]/pic.png',
            'https://user:pass@cdn.example.com/pic.png',
            'https://cdn.example.com:8443/pic.png',
            'https://cdn.example.com/pic.png extra',
            'file:///C:/pic.png',
            'javascript:alert(1)',
        ]) {
            expect(lcExternalImageUrl(bad).ok, bad).toBe(false);
        }

        const oldUrl = 'https://cdn.example.com/a.png';
        const assetUrl = 'monolith-asset://att-0123456789abcdef0123456789abcdef';
        const md = 'До\n![a](' + oldUrl + ')\n![b](https://cdn.example.com/b.png)\nПосле';
        const replaced = lcReplaceImageUrl(md, oldUrl, assetUrl);
        expect(replaced).toBe(
            'До\n![a](' + assetUrl + ')\n![b](https://cdn.example.com/b.png)\nПосле'
        );
        expect(lcReplaceImageUrl(md, 'https://cdn.example.com/missing.png', assetUrl)).toBe(md);
    });

    it('lcMdToHtml блокирует не-http(s) ссылки (mailto, file, javascript) и оставляет http(s)', () => {
        for (const href of ['file:///C:/Windows/win.ini', 'mailto:a@b.c', 'javascript:alert(1)', 'java\tscript:alert(1)', 'data:text/html,<script>alert(1)</script>', '//evil.example']) {
            const html = lcMdToHtml('[текст](' + href + ')');
            expect(html).not.toContain('<a ');
            expect(html).toContain('текст');
        }
        const ok = lcMdToHtml('[сайт](https://example.com/a?b=1&c=2)');
        expect(ok).toContain('<a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noreferrer">сайт</a>');
    });

    it('lcMdToHtml поддерживает выравнивание :::left|center|right и не ломает вложенный markdown', () => {
        const html = lcMdToHtml(':::center\n# Заголовок\n\n**жирный**\n:::\n\n:::right\n> цитата\n:::\n\n:::left\n- пункт\n:::');
        expect(html).toContain('<div class="lc-md-align lc-md-align-center"><h1>Заголовок</h1>');
        expect(html).toContain('<p><strong>жирный</strong></p></div>');
        expect(html).toContain('<div class="lc-md-align lc-md-align-right"><blockquote>цитата</blockquote></div>');
        expect(html).toContain('<div class="lc-md-align lc-md-align-left"><ul><li>пункт</li></ul></div>');
        // внутри выравнивания не должно быть вложенных .lc-md
        expect(html.match(/class="lc-md"/g)).toHaveLength(1);
    });

    it('lcReorderChapters и lcMoveChapterBy переставляют главы и нормализуют order', () => {
        const chapters = [
            { id: 'c1', title: '1', done: false, content: '', order: 0 },
            { id: 'c2', title: '2', done: true, content: '', order: 1 },
            { id: 'c3', title: '3', done: false, content: '', order: 2 },
        ];
        const dragFirstAfterLast = lcReorderChapters(chapters, 'c1', 'c3', false);
        expect(dragFirstAfterLast?.map((c) => c.id)).toEqual(['c2', 'c3', 'c1']);
        expect(dragFirstAfterLast?.map((c) => c.order)).toEqual([0, 1, 2]);
        const dragLastBeforeFirst = lcReorderChapters(chapters, 'c3', 'c1', true);
        expect(dragLastBeforeFirst?.map((c) => c.id)).toEqual(['c3', 'c1', 'c2']);
        // исходный массив не мутируется
        expect(chapters.map((c) => c.id)).toEqual(['c1', 'c2', 'c3']);
        // бессмысленные/некорректные перестановки
        expect(lcReorderChapters(chapters, 'c1', 'c1', true)).toBeNull();
        expect(lcReorderChapters(chapters, 'nope', 'c1', true)).toBeNull();
        expect(lcReorderChapters(chapters, 'c1', 'nope', true)).toBeNull();
        // перестановка на то же место возвращает тот же порядок
        expect(lcReorderChapters(chapters, 'c1', 'c2', true)?.map((c) => c.id)).toEqual(['c1', 'c2', 'c3']);

        expect(lcMoveChapterBy(chapters, 'c2', -1)?.map((c) => c.id)).toEqual(['c2', 'c1', 'c3']);
        expect(lcMoveChapterBy(chapters, 'c2', 1)?.map((c) => c.id)).toEqual(['c1', 'c3', 'c2']);
        expect(lcMoveChapterBy(chapters, 'c2', 1)?.map((c) => c.order)).toEqual([0, 1, 2]);
        expect(lcMoveChapterBy(chapters, 'c1', -1)).toBeNull();
        expect(lcMoveChapterBy(chapters, 'c3', 1)).toBeNull();
        expect(lcMoveChapterBy(chapters, 'nope', 1)).toBeNull();
    });
});

describe('контроллер холста: обработчики не дублируются при переключении вкладок', () => {
    let root: HTMLElement;
    let docAddSpy: ReturnType<typeof vi.spyOn>;
    let docRemoveSpy: ReturnType<typeof vi.spyOn>;
    let winAddSpy: ReturnType<typeof vi.spyOn>;
    let winRemoveSpy: ReturnType<typeof vi.spyOn>;

    function makeRoot(): HTMLElement {
        const el = document.createElement('div');
        el.id = 'work-learning';
        el.innerHTML = `
            <button id="learningRefreshBtn" type="button" data-learning-action="refresh">Обновить</button>
            <div id="learningView"></div>
        `;
        document.body.appendChild(el);
        return el;
    }

    const callsOf = (spy: ReturnType<typeof vi.spyOn>, type: string): number =>
        (spy.mock.calls as any[]).filter((c) => c[0] === type).length;

    beforeEach(() => {
        root = makeRoot();
        docAddSpy = vi.spyOn(document, 'addEventListener');
        docRemoveSpy = vi.spyOn(document, 'removeEventListener');
        winAddSpy = vi.spyOn(window, 'addEventListener');
        winRemoveSpy = vi.spyOn(window, 'removeEventListener');
    });

    afterEach(() => {
        // сохраняем контейнер тостов и SVG-спрайт: модули кэшируют ссылки на них
        for (const child of Array.from(document.body.children)) {
            if (child.id === 'toastStack') child.innerHTML = '';
            else if (child.id !== 'lc-sprite') child.remove();
        }
        docAddSpy.mockRestore();
        docRemoveSpy.mockRestore();
        winAddSpy.mockRestore();
        winRemoveSpy.mockRestore();
    });

    it('не создаёт повторные обработчики клавиатуры и blur при mount/unmount/mount', () => {
        const ctrl = createLearningCanvas({
            root,
            getApi: () => null,
        });

        ctrl.mount();
        ctrl.mount(); // повторный mount идемпотентен
        expect(callsOf(docAddSpy, 'keydown')).toBe(1);
        expect(callsOf(winAddSpy, 'blur')).toBe(1);

        ctrl.unmount();
        expect(ctrl.isMounted()).toBe(false);
        expect(callsOf(docRemoveSpy, 'keydown')).toBe(1);
        expect(callsOf(winRemoveSpy, 'blur')).toBe(1);

        // повторный вход — один новый обработчик, старый уже снят
        ctrl.mount();
        expect(callsOf(docAddSpy, 'keydown')).toBe(2);
        expect(callsOf(docRemoveSpy, 'keydown')).toBe(1);
        expect(callsOf(winAddSpy, 'blur')).toBe(2);
        expect(callsOf(winRemoveSpy, 'blur')).toBe(1);
        expect(callsOf(docAddSpy, 'keydown') - callsOf(docRemoveSpy, 'keydown')).toBe(1);
        expect(callsOf(winAddSpy, 'blur') - callsOf(winRemoveSpy, 'blur')).toBe(1);

        ctrl.unmount();
        expect(ctrl.isMounted()).toBe(false);
        expect(callsOf(docRemoveSpy, 'keydown')).toBe(2);
        expect(callsOf(winRemoveSpy, 'blur')).toBe(2);
        expect(callsOf(docAddSpy, 'keydown') - callsOf(docRemoveSpy, 'keydown')).toBe(0);
        expect(callsOf(winAddSpy, 'blur') - callsOf(winRemoveSpy, 'blur')).toBe(0);
    });

    it('переключает режим клавишами 1/2, но не перехватывает ввод в поле', () => {
        const ctrl = createLearningCanvas({ root, getApi: () => null });
        ctrl.mount();
        ctrl.render({ nodes: [node('n1')], links: [] });

        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
        expect(ctrl.getState().mode).toBe('edit');
        const seg = root.querySelector('#lc-mode-seg')!;
        expect(seg.querySelector('button[data-mode="edit"]')?.classList.contains('active')).toBe(true);
        expect(seg.querySelector('button[data-mode="learn"]')?.classList.contains('active')).toBe(false);

        const input = document.createElement('input');
        root.appendChild(input);
        input.focus();
        input.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
        expect(ctrl.getState().mode).toBe('edit');

        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
        expect(ctrl.getState().mode).toBe('learn');

        ctrl.unmount();
        // после ухода с вкладки клавиши холста больше не перехватываются
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
        expect(ctrl.getState().mode).toBe('learn');
    });

    function makeApi(overrides: Record<string, any> = {}): any {
        return {
            createTopic: vi.fn(async (input: any) => ({
                ok: true,
                node: {
                    id: 'srv-new', title: input.title, subtitle: input.subtitle,
                    icon: input.icon, iconColor: input.iconColor, x: input.x, y: input.y, order: 0,
                },
            })),
            updateTopic: vi.fn(async () => ({ ok: true })),
            deleteTopic: vi.fn(async () => ({ ok: true })),
            createLink: vi.fn(async (l: any) => ({ ok: true, link: { id: 'srv-link', from: l.from, to: l.to, order: 0 } })),
            deleteLink: vi.fn(async () => ({ ok: true })),
            getTopic: vi.fn(async (id: string) => ({
                ok: true,
                topic: {
                    node: { id, title: 'Тема', subtitle: '', icon: 'book', iconColor: '', x: 0, y: 0, order: 0 },
                    chapters: [],
                },
            })),
            createChapter: vi.fn(async () => ({
                ok: true,
                chapter: { id: 'srv-ch', title: '', content: '', done: false, order: 0 },
            })),
            updateChapter: vi.fn(async () => ({ ok: true })),
            deleteChapter: vi.fn(async () => ({ ok: true })),
            setChapterDone: vi.fn(async () => ({ ok: true })),
            addImage: vi.fn(async () => ({ ok: true, canceled: true })),
            ...overrides,
        };
    }

    function pointer(type: string, target: EventTarget, clientX = 0, clientY = 0, button = 0): void {
        target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button, clientX, clientY }));
    }

    const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
    const toastText = (): string => document.getElementById('toastStack')?.textContent || '';

    it('открывает тему с главами, отмечает главу и перерисовывает страницу при смене режима', async () => {
        const api = makeApi({
            getTopic: vi.fn(async (id: string) => ({
                ok: true,
                topic: {
                    node: { id, title: 'Сети', subtitle: 'Основы', icon: 'globe', iconColor: 'ai', x: 0, y: 0, order: 0 },
                    chapters: [
                        { id: 'c1', title: 'Первая', content: 'Текст', done: false, order: 0 },
                        { id: 'c2', title: 'Вторая', content: '', done: false, order: 1 },
                    ],
                },
            })),
        });
        const ctrl = createLearningCanvas({ root, getApi: () => api });
        ctrl.mount();
        ctrl.render({ nodes: [node('n1', 0, 0, [])], links: [] });

        // клик по узлу в режиме учёбы открывает страницу темы
        const nodeEl = root.querySelector('#lc-nodes .lc-node[data-id="n1"]')!;
        pointer('pointerdown', nodeEl, 100, 100);
        pointer('pointerup', root.querySelector('#lc-canvas')!, 100, 100);
        await tick();

        expect(api.getTopic).toHaveBeenCalledWith('n1');
        expect(root.querySelector('#lc-page')!.classList.contains('hidden')).toBe(false);
        expect(root.querySelectorAll('#lc-chapters-list .lc-chapter')).toHaveLength(2);
        expect(root.querySelector('#lc-prog-count')!.textContent).toBe('0 из 2');

        // отметка главы сохраняется точечно и обновляет прогресс страницы/узла/топбара
        (root.querySelector('#lc-chapters-list .lc-chapter .lc-done-btn') as HTMLElement).click();
        const st = ctrl.getState();
        expect(st.data.nodes[0].chapters![0].done).toBe(true);
        expect(api.setChapterDone).toHaveBeenCalledWith('n1', 'c1', true);
        expect(st.data.nodes[0].doneCount).toBe(1);
        expect(root.querySelector('#lc-prog-count')!.textContent).toBe('1 из 2');
        expect(root.querySelector('#lc-stat-text')!.textContent).toBe('50%');
        expect(root.querySelector('#lc-finished-wrap')!.textContent).toBe('');

        // вторая глава завершает тему: 100% и баннер
        (root.querySelectorAll('#lc-chapters-list .lc-done-btn')[1] as HTMLElement).click();
        expect(ctrl.getState().data.nodes[0].doneCount).toBe(2);
        expect(root.querySelector('#lc-prog-count')!.textContent).toBe('2 из 2');
        expect(root.querySelector('#lc-prog-pct')!.textContent).toBe('100%');
        expect(root.querySelector('#lc-stat-text')!.textContent).toBe('100%');
        expect((root.querySelector('#lc-prog-fill') as HTMLElement).style.width).toBe('100%');
        expect(root.querySelector('#lc-finished-wrap')!.textContent).toContain('Тема пройдена полностью');
        // повторный клик снимает отметку и откатывает прогресс
        (root.querySelectorAll('#lc-chapters-list .lc-done-btn')[1] as HTMLElement).click();
        expect(root.querySelector('#lc-prog-count')!.textContent).toBe('1 из 2');
        expect(root.querySelector('#lc-stat-text')!.textContent).toBe('50%');
        expect(root.querySelector('#lc-finished-wrap')!.textContent).toBe('');

        // смена режима не закрывает страницу темы, а включает в ней редактирование
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
        expect(ctrl.getState().mode).toBe('edit');
        expect(root.querySelector('#lc-page')!.classList.contains('hidden')).toBe(false);
        expect(root.querySelector('#lc-add-chapter-btn')).not.toBeNull();

        ctrl.unmount();
    });

    it('новая глава получает серверный id, а несохранённая правка досохраняется при уходе с вкладки', async () => {
        const api = makeApi();
        const ctrl = createLearningCanvas({ root, getApi: () => api });
        ctrl.mount();
        ctrl.render({ nodes: [node('n1', 0, 0, [{ id: 'c1', title: 'Старая', content: '', done: false, order: 0 }])], links: [] });

        pointer('pointerdown', root.querySelector('#lc-nodes .lc-node[data-id="n1"]')!, 50, 50);
        pointer('pointerup', root.querySelector('#lc-canvas')!, 50, 50);
        await tick();
        // в сводке глав нет — главы подгружены из getTopic (пустой список)
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
        (root.querySelector('#lc-add-chapter-btn') as HTMLElement).click();
        await tick();

        expect(api.createChapter).toHaveBeenCalled();
        const chapters = root.querySelectorAll('#lc-chapters-list .lc-chapter');
        expect(chapters).toHaveLength(1);
        expect((chapters[0] as HTMLElement).dataset.id).toBe('srv-ch');

        const input = chapters[0].querySelector('[data-role="title"]') as HTMLInputElement;
        expect(input).not.toBeNull();
        input.value = 'Глава 1';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        ctrl.unmount(); // должен сбросить отложенное сохранение

        expect(api.updateChapter).toHaveBeenCalledWith('n1', 'srv-ch', { title: 'Глава 1' });
    });

    it('перетаскивание сохраняет координаты; при ошибке IPC локальное состояние не теряется', async () => {
        const api = makeApi({
            updateTopic: vi.fn(async () => ({ ok: false, error: 'db_locked' })),
        });
        const ctrl = createLearningCanvas({ root, getApi: () => api });
        ctrl.mount();
        ctrl.render({ nodes: [node('n1', 10, 20, [])], links: [] });
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));

        const nodeEl = root.querySelector('#lc-nodes .lc-node[data-id="n1"]') as HTMLElement;
        pointer('pointerdown', nodeEl, 100, 100);
        pointer('pointermove', root.querySelector('#lc-canvas')!, 200, 160);
        pointer('pointerup', root.querySelector('#lc-canvas')!, 200, 160);
        await tick();

        const moved = ctrl.getState().data.nodes[0];
        expect(moved.x).toBeGreaterThan(10);
        expect(moved.y).toBeGreaterThan(20);
        expect(nodeEl.style.left).toBe(moved.x + 'px');
        expect(api.updateTopic).toHaveBeenCalledWith('n1', { x: moved.x, y: moved.y });
        // ошибка сохранения: координаты не откатываются, пользователь видит сообщение
        expect(ctrl.getState().data.nodes[0].x).toBe(moved.x);
        expect(ctrl.getState().data.nodes[0].y).toBe(moved.y);
        expect(toastText()).toContain('Ошибка сохранения позиции темы');
        expect(toastText()).toContain('db_locked');

        ctrl.unmount();
    });

    it('создаёт тему сразу (createTopic) и подменяет временный id на серверный', async () => {
        const api = makeApi();
        const ctrl = createLearningCanvas({ root, getApi: () => api });
        ctrl.mount();
        ctrl.render({ nodes: [node('n1', 0, 0, [])], links: [] });
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
        (root.querySelector('#lc-edit-toolbar [data-tool="add"]') as HTMLElement).click();

        pointer('pointerdown', root.querySelector('#lc-canvas')!, 400, 300);
        await tick();

        expect(api.createTopic).toHaveBeenCalledTimes(1);
        const nodes = ctrl.getState().data.nodes;
        expect(nodes).toHaveLength(2);
        expect(nodes[1].id).toBe('srv-new');
        expect(root.querySelector('#lc-nodes .lc-node[data-id="srv-new"]')).not.toBeNull();
        expect(root.querySelectorAll('#lc-nodes .lc-node')).toHaveLength(2);

        ctrl.unmount();
    });

    it('перемещение новой темы до подтверждения создания досохраняется с серверным id', async () => {
        let resolveCreate: (v: any) => void = () => {};
        const createPromise = new Promise((r) => { resolveCreate = r; });
        const api = makeApi({
            createTopic: vi.fn(() => createPromise),
        });
        const ctrl = createLearningCanvas({ root, getApi: () => api });
        ctrl.mount();
        ctrl.render({ nodes: [node('n1', 0, 0, [])], links: [] });
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
        (root.querySelector('#lc-edit-toolbar [data-tool="add"]') as HTMLElement).click();
        pointer('pointerdown', root.querySelector('#lc-canvas')!, 400, 300);

        const pending = ctrl.getState().data.nodes.find((n) => n.id !== 'n1')!;
        expect(pending.id.startsWith('n_')).toBe(true);
        const pendingEl = root.querySelector(`#lc-nodes .lc-node[data-id="${pending.id}"]`) as HTMLElement;
        pointer('pointerdown', pendingEl, 100, 100);
        pointer('pointermove', root.querySelector('#lc-canvas')!, 180, 140);
        pointer('pointerup', root.querySelector('#lc-canvas')!, 180, 140);
        await tick();
        // пока сервер не подтвердил создание, updateTopic с временным id не отправляется
        expect(api.updateTopic).not.toHaveBeenCalled();

        const moved = ctrl.getState().data.nodes.find((n) => n.id === pending.id)!;
        resolveCreate({
            ok: true,
            node: { id: 'srv-new', title: 'Новая тема', subtitle: '', icon: 'book', iconColor: '', x: 0, y: 0, order: 0 },
        });
        await tick();

        const saved = ctrl.getState().data.nodes.find((n) => n.id === 'srv-new')!;
        expect(saved).toBeTruthy();
        expect(saved.x).toBe(moved.x);
        expect(saved.y).toBe(moved.y);
        expect(api.updateTopic).toHaveBeenCalledWith('srv-new', { x: moved.x, y: moved.y });
        expect(root.querySelector('#lc-nodes .lc-node[data-id="srv-new"]')).not.toBeNull();

        ctrl.unmount();
    });

    it('связь создаётся направленной; при ошибке IPC остаётся локально и показывается сообщение', async () => {
        const api = makeApi({
            createLink: vi.fn(async () => ({ ok: false, error: 'conflict' })),
        });
        const ctrl = createLearningCanvas({ root, getApi: () => api });
        ctrl.mount();
        ctrl.render({ nodes: [node('a', 0, 0, []), node('b', 200, 0, [])], links: [] });
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
        (root.querySelector('#lc-edit-toolbar [data-tool="link"]') as HTMLElement).click();

        pointer('pointerdown', root.querySelector('#lc-nodes .lc-node[data-id="a"]')!, 10, 10);
        pointer('pointerdown', root.querySelector('#lc-nodes .lc-node[data-id="b"]')!, 200, 10);
        await tick();

        expect(api.createLink).toHaveBeenCalledWith({ from: 'a', to: 'b' });
        const links = ctrl.getState().data.links;
        expect(links).toHaveLength(1);
        expect(links[0].from).toBe('a');
        expect(links[0].to).toBe('b');
        expect(root.querySelector('#lc-edge-list g')).not.toBeNull();
        expect(toastText()).toContain('Ошибка сохранения связи');
        expect(toastText()).toContain('conflict');

        ctrl.unmount();
    });

    it('успешная связь заменяет временный id на серверный', async () => {
        const api = makeApi();
        const ctrl = createLearningCanvas({ root, getApi: () => api });
        ctrl.mount();
        ctrl.render({ nodes: [node('a', 0, 0, []), node('b', 200, 0, [])], links: [] });
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
        (root.querySelector('#lc-edit-toolbar [data-tool="link"]') as HTMLElement).click();

        pointer('pointerdown', root.querySelector('#lc-nodes .lc-node[data-id="a"]')!, 10, 10);
        pointer('pointerdown', root.querySelector('#lc-nodes .lc-node[data-id="b"]')!, 200, 10);
        await tick();

        expect(ctrl.getState().data.links[0].id).toBe('srv-link');
        expect(root.querySelector('#lc-edge-list g[data-id="srv-link"]')).not.toBeNull();

        ctrl.unmount();
    });

    function topicResponse(id: string, chapters: any[]): any {
        return {
            ok: true,
            topic: {
                node: { id, title: 'Сети', subtitle: 'Основы', icon: 'globe', iconColor: 'ai', x: 0, y: 0, order: 0 },
                chapters,
            },
        };
    }

    async function openTopicInLearn(ctrl: any, api: any, id = 'n1'): Promise<void> {
        ctrl.mount();
        ctrl.render({ nodes: [node(id, 0, 0, [])], links: [] });
        pointer('pointerdown', root.querySelector(`#lc-nodes .lc-node[data-id="${id}"]`)!, 100, 100);
        pointer('pointerup', root.querySelector('#lc-canvas')!, 100, 100);
        await tick();
        expect(api.getTopic).toHaveBeenCalledWith(id);
        expect(root.querySelector('#lc-page')!.classList.contains('hidden')).toBe(false);
    }

    it('порядок глав: кнопки выше/ниже сохраняют order точечно через updateChapter и не теряют открытую главу', async () => {
        const chapters = [
            { id: 'c1', title: 'Первая', content: 'A', done: false, order: 0 },
            { id: 'c2', title: 'Вторая', content: 'B', done: true, order: 1 },
            { id: 'c3', title: 'Третья', content: 'C', done: false, order: 2 },
        ];
        const api = makeApi({ getTopic: vi.fn(async (id: string) => topicResponse(id, chapters)) });
        const ctrl = createLearningCanvas({ root, getApi: () => api });
        await openTopicInLearn(ctrl, api);

        // переходим в «Редакцию» на открытой странице темы
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
        expect(root.querySelector('#lc-add-chapter-btn')).not.toBeNull();
        const wraps = (): HTMLElement[] => Array.from(root.querySelectorAll('#lc-chapters-list .lc-chapter')) as HTMLElement[];
        expect(wraps().map((w) => w.dataset.id)).toEqual(['c1', 'c2', 'c3']);

        // открываем редактор второй главы и поднимаем её выше
        (wraps()[1].querySelector('.lc-chapter-head') as HTMLElement).click();
        expect(wraps()[1].classList.contains('open')).toBe(true);
        (wraps()[1].querySelector('[data-action="up"]') as HTMLElement).click();

        expect(wraps().map((w) => w.dataset.id)).toEqual(['c2', 'c1', 'c3']);
        const st = ctrl.getState().data.nodes[0];
        expect(st.chapters!.map((c) => c.id)).toEqual(['c2', 'c1', 'c3']);
        expect(st.chapters!.map((c) => c.order)).toEqual([0, 1, 2]);
        expect(st.doneCount).toBe(1);
        // порядок сохранён только для изменившихся глав
        expect(api.updateChapter).toHaveBeenCalledWith('n1', 'c2', { order: 0 });
        expect(api.updateChapter).toHaveBeenCalledWith('n1', 'c1', { order: 1 });
        expect(api.updateChapter).not.toHaveBeenCalledWith('n1', 'c3', expect.anything());
        // открытая глава остаётся открытой и с актуальным содержимым
        expect(wraps()[0].classList.contains('open')).toBe(true);
        expect((wraps()[0].querySelector('[data-role="title"]') as HTMLInputElement).value).toBe('Вторая');
        expect((wraps()[0].querySelector('[data-role="content"]') as HTMLTextAreaElement).value).toBe('B');

        // кнопка «ниже» у первой в списке (c2) опускает её обратно
        api.updateChapter.mockClear();
        (wraps()[0].querySelector('[data-action="down"]') as HTMLElement).click();
        expect(wraps().map((w) => w.dataset.id)).toEqual(['c1', 'c2', 'c3']);
        expect(api.updateChapter).toHaveBeenCalledWith('n1', 'c1', { order: 0 });
        expect(api.updateChapter).toHaveBeenCalledWith('n1', 'c2', { order: 1 });

        ctrl.unmount();
    });

    it('порядок глав: drag-and-drop первой/последней главы сохраняет новый order', async () => {
        const chapters = [
            { id: 'c1', title: 'Первая', content: 'A', done: false, order: 0 },
            { id: 'c2', title: 'Вторая', content: 'B', done: false, order: 1 },
            { id: 'c3', title: 'Третья', content: 'C', done: false, order: 2 },
        ];
        const api = makeApi({ getTopic: vi.fn(async (id: string) => topicResponse(id, chapters)) });
        const ctrl = createLearningCanvas({ root, getApi: () => api });
        await openTopicInLearn(ctrl, api);
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
        const wraps = (): HTMLElement[] => Array.from(root.querySelectorAll('#lc-chapters-list .lc-chapter')) as HTMLElement[];

        // тащим третью главу (c3) и бросаем в верхнюю половину первой (c1)
        const target = wraps()[0];
        target.getBoundingClientRect = () => ({ top: 0, left: 0, right: 500, bottom: 100, width: 500, height: 100, x: 0, y: 0, toJSON() {} }) as DOMRect;
        const head = wraps()[2].querySelector('.lc-chapter-head') as HTMLElement;
        head.dispatchEvent(new Event('dragstart', { bubbles: true, cancelable: true }));
        expect(wraps()[2].classList.contains('lc-dragging')).toBe(true);

        const over = new MouseEvent('dragover', { bubbles: true, cancelable: true, clientY: 10 });
        target.dispatchEvent(over);
        expect(over.defaultPrevented).toBe(true);
        expect(target.classList.contains('lc-drag-over-top')).toBe(true);

        const drop = new MouseEvent('drop', { bubbles: true, cancelable: true, clientY: 10 });
        target.dispatchEvent(drop);
        expect(drop.defaultPrevented).toBe(true);

        expect(wraps().map((w) => w.dataset.id)).toEqual(['c3', 'c1', 'c2']);
        expect(ctrl.getState().data.nodes[0].chapters!.map((c) => c.order)).toEqual([0, 1, 2]);
        expect(api.updateChapter).toHaveBeenCalledWith('n1', 'c3', { order: 0 });
        expect(api.updateChapter).toHaveBeenCalledWith('n1', 'c1', { order: 1 });
        expect(api.updateChapter).toHaveBeenCalledWith('n1', 'c2', { order: 2 });
        // после drop подсветка и состояние перетаскивания сняты
        expect(wraps().some((w) => w.classList.contains('lc-dragging') || w.classList.contains('lc-drag-over-top'))).toBe(false);

        ctrl.unmount();
    });

    it('добавление изображения в главу вставляет вложение monolith-asset и показывает его в предпросмотре', async () => {
        const assetUrl = 'monolith-asset://att-0123456789abcdef0123456789abcdef';
        const api = makeApi({
            getTopic: vi.fn(async (id: string) => topicResponse(id, [
                { id: 'c1', title: 'Глава', content: 'Начало', done: false, order: 0 },
            ])),
            addImage: vi.fn(async () => ({
                ok: true, canceled: false,
                attachment: { id: 'att1', url: assetUrl, mime: 'image/png', size: 12, originalName: 'a.png', deduplicated: false },
            })),
        });
        const ctrl = createLearningCanvas({ root, getApi: () => api });
        await openTopicInLearn(ctrl, api);
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
        (root.querySelector('#lc-chapters-list .lc-chapter-head') as HTMLElement).click();

        (root.querySelector('[data-action="add-img"]') as HTMLElement).click();
        await tick();
        expect(api.addImage).toHaveBeenCalledTimes(1);
        const area = root.querySelector('[data-role="content"]') as HTMLTextAreaElement;
        expect(area.value).toContain('![изображение](' + assetUrl + ')');
        expect(ctrl.getState().data.nodes[0].chapters![0].content).toContain(assetUrl);

        // предпросмотр: вложение разрешено, выравнивание/тулбар переключаются
        (root.querySelector('[data-action="preview"]') as HTMLElement).click();
        const preview = root.querySelector('[data-role="preview"]') as HTMLElement;
        expect(preview.classList.contains('hidden')).toBe(false);
        expect(area.classList.contains('hidden')).toBe(true);
        expect(root.querySelector('[data-role="toolbar"]')!.classList.contains('hidden')).toBe(true);
        const img = preview.querySelector('.lc-md img') as HTMLImageElement | null;
        expect(img).not.toBeNull();
        expect(img!.getAttribute('src')).toBe(assetUrl);
        expect(img!.getAttribute('loading')).toBe('lazy');
        expect(img!.getAttribute('decoding')).toBe('async');
        expect(root.querySelector('[data-action="preview"]')!.textContent).toBe('Редактор');

        (root.querySelector('[data-action="preview"]') as HTMLElement).click();
        expect(preview.classList.contains('hidden')).toBe(true);
        expect(area.classList.contains('hidden')).toBe(false);

        ctrl.unmount();
        expect(api.updateChapter).toHaveBeenCalledWith('n1', 'c1', { content: expect.stringContaining(assetUrl) });
    });

    it('добавление изображения отклоняет внешний URL вложения', async () => {
        const api = makeApi({
            getTopic: vi.fn(async (id: string) => topicResponse(id, [
                { id: 'c1', title: 'Глава', content: 'Текст', done: false, order: 0 },
            ])),
            addImage: vi.fn(async () => ({
                ok: true, canceled: false,
                attachment: { id: 'att1', url: 'https://evil.example/track.png', mime: 'image/png', size: 12, originalName: 'a.png', deduplicated: false },
            })),
        });
        const ctrl = createLearningCanvas({ root, getApi: () => api });
        await openTopicInLearn(ctrl, api);
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
        (root.querySelector('#lc-chapters-list .lc-chapter-head') as HTMLElement).click();
        (root.querySelector('[data-action="add-img"]') as HTMLElement).click();
        await tick();

        const area = root.querySelector('[data-role="content"]') as HTMLTextAreaElement;
        expect(area.value).toBe('Текст');
        expect(toastText()).toContain('Не удалось добавить изображение');
        ctrl.unmount();
    });

    it('локальное изображение вставляется в позицию курсора и не сохраняет путь/base64', async () => {
        const assetUrl = 'monolith-asset://att-0123456789abcdef0123456789abcdef';
        const api = makeApi({
            getTopic: vi.fn(async (id: string) => topicResponse(id, [
                { id: 'c1', title: 'Глава', content: 'До\nПосле', done: false, order: 0 },
            ])),
            addImage: vi.fn(async () => ({
                ok: true, canceled: false,
                attachment: { id: 'att1', url: assetUrl, mime: 'image/png', size: 12, originalName: 'a.png', deduplicated: false },
            })),
        });
        const ctrl = createLearningCanvas({ root, getApi: () => api });
        await openTopicInLearn(ctrl, api);
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
        (root.querySelector('#lc-chapters-list .lc-chapter-head') as HTMLElement).click();
        const area = root.querySelector('[data-role="content"]') as HTMLTextAreaElement;
        area.focus();
        area.setSelectionRange(3, 3); // начало строки «После»

        (root.querySelector('[data-action="add-img"]') as HTMLElement).click();
        await tick();
        expect(api.addImage).toHaveBeenCalledTimes(1);
        const expected = 'До\n![изображение](' + assetUrl + ')\nПосле';
        expect(area.value).toBe(expected);
        expect(area.selectionStart).toBe(('До\n![изображение](' + assetUrl + ')\n').length);
        expect(ctrl.getState().data.nodes[0].chapters![0].content).toBe(expected);
        expect(area.value).not.toContain('data:image');
        expect(area.value).not.toContain('C:\\');

        ctrl.unmount();
        expect(api.updateChapter).toHaveBeenCalledWith('n1', 'c1', { content: expected });
    });

    it('скрытые главы не создают и не загружают изображения до раскрытия', async () => {
        const asset1 = 'monolith-asset://att-11111111111111111111111111111111';
        const asset2 = 'monolith-asset://att-22222222222222222222222222222222';
        const api = makeApi({
            getTopic: vi.fn(async (id: string) => topicResponse(id, [
                { id: 'c1', title: 'Первая', content: '![a](' + asset1 + ')', done: false, order: 0 },
                { id: 'c2', title: 'Вторая', content: '![b](' + asset2 + ')', done: false, order: 1 },
            ])),
        });
        const ctrl = createLearningCanvas({ root, getApi: () => api });
        await openTopicInLearn(ctrl, api);
        const inners = (): HTMLElement[] => Array.from(root.querySelectorAll('#lc-chapters-list .lc-chapter-inner')) as HTMLElement[];
        expect(root.querySelectorAll('#lc-chapters-list img')).toHaveLength(0);
        expect(inners()[0].innerHTML).toBe('');
        expect(inners()[1].innerHTML).toBe('');

        (root.querySelector('#lc-chapters-list .lc-chapter-head') as HTMLElement).click();
        const imgs = root.querySelectorAll('#lc-chapters-list img');
        expect(imgs).toHaveLength(1);
        expect(imgs[0].getAttribute('src')).toBe(asset1);
        expect(imgs[0].getAttribute('loading')).toBe('lazy');
        expect(imgs[0].getAttribute('decoding')).toBe('async');
        expect(inners()[1].innerHTML).toBe('');

        // В режиме редакции свёрнутые главы тоже не рендерят Markdown/изображения.
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
        expect(root.querySelectorAll('#lc-chapters-list img')).toHaveLength(0);
        expect((root.querySelector('#lc-chapters-list .lc-chapter[data-id="c2"] .lc-chapter-inner') as HTMLElement).innerHTML).toBe('');
        ctrl.unmount();
    });

    it('внешний URL не загружается автоматически, а по кнопке сохраняется вложением и заменяется в Markdown', async () => {
        const extUrl = 'https://cdn.example.com/pic.png';
        const assetUrl = 'monolith-asset://att-0123456789abcdef0123456789abcdef';
        const content = 'До\n\n![схема](' + extUrl + ')\n\nПосле';
        const downloadImage = vi.fn(async () => ({
            ok: true,
            attachment: { id: 'att1', url: assetUrl, mime: 'image/png', size: 12, originalName: 'pic.png', deduplicated: false },
        }));
        const api = makeApi({
            getTopic: vi.fn(async (id: string) => topicResponse(id, [
                { id: 'c1', title: 'Глава', content, done: false, order: 0 },
            ])),
            downloadImage,
        });
        const ctrl = createLearningCanvas({ root, getApi: () => api });
        await openTopicInLearn(ctrl, api);
        expect(downloadImage).not.toHaveBeenCalled();
        expect(root.querySelectorAll('#lc-chapters-list img')).toHaveLength(0);

        (root.querySelector('#lc-chapters-list .lc-chapter-head') as HTMLElement).click();
        const md = root.querySelector('#lc-chapters-list .lc-chapter-inner .lc-md') as HTMLElement;
        expect(downloadImage).not.toHaveBeenCalled();
        expect(md.querySelector('img')).toBeNull();
        // Сетевой адрес не попадает в src/href, только в data-ext-src заглушки.
        expect(md.innerHTML).not.toMatch(/\ssrc="https?:/i);
        expect(md.innerHTML).not.toContain('href="https://');
        expect(md.textContent).toContain('cdn.example.com');
        expect(md.textContent).toContain(extUrl);
        const btn = md.querySelector('[data-action="load-external-image"]') as HTMLElement;
        expect(btn).not.toBeNull();
        expect(btn.textContent).toBe('Загрузить изображение');

        btn.click();
        await tick();
        expect(downloadImage).toHaveBeenCalledTimes(1);
        expect(downloadImage).toHaveBeenCalledWith(extUrl);
        const expected = content.replace(extUrl, assetUrl);
        expect(ctrl.getState().data.nodes[0].chapters![0].content).toBe(expected);
        expect(api.updateChapter).toHaveBeenCalledWith('n1', 'c1', { content: expected });

        const img = root.querySelector('#lc-chapters-list .lc-chapter-inner img') as HTMLImageElement;
        expect(img).not.toBeNull();
        expect(img.getAttribute('src')).toBe(assetUrl);
        expect(img.getAttribute('loading')).toBe('lazy');
        expect(img.getAttribute('decoding')).toBe('async');
        expect(root.querySelector('[data-action="load-external-image"]')).toBeNull();
        const mdNow = root.querySelector('#lc-chapters-list .lc-chapter-inner .lc-md') as HTMLElement;
        expect(mdNow.innerHTML).not.toContain(extUrl);
        expect(toastText()).toContain('Изображение загружено и сохранено как вложение');
        ctrl.unmount();
    });

    it('ошибка загрузки внешнего изображения не меняет Markdown и восстанавливает кнопку', async () => {
        const extUrl = 'https://cdn.example.com/pic.png';
        const content = '![схема](' + extUrl + ')';
        const downloadImage = vi.fn(async () => ({ ok: false, error: 'unsafe_url' }));
        const api = makeApi({
            getTopic: vi.fn(async (id: string) => topicResponse(id, [
                { id: 'c1', title: 'Глава', content, done: false, order: 0 },
            ])),
            downloadImage,
        });
        const ctrl = createLearningCanvas({ root, getApi: () => api });
        await openTopicInLearn(ctrl, api);
        (root.querySelector('#lc-chapters-list .lc-chapter-head') as HTMLElement).click();
        (root.querySelector('[data-action="load-external-image"]') as HTMLElement).click();
        await tick();

        expect(downloadImage).toHaveBeenCalledTimes(1);
        expect(ctrl.getState().data.nodes[0].chapters![0].content).toBe(content);
        expect(api.updateChapter).not.toHaveBeenCalled();
        expect(root.querySelector('#lc-chapters-list img')).toBeNull();
        const btn = root.querySelector('[data-action="load-external-image"]') as HTMLElement;
        expect(btn).not.toBeNull();
        expect(btn.hasAttribute('aria-busy')).toBe(false);
        expect(btn.dataset.loading).toBeUndefined();
        expect(btn.textContent).toBe('Загрузить изображение');
        expect(toastText()).toContain('Не удалось загрузить изображение');
        ctrl.unmount();
    });

    it('ответ downloadImage с внешним URL отклоняется и не попадает в содержимое', async () => {
        const extUrl = 'https://cdn.example.com/pic.png';
        const content = '![схема](' + extUrl + ')';
        const api = makeApi({
            getTopic: vi.fn(async (id: string) => topicResponse(id, [
                { id: 'c1', title: 'Глава', content, done: false, order: 0 },
            ])),
            downloadImage: vi.fn(async () => ({
                ok: true,
                attachment: { id: 'att1', url: 'https://evil.example/other.png', mime: 'image/png', size: 12, originalName: 'x.png', deduplicated: false },
            })),
        });
        const ctrl = createLearningCanvas({ root, getApi: () => api });
        await openTopicInLearn(ctrl, api);
        (root.querySelector('#lc-chapters-list .lc-chapter-head') as HTMLElement).click();
        (root.querySelector('[data-action="load-external-image"]') as HTMLElement).click();
        await tick();

        expect(ctrl.getState().data.nodes[0].chapters![0].content).toBe(content);
        expect(api.updateChapter).not.toHaveBeenCalled();
        const btn = root.querySelector('[data-action="load-external-image"]') as HTMLElement;
        expect(btn.textContent).toBe('Загрузить изображение');
        expect(root.querySelector('#lc-chapters-list img')).toBeNull();
        expect(toastText()).toContain('Не удалось загрузить изображение');
        ctrl.unmount();
    });

    it('в предпросмотре редактора кнопка загрузки обновляет textarea и показывает внутреннее вложение', async () => {
        const extUrl = 'https://cdn.example.com/pic.png';
        const assetUrl = 'monolith-asset://att-0123456789abcdef0123456789abcdef';
        const content = '![схема](' + extUrl + ')';
        const downloadImage = vi.fn(async () => ({
            ok: true,
            attachment: { id: 'att1', url: assetUrl, mime: 'image/png', size: 12, originalName: 'pic.png', deduplicated: false },
        }));
        const api = makeApi({
            getTopic: vi.fn(async (id: string) => topicResponse(id, [
                { id: 'c1', title: 'Глава', content, done: false, order: 0 },
            ])),
            downloadImage,
        });
        const ctrl = createLearningCanvas({ root, getApi: () => api });
        await openTopicInLearn(ctrl, api);
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
        (root.querySelector('#lc-chapters-list .lc-chapter-head') as HTMLElement).click();
        (root.querySelector('[data-action="preview"]') as HTMLElement).click();
        const preview = root.querySelector('[data-role="preview"]') as HTMLElement;
        (preview.querySelector('[data-action="load-external-image"]') as HTMLElement).click();
        await tick();

        const expected = content.replace(extUrl, assetUrl);
        const area = root.querySelector('[data-role="content"]') as HTMLTextAreaElement;
        expect(area.value).toBe(expected);
        expect(preview.querySelector('[data-action="load-external-image"]')).toBeNull();
        const img = preview.querySelector('img') as HTMLImageElement;
        expect(img).not.toBeNull();
        expect(img.getAttribute('src')).toBe(assetUrl);
        expect(api.updateChapter).toHaveBeenCalledWith('n1', 'c1', { content: expected });
        ctrl.unmount();
    });

    it('Markdown: тулбар редактора оборачивает выделение и вставляет выравнивание', async () => {
        const api = makeApi({
            getTopic: vi.fn(async (id: string) => topicResponse(id, [
                { id: 'c1', title: 'Глава', content: 'слово', done: false, order: 0 },
            ])),
        });
        const ctrl = createLearningCanvas({ root, getApi: () => api });
        await openTopicInLearn(ctrl, api);
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
        (root.querySelector('#lc-chapters-list .lc-chapter-head') as HTMLElement).click();
        const area = root.querySelector('[data-role="content"]') as HTMLTextAreaElement;
        area.focus();
        area.setSelectionRange(0, 5);

        (root.querySelector('[data-fmt="bold"]') as HTMLElement).click();
        expect(area.value).toBe('**слово**');
        // повторное нажатие с выделением внутри слова добавляет вложенные маркеры (как в простом редакторе)
        area.setSelectionRange(0, area.value.length);
        (root.querySelector('[data-fmt="italic"]') as HTMLElement).click();
        expect(area.value).toBe('***слово***');

        area.value = 'заголовок';
        area.dispatchEvent(new Event('input', { bubbles: true }));
        area.setSelectionRange(0, 0);
        (root.querySelector('[data-fmt="h1"]') as HTMLElement).click();
        expect(area.value).toBe('# заголовок');
        (root.querySelector('[data-fmt="h1"]') as HTMLElement).click();
        expect(area.value).toBe('заголовок');

        area.value = 'центр';
        area.dispatchEvent(new Event('input', { bubbles: true }));
        area.setSelectionRange(0, 5);
        (root.querySelector('[data-fmt="center"]') as HTMLElement).click();
        expect(area.value).toBe(':::center\nцентр\n:::');
        ctrl.unmount();
    });

    it('ссылки в Markdown открываются только через подтверждаемый openExternal; опасные схемы блокируются', async () => {
        const openExternal = vi.fn(async () => ({ ok: true }));
        (window as any).electronAPI = { openExternal };
        try {
            const api = makeApi({
                getTopic: vi.fn(async (id: string) => topicResponse(id, [
                    { id: 'c1', title: 'Ссылки', content: '[сайт](https://example.com/page)\n\n[файл](file:///C:/Windows/win.ini)\n\n[js](javascript:alert(1))', done: false, order: 0 },
                ])),
            });
            const ctrl = createLearningCanvas({ root, getApi: () => api });
            await openTopicInLearn(ctrl, api);

            // раскрываем главу в режиме учёбы
            (root.querySelector('#lc-chapters-list .lc-chapter-head') as HTMLElement).click();
            const md = root.querySelector('#lc-chapters-list .lc-chapter-inner .lc-md') as HTMLElement;
            expect(md).not.toBeNull();
            const anchors = md.querySelectorAll('a');
            expect(anchors).toHaveLength(1);
            expect(anchors[0].getAttribute('href')).toBe('https://example.com/page');
            expect(md.textContent).toContain('файл');
            expect(md.textContent).toContain('js');
            expect(md.innerHTML).not.toContain('javascript:');
            expect(md.innerHTML).not.toContain('file:///');

            const click = new MouseEvent('click', { bubbles: true, cancelable: true });
            anchors[0].dispatchEvent(click);
            expect(click.defaultPrevented).toBe(true);
            expect(openExternal).toHaveBeenCalledTimes(1);
            expect(openExternal).toHaveBeenCalledWith('https://example.com/page');

            // даже если в DOM попадёт ссылка с опасной схемой, перехват её заблокирует
            const bad = document.createElement('a');
            bad.href = 'file:///C:/Windows/win.ini';
            bad.textContent = 'файл';
            md.appendChild(bad);
            const badClick = new MouseEvent('click', { bubbles: true, cancelable: true });
            bad.dispatchEvent(badClick);
            expect(badClick.defaultPrevented).toBe(true);
            expect(openExternal).toHaveBeenCalledTimes(1);
            expect(toastText()).toContain('Ссылка заблокирована');

            ctrl.unmount();
        } finally {
            delete (window as any).electronAPI;
        }
    });

    it('Esc возвращает с открытой страницы темы на холст и сохраняет режим; в поле ввода Esc не перехватывается', async () => {
        const api = makeApi({
            getTopic: vi.fn(async (id: string) => topicResponse(id, [
                { id: 'c1', title: 'Глава', content: 'Текст', done: false, order: 0 },
            ])),
        });
        const ctrl = createLearningCanvas({ root, getApi: () => api });
        await openTopicInLearn(ctrl, api);
        const page = root.querySelector('#lc-page') as HTMLElement;

        // Esc внутри textarea не закрывает страницу (горячие клавиши не перехватывают ввод)
        (root.querySelector('#lc-chapters-list .lc-chapter-head') as HTMLElement).click();
        const textarea = document.createElement('textarea');
        (root.querySelector('#lc-chapters-list .lc-chapter-inner') as HTMLElement).appendChild(textarea);
        textarea.focus();
        textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(page.classList.contains('hidden')).toBe(false);

        // в режиме учёбы Esc закрывает страницу и остаётся режим учёбы
        textarea.blur();
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(page.classList.contains('hidden')).toBe(true);
        expect(page.getAttribute('aria-hidden')).toBe('true');
        expect(ctrl.getState().mode).toBe('learn');

        // в режиме редакции Esc возвращает на холст, не меняя режим
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
        pointer('pointerdown', root.querySelector('#lc-nodes .lc-node[data-id="n1"]')!, 100, 100);
        pointer('pointerup', root.querySelector('#lc-canvas')!, 100, 100);
        await tick();
        // в edit-режиме одиночный клик не открывает страницу темы — открываем через меню «Открыть тему»
        expect(page.classList.contains('hidden')).toBe(true);
        const nodeEl = root.querySelector('#lc-nodes .lc-node[data-id="n1"]') as HTMLElement;
        nodeEl.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 100, clientY: 100 }));
        const openItem = Array.from(root.querySelectorAll('#lc-ctx-menu .lc-menu-item')).find((el) => (el.textContent || '').includes('Открыть тему')) as HTMLElement | undefined;
        expect(openItem).toBeTruthy();
        openItem!.click();
        await tick();
        expect(page.classList.contains('hidden')).toBe(false);
        expect(ctrl.getState().mode).toBe('edit');

        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(page.classList.contains('hidden')).toBe(true);
        expect(ctrl.getState().mode).toBe('edit');
        expect(root.querySelector('#lc-edit-toolbar')!.classList.contains('hidden')).toBe(false);

        ctrl.unmount();
    });

    it('меню «Данные» вызывает экспорт/импорт, возврат набора и открытие папки, перезагружает граф после импорта', async () => {
        const onReload = vi.fn();
        const api = makeApi({
            exportJson: vi.fn(async () => ({
                ok: true, canceled: false, fileName: 'out.json', counts: { nodes: 1, chapters: 2, links: 0 },
            })),
            importJson: vi.fn(async () => ({
                ok: true, canceled: false, counts: { nodes: 2, chapters: 3, links: 1, attachments: 1 },
                backup: { name: 'backup-1' },
            })),
            exportBundle: vi.fn(async () => ({ ok: true, canceled: false, fileName: 'bundle.zip' })),
            importBundle: vi.fn(async () => ({ ok: true, canceled: true })),
            restoreSeed: vi.fn(async () => ({
                ok: true, canceled: false, counts: { nodes: 1, chapters: 0, links: 0 },
                backup: { name: 'backup-seed' },
            })),
            openDataFolder: vi.fn(async () => ({ ok: true })),
        });
        const ctrl = createLearningCanvas({ root, getApi: () => api, onReload });
        ctrl.mount();
        ctrl.render({ nodes: [node('n1', 0, 0)], links: [] });

        const openMenu = () => {
            (root.querySelector('#lc-main-menu-btn') as HTMLElement).click();
            return root.querySelector('#lc-main-menu') as HTMLElement;
        };
        const clickItem = (text: string) => {
            const menu = openMenu();
            const item = Array.from(menu.querySelectorAll('.lc-menu-item')).find((el) =>
                (el.textContent || '').includes(text)
            ) as HTMLElement | undefined;
            expect(item).toBeTruthy();
            item!.click();
        };

        const menu = openMenu();
        expect(menu.classList.contains('hidden')).toBe(false);
        expect(root.querySelector('#lc-main-menu-btn')!.getAttribute('aria-expanded')).toBe('true');
        expect(
            Array.from(menu.querySelectorAll('.lc-menu-item')).map((el) => (el.textContent || '').trim())
        ).toEqual([
            'Экспорт LearnNow JSON',
            'Импорт LearnNow JSON',
            'Экспорт portable-архива',
            'Импорт portable-архива',
            'Вернуть стартовый набор',
            'Открыть папку данных',
        ]);

        clickItem('Экспорт LearnNow JSON');
        await tick();
        expect(api.exportJson).toHaveBeenCalledTimes(1);
        expect(toastText()).toContain('LearnNow JSON сохранён: out.json');
        expect(onReload).not.toHaveBeenCalled();

        clickItem('Экспорт portable-архива');
        await tick();
        expect(api.exportBundle).toHaveBeenCalledTimes(1);
        expect(toastText()).toContain('Portable-архив сохранён: bundle.zip');

        clickItem('Открыть папку данных');
        await tick();
        expect(api.openDataFolder).toHaveBeenCalledTimes(1);
        expect(toastText()).toContain('Папка данных открыта');

        clickItem('Импорт LearnNow JSON');
        await tick();
        expect(api.importJson).toHaveBeenCalledTimes(1);
        expect(onReload).toHaveBeenCalledTimes(1);
        expect(toastText()).toContain('Точка восстановления: backup-1');

        clickItem('Вернуть стартовый набор');
        await tick();
        expect(api.restoreSeed).toHaveBeenCalledTimes(1);
        expect(onReload).toHaveBeenCalledTimes(2);
        expect(toastText()).toContain('Стартовый набор восстановлен');

        // Отмена импорта: сообщение, но без перезагрузки.
        clickItem('Импорт portable-архива');
        await tick();
        expect(api.importBundle).toHaveBeenCalledTimes(1);
        expect(toastText()).toContain('Действие отменено');
        expect(onReload).toHaveBeenCalledTimes(2);

        // Без канала API пункт меню не падает и сообщает о недоступности.
        const ctrl2 = createLearningCanvas({ root, getApi: () => null });
        ctrl.unmount();
        ctrl2.mount();
        ctrl2.render({ nodes: [node('n1', 0, 0)], links: [] });
        clickItem('Импорт LearnNow JSON');
        await tick();
        expect(toastText()).toContain('Канал обучения недоступен');
        ctrl2.unmount();
    });

    const settle = async (): Promise<void> => {
        for (let i = 0; i < 4; i++) await tick();
    };

    function topicApi(overrides: Record<string, any> = {}): any {
        return makeApi({
            getTopic: vi.fn(async (id: string) => ({
                ok: true,
                topic: {
                    node: {
                        id,
                        title: 'Сети',
                        subtitle: 'Основы',
                        icon: 'globe',
                        iconColor: 'ai',
                        x: 0,
                        y: 0,
                        order: 0,
                    },
                    chapters: [
                        { id: 'c1', title: 'OSI', content: 'Модель', done: false, order: 0 },
                        { id: 'c2', title: 'TCP/IP', content: 'Стек', done: false, order: 1 },
                    ],
                },
            })),
            ...overrides,
        });
    }

    async function openFirstTopic(api: any, ctrl: any): Promise<void> {
        pointer('pointerdown', root.querySelector('#lc-nodes .lc-node[data-id="n1"]')!, 100, 100);
        pointer('pointerup', root.querySelector('#lc-canvas')!, 100, 100);
        await settle();
        expect(root.querySelector('#lc-page')!.classList.contains('hidden')).toBe(false);
        expect(api.getTopic).toHaveBeenCalledWith('n1');
    }

    it('показывает связи темы и глав, открывает доступные цели и создаёт/удаляет связь', async () => {
        const openEntity = vi.fn(() => true);
        (window as any).__openLearningEntity = openEntity;
        const links = [
            {
                id: 'el-note',
                nodeId: 'n1',
                chapterId: null,
                targetType: 'note',
                targetId: '1',
                linkType: 'конспект',
                target: { state: 'available', available: true, deleted: false, title: 'Конспект по сетям' },
            },
            {
                id: 'el-task',
                nodeId: 'n1',
                chapterId: 'c1',
                targetType: 'task',
                targetId: '1',
                linkType: 'практика',
                target: {
                    state: 'available',
                    available: true,
                    deleted: false,
                    title: 'Практика',
                    date: '2026-12-24',
                    start: '10:00',
                },
            },
            {
                id: 'el-deleted',
                nodeId: 'n1',
                chapterId: null,
                targetType: 'note',
                targetId: '2',
                linkType: 'старое',
                target: { state: 'deleted', available: false, deleted: true, title: 'Удалённая заметка' },
            },
            {
                id: 'el-missing',
                nodeId: 'n1',
                chapterId: null,
                targetType: 'task',
                targetId: 'gone',
                linkType: 'потерянное',
                target: { state: 'missing', available: false, deleted: false, title: '' },
            },
        ];
        const api = topicApi({
            getEntityLinks: vi.fn(async () => ({ ok: true, links: links.map((link) => ({ ...link })) })),
            getLinkTargets: vi.fn(async () => ({
                ok: true,
                targets: {
                    notes: [{ id: '1', title: 'Конспект по сетям' }],
                    tasks: [{ id: '1', title: 'Практика', date: '2026-12-24', start: '10:00' }],
                },
            })),
            createEntityLink: vi.fn(async (input: any) => ({
                ok: true,
                link: {
                    id: 'el-new',
                    ...input,
                    target: {
                        state: 'available',
                        available: true,
                        deleted: false,
                        title: input.targetType === 'task' ? 'Практика' : 'Конспект по сетям',
                    },
                },
            })),
            deleteEntityLink: vi.fn(async () => ({ ok: true })),
        });
        const ctrl = createLearningCanvas({ root, getApi: () => api });
        try {
            ctrl.mount();
            ctrl.render({ nodes: [node('n1', 0, 0)], links: [] });
            await openFirstTopic(api, ctrl);

            expect(api.getEntityLinks).toHaveBeenCalledWith('n1');
            const box = root.querySelector('#lc-entity-links') as HTMLElement;
            expect(box.textContent).toContain('Связи с Monolith');
            expect(root.querySelectorAll('#lc-links-list .lc-link-item')).toHaveLength(4);
            expect(box.textContent).toContain('конспект');
            expect(box.textContent).toContain('Глава 1: OSI');
            expect(box.textContent).toContain('Удалено: Удалённая заметка');
            expect(box.textContent).toContain('Не найдено: gone');
            expect(root.querySelectorAll('#lc-links-list .lc-link-unavailable')).toHaveLength(2);
            expect(root.querySelectorAll('[data-link-open]')).toHaveLength(2);

            (root.querySelector('[data-link-open="el-note"]') as HTMLElement).click();
            expect(openEntity).toHaveBeenLastCalledWith('note', '1');
            (root.querySelector('[data-link-open="el-task"]') as HTMLElement).click();
            expect(openEntity).toHaveBeenLastCalledWith('task', '1');
            expect(openEntity).toHaveBeenCalledTimes(2);

            // Смена режима перерисовывает страницу темы, но не теряет блок связей.
            document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
            expect(ctrl.getState().mode).toBe('edit');
            expect(root.querySelectorAll('#lc-links-list .lc-link-item')).toHaveLength(4);
            expect(root.querySelector('#lc-links-add-btn')).not.toBeNull();

            (root.querySelector('#lc-links-add-btn') as HTMLElement).click();
            await settle();
            expect(api.getLinkTargets).toHaveBeenCalledTimes(1);
            const owner = root.querySelector('#lc-link-owner') as HTMLSelectElement;
            const target = root.querySelector('#lc-link-target') as HTMLSelectElement;
            const type = root.querySelector('#lc-link-type') as HTMLInputElement;
            expect(owner).not.toBeNull();
            expect(Array.from(owner.options).map((option) => option.value)).toEqual(['', 'c1', 'c2']);
            expect(Array.from(target.options).map((option) => option.value)).toEqual(['note:1', 'task:1']);
            owner.value = 'c1';
            target.value = 'task:1';
            type.value = '  практика  ';
            (root.querySelector('#lc-link-save') as HTMLElement).click();
            await settle();

            expect(api.createEntityLink).toHaveBeenCalledWith({
                nodeId: 'n1',
                chapterId: 'c1',
                targetType: 'task',
                targetId: '1',
                linkType: 'практика',
            });
            expect(root.querySelector('#lc-link-form')).toBeNull();
            expect(root.querySelectorAll('#lc-links-list .lc-link-item')).toHaveLength(5);
            expect(root.querySelector('[data-link-id="el-new"]')!.textContent).toContain('Глава 1: OSI');
            expect(toastText()).toContain('Связь создана');

            (root.querySelector('[data-link-delete="el-new"]') as HTMLElement).click();
            await settle();
            expect(api.deleteEntityLink).toHaveBeenCalledWith('el-new');
            expect(root.querySelectorAll('#lc-links-list .lc-link-item')).toHaveLength(4);
            expect(root.querySelector('[data-link-id="el-new"]')).toBeNull();
            expect(toastText()).toContain('Связь удалена');
        } finally {
            ctrl.unmount();
            delete (window as any).__openLearningEntity;
        }
    });

    it('экранирует названия сущностей и тип связи при выводе списка', async () => {
        const api = topicApi({
            getEntityLinks: vi.fn(async () => ({
                ok: true,
                links: [
                    {
                        id: 'el-xss',
                        nodeId: 'n1',
                        chapterId: null,
                        targetType: 'note',
                        targetId: '1',
                        linkType: '<img src=x onerror="window.__xss=1">',
                        target: {
                            state: 'available',
                            available: true,
                            deleted: false,
                            title: '<b>Заметка</b>',
                        },
                    },
                ],
            })),
        });
        const ctrl = createLearningCanvas({ root, getApi: () => api });
        try {
            ctrl.mount();
            ctrl.render({ nodes: [node('n1', 0, 0)], links: [] });
            await openFirstTopic(api, ctrl);

            const item = root.querySelector('.lc-link-item') as HTMLElement;
            expect(item.querySelector('img')).toBeNull();
            expect(item.querySelector('b')).toBeNull();
            expect(item.textContent).toContain('<img src=x onerror="window.__xss=1">');
            expect(item.textContent).toContain('<b>Заметка</b>');
            expect((window as any).__xss).toBeUndefined();
        } finally {
            ctrl.unmount();
        }
    });

    it('не падает без новых методов API и показывает ошибку загрузки связей', async () => {
        const legacyApi = topicApi();
        const ctrl = createLearningCanvas({ root, getApi: () => legacyApi });
        ctrl.mount();
        ctrl.render({ nodes: [node('n1', 0, 0)], links: [] });
        await openFirstTopic(legacyApi, ctrl);
        const box = root.querySelector('#lc-entity-links') as HTMLElement;
        expect(box.textContent).toContain('Связи недоступны в этой версии приложения.');
        expect(root.querySelector('#lc-links-add-btn')).toBeNull();
        ctrl.unmount();

        const failingApi = topicApi({
            getEntityLinks: vi.fn(async () => ({ ok: false, error: 'internal_error' })),
        });
        const ctrl2 = createLearningCanvas({ root, getApi: () => failingApi });
        try {
            ctrl2.mount();
            ctrl2.render({ nodes: [node('n1', 0, 0)], links: [] });
            await openFirstTopic(failingApi, ctrl2);
            const box2 = root.querySelector('#lc-entity-links') as HTMLElement;
            expect(box2.textContent).toContain('Не удалось загрузить связи.');
            expect(toastText()).toContain('Не удалось загрузить связи: internal_error');
        } finally {
            ctrl2.unmount();
        }
    });
});
