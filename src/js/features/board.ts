import { store } from '../state';
import { confirmDialog, promptDialog, showToast } from '../ui';
import { buildIconPicker, sizedSpan } from '../utils';
import type { Board, BoardItem, BoardItemType } from '../types';
import { escapeAttr, escapeHtml } from '../escape';
import { sanitizeNoteHtml } from '../sanitize';
import { safeColor } from '../safe-color';
import { createBoardSaveScheduler } from './board-save';
import { createBoardHistory } from './board-history';
export interface BoardDeps {
    isElectron: boolean;
    track: (event: string, payload?: string) => void;
    onBoardSaved?: () => void;
}

export interface BoardApi {
    onTabBoard: () => void;
    openBoard: (boardId: string) => void;
    kanbanCards: () => { id: string; title: string; meta: any }[];
}

export function initBoard(deps: BoardDeps): BoardApi {
    const { track } = deps;
    const boardsListView = document.getElementById('boardsListView')!;
    const boardsList = document.getElementById('boardsList')!;
    const createBoardBtn = document.getElementById('createBoardBtn')!;
    const boardModal = document.getElementById('boardModal')!;
    const closeBoardModal = document.querySelector('.close-board-modal') as HTMLElement;
    const boardForm = document.getElementById('boardForm') as HTMLFormElement;
    const boardModalName = document.getElementById('boardModalName') as HTMLInputElement;
    const boardIconPicker = document.getElementById('boardIconPicker')!;
    const boardCanvasView = document.getElementById('boardCanvasView')!;

    let boards: Board[] = [];
    let selectedIcon = '📋';
    let selectedKind: 'canvas' | 'kanban' = 'kanban'; // MONOLITH 2.0: только канбан
    const kindCanvasBtn = document.getElementById('boardKindCanvas');
    const kindKanbanBtn = document.getElementById('boardKindKanban');
    function setKind(k: 'canvas' | 'kanban') {
        selectedKind = k;
        kindCanvasBtn?.classList.toggle('active', k === 'canvas');
        kindKanbanBtn?.classList.toggle('active', k === 'kanban');
    }
    kindCanvasBtn?.addEventListener('click', () => setKind('canvas'));
    kindKanbanBtn?.addEventListener('click', () => setKind('kanban'));
    let currentBoard: Board | null = null;
    let items: BoardItem[] = [];
    let hadStickers = false;

    async function loadBoards() {
        boards = (await window.electronAPI.getBoards()) || [];
        store.set({ boards });
        renderBoardsList();
    }

    function onTabBoard() {
        void (async () => {
            if (currentBoard) {
                const ok = await boardSave.flush();
                if (!ok) return;
            }
            currentBoard = null;
            items = [];
            boardHistory.clear();
            boardCanvasView.classList.add('hidden');
            document.getElementById('boardKanbanView')!.classList.add('hidden');
            boardsListView.classList.remove('hidden');
            loadBoards();
        })();
    }

    function renderBoardsList() {
        boardsList.innerHTML = '';
        // MONOLITH 2.0: холсты скрыты (данные сохранены в БД), показываем только канбан-проекты
        const visible = boards.filter(b => (b as any).kind === 'kanban');
        if (!visible.length) {
            boardsList.innerHTML = '<p style="color:var(--text-muted); font-size:14px; margin-top:20px; grid-column:1/-1;">Пока нет ни одного проекта. Создайте первый!</p>';
            return;
        }
        visible.forEach(b => {
            const el = document.createElement('div');
            el.className = 'board-card';
            const rawColor = safeColor(b.color, '#3b82f6');
            const cardColor = /^#[0-9a-fA-F]{6}$/.test(rawColor) ? rawColor : '#3b82f6';
            el.style.borderLeftColor = cardColor;
            el.innerHTML = `
                <div class="board-card-icon" style="background:${cardColor}22;">${escapeHtml(b.icon)}</div>
                <div class="board-card-info">
                    <div class="board-card-name">${escapeHtml(b.name)}</div>                    <div class="board-card-sub">${(b as any).kind === 'kanban' ? '📋 Канбан' : '🎨 Холст'}</div>
                </div>
                <button class="board-edit-btn" title="Переименовать">✏️</button>
                <button class="board-del-btn" title="Удалить">🗑</button>
            `;
            el.onclick = (e) => {
                if ((e.target as HTMLElement).closest('.board-edit-btn') || (e.target as HTMLElement).closest('.board-del-btn')) return;
                openBoard(b.id);
            };
            (el.querySelector('.board-edit-btn') as HTMLElement).onclick = async (e) => {
                e.stopPropagation();
                const res = await promptDialog('Переименовать доску', [{ id: 'name', label: 'Название', value: b.name }]);
                if (!res || !res.name) return;
                await window.electronAPI.renameBoard({ id: b.id, name: res.name.trim(), icon: b.icon, color: b.color });
                loadBoards();
            };
            (el.querySelector('.board-del-btn') as HTMLElement).onclick = async (e) => {
                e.stopPropagation();
                if (!(await confirmDialog(`Удалить доску "${b.name}" и всё её содержимое?`))) return;
                await window.electronAPI.deleteBoard(b.id);
                loadBoards();
            };
            boardsList.appendChild(el);
        });
    }

    createBoardBtn.onclick = () => {
        boardModalName.value = '';
        setKind('kanban');
        selectedIcon = '📋';
        buildIconPicker(boardIconPicker, '📋', (icon) => { selectedIcon = icon; });
        boardModal.classList.remove('hidden');
    };
    closeBoardModal.onclick = () => boardModal.classList.add('hidden');
    boardForm.onsubmit = async (e) => {
        e.preventDefault();
        const name = boardModalName.value.trim();
        if (!name) return;
        const colorEl = document.querySelector('#boardColorPicker input[name="boardColor"]:checked') as HTMLInputElement | null;
        const color = colorEl ? colorEl.value : '#3b82f6';
        await window.electronAPI.createBoard({ name, icon: selectedIcon, color, kind: selectedKind });
        track('board_created');
        boardModal.classList.add('hidden');
        loadBoards();
    };

    // ==========================================
    // ХОЛСТ: вьюпорт, панорама, зум, рендер (B3)
    // ==========================================
    const canvasWrap = document.getElementById('boardCanvasWrap')!;
    const canvas = document.getElementById('boardCanvas')!;
    const zoomLabel = document.getElementById('boardZoomLabel')!;
    const boardBackBtn = document.getElementById('boardBackBtn')!;
    const boardSnapChk = document.getElementById('boardSnapChk') as HTMLInputElement | null;
    if (boardSnapChk) {
        boardSnapChk.checked = localStorage.getItem('monolith_snap') !== '0';
        boardSnapChk.addEventListener('change', () => localStorage.setItem('monolith_snap', boardSnapChk.checked ? '1' : '0'));
    }

    const view = { x: 0, y: 0, zoom: 1 };
    const boardHistory = createBoardHistory(50);
    const boardSave = createBoardSaveScheduler({
        delayMs: 800,
        save: async () => {
            if (!currentBoard) return;
            const res = await window.electronAPI.saveBoard({
                boardId: currentBoard.id,
                items,
                view: { x: view.x, y: view.y, zoom: view.zoom }
            });
            if (res && (res.success === false || res.ok === false)) {
                throw new Error((res && res.error) || 'save_board_failed');
            }
        },
        onSaved: () => { if (deps.onBoardSaved) deps.onBoardSaved(); },
        onError: (err: unknown) => {
            console.error('[saveBoard]', err);
            try { showToast('Не удалось сохранить доску', true); } catch (_) {}
        }
    });

    function applyView() {
        canvas.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`;
        zoomLabel.textContent = Math.round(view.zoom * 100) + '%';
        canvasWrap.style.backgroundSize = `${24 * view.zoom}px ${24 * view.zoom}px`;
        canvasWrap.style.backgroundPosition = `${view.x}px ${view.y}px`;
    }
    function pairsStr(pts?: number[]): string {
        if (!pts) return '';
        const out: string[] = [];
        for (let i = 0; i + 1 < pts.length; i += 2) out.push(`${pts[i]},${pts[i + 1]}`);
        return out.join(' ');
    }

    // Экранирует строку и превращает переносы строк в <br>.
    // Использовать ТОЛЬКО для текстового содержимого узлов,
    // НЕ для значений атрибутов и SVG-<text> (там <br> сломает разметку).
    function escapeHtmlWithBreaks(s: string | null | undefined): string {
        return escapeHtml(s ?? '').replace(/\n/g, '<br>');
    }

    // Старые заметки храним как текст, новые (с форматированием) — как HTML.
    // HTML-ветка ОБЯЗАТЕЛЬНО проходит санитайзер: раньше возвращалась как есть,
    // что давало XSS через on*-атрибуты / javascript: внутри разрешённых тегов
    // (напр. <div onmouseover=…> или <a href=javascript:…>).
    function textToHtml(t: string): string {
        const s = t || '';
        if (/<(b|i|u|s|font|span|div|br|p|a|table|ul|ol|li|img|code|pre|blockquote|h[1-6])\b/i.test(s)) return sanitizeNoteHtml(s);
        if (/&(lt|gt|amp|nbsp|quot);/i.test(s)) return sanitizeNoteHtml(s.replace(/\n/g, '<br>'));
        return escapeHtmlWithBreaks(s);
    }

    function renderItems() {
        canvas.innerHTML = '';
        // Порядок слоёв: коннекторы снизу, затем фреймы, затем объекты
        const layerOrder = (t: BoardItemType) => t === 'connector' ? 0 : t === 'frame' ? 1 : 2;
        const sorted = [...items].sort((a, b) => layerOrder(a.type) - layerOrder(b.type));
        sorted.forEach(it => {
            const el = document.createElement('div');
            el.className = 'board-item board-item-' + it.type;
            el.dataset.id = it.id;
            el.style.left = it.x + 'px';
            el.style.top = it.y + 'px';
            el.style.width = it.w + 'px';
            el.style.height = it.h + 'px';
            const rot0 = (it as any).rot || 0;
            if (rot0 && it.type !== 'connector') el.style.transform = `rotate(${rot0}deg)`;
            if (selection.has(it.id)) el.classList.add('selected');
            if (it.type === 'sticky') {
                el.style.background = safeColor(it.color, '#fbbf24');
                el.style.display = 'flex';
                el.style.flexDirection = 'column';
                const vv = (it as any).valign;
                el.style.justifyContent = vv === 'mid' ? 'center' : vv === 'bot' ? 'flex-end' : 'flex-start';
                el.innerHTML = `<div class="board-item-text">${textToHtml(it.text)}</div>`;
            } else if (it.type === 'text') {
                el.style.color = safeColor(it.color, '#1f1f1f');
                el.style.fontSize = (it.fontSize || 16) + 'px';
                el.innerHTML = `<div class="board-item-text">${textToHtml(it.text)}</div>`;
            } else if (it.type === 'rect' || it.type === 'ellipse') {
                const sc = shapeColors(it);
                el.style.borderColor = sc.stroke;
                el.style.borderWidth = ((it as any).sw || 3) + 'px';
                el.style.background = sc.fill;
                el.innerHTML = `<div class="board-item-text shape-text">${textToHtml(it.text)}</div>`;
            } else if (it.type === 'diamond' || it.type === 'triangle') {
                const sc = shapeColors(it);
                el.style.border = 'none';
                el.style.background = 'transparent';
                const sw = (it as any).sw || 3;
                const pts = it.type === 'diamond'
                    ? `${it.w / 2},${sw / 2} ${it.w - sw / 2},${it.h / 2} ${it.w / 2},${it.h - sw / 2} ${sw / 2},${it.h / 2}`
                    : `${it.w / 2},${sw / 2} ${it.w - sw / 2},${it.h - sw / 2} ${sw / 2},${it.h - sw / 2}`;
                const selOverlay = selection.has(it.id)
                    ? `<polygon points="${pts}" fill="none" stroke="#3b82f6" stroke-width="2" stroke-dasharray="6 4" stroke-linejoin="round"/>`
                    : '';
                el.innerHTML = `<svg width="${it.w}" height="${it.h}" style="overflow:visible;position:absolute;left:0;top:0;"><polygon points="${pts}" fill="${escapeAttr(sc.fill)}" stroke="${escapeAttr(sc.stroke)}" stroke-width="${sw}" stroke-linejoin="round"/>${selOverlay}</svg>${it.text ? `<div class="board-item-text shape-text">${textToHtml(it.text)}</div>` : ''}`;
            } else if (it.type === 'frame') {
                const c = safeColor(it.color);
                el.style.border = `2px solid ${c}`;
                el.style.background = c + '14';
                el.innerHTML = `<div class="board-item-text board-frame-title" style="color:${c}">${escapeHtml(it.text || 'Фрейм')}</div>`;
            } else if (it.type === 'table') {
                el.style.background = 'var(--bg-main, #ffffff)';
                el.style.border = '1px solid var(--border-color)';
                el.style.borderRadius = '6px';
                const tblBtns = selection.has(it.id)
                    ? '<button class="bt-tbl-addrow" contenteditable="false" title="Добавить строку">+ строка</button><button class="bt-tbl-addcol" contenteditable="false" title="Добавить столбец">+ столбец</button>'
                    : '';
                el.innerHTML = `<div class="board-item-text board-table-wrap">${sanitizeNoteHtml(it.text || '')}</div>${tblBtns}`;
            } else if (it.type === 'notecard') {
                el.style.background = 'var(--bg-hover)';
                el.style.border = '1px solid var(--accent-color)';
                el.style.borderRadius = '8px';
                el.innerHTML = `<div class="board-item-text notecard-text">📝 ${escapeHtml(it.text || 'Заметка')}</div>`;
            } else if (it.type === 'image') {
                el.innerHTML = `<img src="${escapeAttr(it.src || '')}" draggable="false">`;
            } else if (it.type === 'draw') {
                el.innerHTML = `<svg width="${it.w}" height="${it.h}" viewBox="0 0 ${it.w} ${it.h}" style="overflow:visible;position:absolute;left:0;top:0;"><polyline points="${pairsStr(it.points)}" fill="none" stroke="${safeColor(it.color, '#1f1f1f')}" stroke-width="${(it as any).sw || 3}" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
            } else if (it.type === 'arrow' || it.type === 'line') {
                const pts = it.points && it.points.length >= 4 ? it.points : [0, 0, it.w, it.h];
                const swd = (it as any).sw || 3;
                const lineColor = safeColor(it.color, '#1f1f1f');
                let inner = `<polyline points="${pairsStr(pts)}" fill="none" stroke="${lineColor}" stroke-width="${swd}" stroke-linecap="round" stroke-linejoin="round"/>`;
                if (it.type === 'arrow') {
                    const n = pts.length;
                    const x2 = pts[n - 2], y2 = pts[n - 1];
                    const px = pts[n - 4], py = pts[n - 3];
                    const ang = Math.atan2(y2 - py, x2 - px);
                    const hl = 14;
                    inner += `<line x1="${x2}" y1="${y2}" x2="${x2 - hl * Math.cos(ang - 0.45)}" y2="${y2 - hl * Math.sin(ang - 0.45)}" stroke="${lineColor}" stroke-width="${swd}" stroke-linecap="round"/>`;
                    inner += `<line x1="${x2}" y1="${y2}" x2="${x2 - hl * Math.cos(ang + 0.45)}" y2="${y2 - hl * Math.sin(ang + 0.45)}" stroke="${lineColor}" stroke-width="${swd}" stroke-linecap="round"/>`;
                }
                el.innerHTML = `<svg width="${it.w}" height="${it.h}" viewBox="0 0 ${it.w} ${it.h}" style="overflow:visible;position:absolute;left:0;top:0;">${inner}</svg>`;
            } else if (it.type === 'connector') {
                const from = items.find(i => i.id === it.fromId);
                const to = items.find(i => i.id === it.toId);
                if (!from || !to) {
                    // Объект удалён — убираем сиротский коннектор
                    items = items.filter(x => x.id !== it.id);
                    el.remove();
                    return;
                }
                // Точки соединения — центры объектов (можно улучшить: пересечение с границей)
                const fcx = from.x + from.w / 2, fcy = from.y + from.h / 2;
                const tcx = to.x + to.w / 2, tcy = to.y + to.h / 2;
                const p1 = edgePoint(from, tcx, tcy);
                const p2 = edgePoint(to, fcx, fcy);
                const fx = p1.x, fy = p1.y, tx = p2.x, ty = p2.y;
                // Кривизна Безье: 30% расстояния по горизонтали
                const dx = tx - fx;
                const cx = Math.abs(dx) * 0.4 * (dx >= 0 ? 1 : -1);
                const cy = 0;
                // SVG-контейнер на весь холст, координаты мировые
                el.style.left = '0';
                el.style.top = '0';
                el.style.width = '1px';
                el.style.height = '1px';
                el.style.overflow = 'visible';
                el.style.pointerEvents = 'auto';
                const connColor = safeColor(it.color, '#94a3b8');
                const connLabel = it.text
                    ? `<text x="${(fx + tx) / 2}" y="${(fy + ty) / 2 - 6}" text-anchor="middle" font-size="12" fill="${connColor}" stroke="#000000" stroke-opacity="0.6" stroke-width="3" paint-order="stroke">${escapeHtml(it.text)}</text>`
                    : '';
                el.innerHTML = `<svg style="position:absolute;left:0;top:0;width:1px;height:1px;overflow:visible;">
                    <path d="M ${fx} ${fy} C ${fx + cx} ${fy + cy}, ${tx - cx} ${ty - cy}, ${tx} ${ty}"
                          stroke="${connColor}" stroke-width="3" fill="none" stroke-linecap="round"/>
                    <path d="M ${fx} ${fy} C ${fx + cx} ${fy + cy}, ${tx - cx} ${ty - cy}, ${tx} ${ty}"
                          stroke="transparent" stroke-width="14" fill="none" class="connector-hitbox"/>
                    ${connLabel}
                </svg>`;
                // Невидимая широкая полоса для клика/ПКМ
                el.dataset.id = it.id;
            }
            canvas.appendChild(el);
        });
        // ручки ресайза для одиночного выделения
        if (selection.size === 1) {
            const it = items.find(i => i.id === [...selection][0]);
            if (it && (it.type === 'arrow' || it.type === 'line') && it.points) {
                const hs = 10 / view.zoom;
                const pts = it.points;
                // ключевые точки на концах и вершинах изгибов
                for (let i = 0; i + 1 < pts.length; i += 2) {
                    const h = document.createElement('div');
                    h.className = 'board-ahandle';
                    h.dataset.ahandle = 'v' + i;
                    h.style.width = hs + 'px'; h.style.height = hs + 'px';
                    h.style.left = it.x + pts[i] - hs / 2 + 'px';
                    h.style.top = it.y + pts[i + 1] - hs / 2 + 'px';
                    canvas.appendChild(h);
                }
                // средние точки сегментов — для изгиба
                for (let i = 0; i + 3 < pts.length; i += 2) {
                    const mx = (pts[i] + pts[i + 2]) / 2;
                    const my = (pts[i + 1] + pts[i + 3]) / 2;
                    const h = document.createElement('div');
                    h.className = 'board-ahandle board-ahandle-mid';
                    h.dataset.ahandle = 'm' + i;
                    h.style.width = hs + 'px'; h.style.height = hs + 'px';
                    h.style.left = it.x + mx - hs / 2 + 'px';
                    h.style.top = it.y + my - hs / 2 + 'px';
                    canvas.appendChild(h);
                }
            } else if (it && it.type !== 'draw') {
                const hs = 10 / view.zoom;
                const rot = ((it as any).rot || 0) * Math.PI / 180;
                const ccx = it.x + it.w / 2, ccy = it.y + it.h / 2;
                const rp = (px: number, py: number) => {
                    const dx = px - ccx, dy = py - ccy;
                    return { x: ccx + dx * Math.cos(rot) - dy * Math.sin(rot), y: ccy + dx * Math.sin(rot) + dy * Math.cos(rot) };
                };
                const corners: Array<[string, number, number]> = [
                    ['nw', it.x, it.y], ['ne', it.x + it.w, it.y],
                    ['sw', it.x, it.y + it.h], ['se', it.x + it.w, it.y + it.h]
                ];
                corners.forEach(([name, cx0, cy0]) => {
                    const p = rp(cx0, cy0);
                    const h = document.createElement('div');
                    h.className = 'board-handle board-handle-' + name;
                    h.dataset.handle = name;
                    h.style.width = hs + 'px'; h.style.height = hs + 'px';
                    h.style.left = p.x - hs / 2 + 'px'; h.style.top = p.y - hs / 2 + 'px';
                    canvas.appendChild(h);
                });
                // Ручка вращения (синяя точка над объектом)
                if (it.type !== 'arrow' && it.type !== 'line' && it.type !== 'connector') {
                    const pr = rp(ccx, it.y - 28 / view.zoom);
                    const rh = document.createElement('div');
                    rh.className = 'board-rhandle';
                    rh.style.width = hs + 'px'; rh.style.height = hs + 'px';
                    rh.style.left = pr.x - hs / 2 + 'px'; rh.style.top = pr.y - hs / 2 + 'px';
                    canvas.appendChild(rh);
                }
            }
        }
        // --- Направляющие выравнивания ---
        if (guideX !== null) {
            const g = document.createElement('div');
            g.className = 'board-guide board-guide-v';
            g.style.left = guideX + 'px';
            canvas.appendChild(g);
        }
        if (guideY !== null) {
            const g = document.createElement('div');
            g.className = 'board-guide board-guide-h';
            g.style.top = guideY + 'px';
            canvas.appendChild(g);
        }
    }

    function saveBoardNow(): Promise<boolean> {
        return boardSave.saveNow();
    }
    function scheduleSave() {
        cleanupFrames();
        checkCleanSlate();
        boardSave.schedule();
    }

    // «Творческий кризис»: было ≥3 стикеров → стало 0
    function checkCleanSlate() {
        const n = items.filter(i => i.type === 'sticky').length;
        if (n >= 3) hadStickers = true;
        else if (hadStickers && n === 0) { hadStickers = false; track('board_clean_slate'); }
    }

    // --- Панорама ПКМ / средней кнопкой ---
    let panDrag: { sx: number; sy: number; ox: number; oy: number } | null = null;
    canvasWrap.addEventListener('contextmenu', (e) => e.preventDefault());
    canvasWrap.addEventListener('mousedown', (e) => {
        if ((e.target as HTMLElement).closest('#boardTools') || (e.target as HTMLElement).closest('.board-ctx-menu')) return;
        if (e.button === 2 || e.button === 1) {
            if ((e.target as HTMLElement).closest('.board-item')) return; // ПКМ по объекту — меню, не панорама
            e.preventDefault();
            panDrag = { sx: e.clientX, sy: e.clientY, ox: view.x, oy: view.y };
        }
    });
    document.addEventListener('mousemove', (e) => {
        if (panDrag) {
            view.x = panDrag.ox + (e.clientX - panDrag.sx);
            view.y = panDrag.oy + (e.clientY - panDrag.sy);
            applyView();
        }
    });
    document.addEventListener('mouseup', () => { if (panDrag) { panDrag = null; scheduleSave(); } });

    // --- Зум колесом к курсору ---
    canvasWrap.addEventListener('wheel', (e) => {
        e.preventDefault();
        const rect = canvasWrap.getBoundingClientRect();
        const mx = e.clientX - rect.left, my = e.clientY - rect.top;
        const old = view.zoom;
        const nz = Math.min(4, Math.max(0.2, old * (e.deltaY < 0 ? 1.1 : 0.9)));
        view.x = mx - ((mx - view.x) / old) * nz;
        view.y = my - ((my - view.y) / old) * nz;
        view.zoom = nz;
        applyView();
        scheduleSave();
    }, { passive: false });

    function zoomBy(factor: number) {
        const rect = canvasWrap.getBoundingClientRect();
        const mx = rect.width / 2, my = rect.height / 2;
        const old = view.zoom;
        const nz = Math.min(4, Math.max(0.2, old * factor));
        view.x = mx - ((mx - view.x) / old) * nz;
        view.y = my - ((my - view.y) / old) * nz;
        view.zoom = nz;
        applyView();
        scheduleSave();
    }
    document.getElementById('zoomInBtn')!.onclick = () => zoomBy(1.2);
    document.getElementById('zoomOutBtn')!.onclick = () => zoomBy(1 / 1.2);
    document.getElementById('zoomFitBtn')!.onclick = () => { view.x = 0; view.y = 0; view.zoom = 1; applyView(); scheduleSave(); };

    async function goBoardsList() {
        const ok = await boardSave.flush();
        if (!ok) return;
        currentBoard = null;
        items = [];
        boardHistory.clear();
        boardCanvasView.classList.add('hidden');
        document.getElementById('boardKanbanView')!.classList.add('hidden');
        boardsListView.classList.remove('hidden');
        loadBoards();
    }
    boardBackBtn.onclick = goBoardsList;
    const kanbanBackBtn = document.getElementById('kanbanBackBtn');
    if (kanbanBackBtn) kanbanBackBtn.onclick = goBoardsList;

    // --- Открытие доски ---
    async function openBoard(boardId: string) {
        const b = boards.find(x => x.id === boardId);
        if (!b) return;
        if ((b as any).kind !== 'kanban') { showToast('Холсты отключены в Monolith 2.0', true); return; }
        if (currentBoard) {
            const ok = await boardSave.flush();
            if (!ok) return;
        }
        currentBoard = b;
        const res = await window.electronAPI.getBoardItems(boardId);
        items = res.items || [];
        boardHistory.clear();
        hadStickers = items.filter(i => i.type === 'sticky').length >= 3;
        track('board_day');
        view.x = b.viewX || 0;
        view.y = b.viewY || 0;
        view.zoom = b.zoom || 1;
        boardsListView.classList.add('hidden');
        const titleTxt = `${b.icon} ${b.name}`;
        document.getElementById('boardTitle')!.textContent = titleTxt;
        const kt = document.getElementById('kanbanTitle');
        if (kt) kt.textContent = titleTxt;
        if ((b as any).kind === 'kanban') {
            boardCanvasView.classList.add('hidden');
            document.getElementById('boardKanbanView')!.classList.remove('hidden');
            renderKanban();
        } else {
            document.getElementById('boardKanbanView')!.classList.add('hidden');
            boardCanvasView.classList.remove('hidden');
            applyView();
            renderItems();
        }
    }
        // ==========================================
    // ЭКСПОРТ ДОСКИ В PNG (с учётом толщины)
    // ==========================================
    async function exportBoardToClipboard() {
        if (!items.length) {
            showToast('Доска пуста, нечего копировать', true);
            return;
        }
        const bbox = bboxOf(items);
        const padding = 40;
        const width = Math.ceil(bbox.r - bbox.l + padding * 2);
        const height = Math.ceil(bbox.b - bbox.t + padding * 2);
        const exportCanvas = document.createElement('canvas');
        exportCanvas.width = width;
        exportCanvas.height = height;
        const ctx = exportCanvas.getContext('2d');
        if (!ctx) { showToast('Ошибка создания canvas', true); return; }
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.translate(padding - bbox.l, padding - bbox.t);
        const sorted = [...items].sort((a, b) => {
            const layerOrder = (t: BoardItemType) => t === 'connector' ? 0 : t === 'frame' ? 1 : 2;
            return layerOrder(a.type) - layerOrder(b.type);
        });
        for (const it of sorted) {
            const erot = (it as any).rot || 0;
            if (erot) {
                const ecx = it.x + it.w / 2, ecy = it.y + it.h / 2;
                ctx.save();
                ctx.translate(ecx, ecy);
                ctx.rotate(erot * Math.PI / 180);
                ctx.translate(-ecx, -ecy);
            }
            const sw = (it as any).sw || 3;
            if (it.type === 'sticky') {
                ctx.fillStyle = safeColor(it.color, '#fbbf24');
                ctx.fillRect(it.x, it.y, it.w, it.h);
                ctx.fillStyle = '#1f1f1f';
                ctx.font = '14px sans-serif';
                const text = (it.text || '').replace(/<[^>]*>/g, '');
                const lines = text.split('\n');
                lines.forEach((line, i) => { ctx.fillText(line, it.x + 10, it.y + 24 + i * 18); });
            } else if (it.type === 'text') {
                ctx.fillStyle = safeColor(it.color, '#1f1f1f');
                ctx.font = `${it.fontSize || 16}px sans-serif`;
                ctx.fillText((it.text || '').replace(/<[^>]*>/g, ''), it.x, it.y + (it.fontSize || 16));
            } else if (it.type === 'rect') {
                const sc = shapeColors(it);
                ctx.fillStyle = sc.fill;
                ctx.fillRect(it.x, it.y, it.w, it.h);
                ctx.strokeStyle = sc.stroke;
                ctx.lineWidth = sw;
                ctx.strokeRect(it.x, it.y, it.w, it.h);
            } else if (it.type === 'ellipse') {
                const sc = shapeColors(it);
                ctx.fillStyle = sc.fill;
                ctx.strokeStyle = sc.stroke;
                ctx.lineWidth = sw;
                ctx.beginPath();
                ctx.ellipse(it.x + it.w / 2, it.y + it.h / 2, it.w / 2, it.h / 2, 0, 0, Math.PI * 2);
                ctx.fill();
                ctx.stroke();
            } else if (it.type === 'diamond') {
                const sc = shapeColors(it);
                ctx.fillStyle = sc.fill;
                ctx.strokeStyle = sc.stroke;
                ctx.lineWidth = sw;
                ctx.beginPath();
                ctx.moveTo(it.x + it.w / 2, it.y);
                ctx.lineTo(it.x + it.w, it.y + it.h / 2);
                ctx.lineTo(it.x + it.w / 2, it.y + it.h);
                ctx.lineTo(it.x, it.y + it.h / 2);
                ctx.closePath();
                ctx.fill();
                ctx.stroke();
            } else if (it.type === 'triangle') {
                const sc = shapeColors(it);
                ctx.fillStyle = sc.fill;
                ctx.strokeStyle = sc.stroke;
                ctx.lineWidth = sw;
                ctx.beginPath();
                ctx.moveTo(it.x + it.w / 2, it.y);
                ctx.lineTo(it.x + it.w, it.y + it.h);
                ctx.lineTo(it.x, it.y + it.h);
                ctx.closePath();
                ctx.fill();
                ctx.stroke();
            } else if (it.type === 'frame') {
                ctx.strokeStyle = safeColor(it.color, '#60a5fa');
                ctx.lineWidth = 2;
                ctx.strokeRect(it.x, it.y, it.w, it.h);
                ctx.fillStyle = safeColor(it.color, '#60a5fa');
                ctx.globalAlpha = 0.08;
                ctx.fillRect(it.x, it.y, it.w, it.h);
                ctx.globalAlpha = 1;
                ctx.fillStyle = safeColor(it.color, '#60a5fa');
                ctx.font = '14px sans-serif';
                ctx.fillText(it.text || 'Фрейм', it.x + 10, it.y + 20);
            } else if (it.type === 'draw' && it.points && it.points.length >= 4) {
                ctx.strokeStyle = safeColor(it.color, '#1f1f1f');
                ctx.lineWidth = sw;
                ctx.lineCap = 'round';
                ctx.lineJoin = 'round';
                ctx.beginPath();
                ctx.moveTo(it.x + it.points[0], it.y + it.points[1]);
                for (let i = 2; i < it.points.length; i += 2) {
                    ctx.lineTo(it.x + it.points[i], it.y + it.points[i + 1]);
                }
                ctx.stroke();
            } else if ((it.type === 'arrow' || it.type === 'line') && it.points && it.points.length >= 4) {
                const pts = it.points;
                ctx.strokeStyle = safeColor(it.color, '#1f1f1f');
                ctx.lineWidth = sw;
                ctx.lineCap = 'round';
                ctx.lineJoin = 'round';
                ctx.beginPath();
                ctx.moveTo(it.x + pts[0], it.y + pts[1]);
                for (let i = 2; i < pts.length; i += 2) {
                    ctx.lineTo(it.x + pts[i], it.y + pts[i + 1]);
                }
                ctx.stroke();
                if (it.type === 'arrow') {
                    const n = pts.length;
                    const x2 = pts[n - 2], y2 = pts[n - 1];
                    const px = pts[n - 4], py = pts[n - 3];
                    const ang = Math.atan2(y2 - py, x2 - px);
                    const hl = 14;
                    ctx.beginPath();
                    ctx.moveTo(it.x + x2, it.y + y2);
                    ctx.lineTo(it.x + x2 - hl * Math.cos(ang - 0.45), it.y + y2 - hl * Math.sin(ang - 0.45));
                    ctx.moveTo(it.x + x2, it.y + y2);
                    ctx.lineTo(it.x + x2 - hl * Math.cos(ang + 0.45), it.y + y2 - hl * Math.sin(ang + 0.45));
                    ctx.stroke();
                }
            } else if (it.type === 'connector') {
                const from = items.find(i => i.id === it.fromId);
                const to = items.find(i => i.id === it.toId);
                if (from && to) {
                    const p1 = edgePoint(from, to.x + to.w / 2, to.y + to.h / 2);
                    const p2 = edgePoint(to, from.x + from.w / 2, from.y + from.h / 2);
                    const fx = p1.x, fy = p1.y, tx = p2.x, ty = p2.y;
                    const dx = tx - fx;
                    const cx = Math.abs(dx) * 0.4 * (dx >= 0 ? 1 : -1);
                    ctx.strokeStyle = safeColor(it.color, '#94a3b8');
                    ctx.lineWidth = 3;
                    ctx.lineCap = 'round';
                    ctx.beginPath();
                    ctx.moveTo(fx, fy);
                    ctx.bezierCurveTo(fx + cx, fy, tx - cx, ty, tx, ty);
                    ctx.stroke();
                }
            } else if (it.type === 'image' && it.src) {
                ctx.fillStyle = '#cccccc';
                ctx.fillRect(it.x, it.y, it.w, it.h);
                ctx.fillStyle = '#666666';
                ctx.font = '12px sans-serif';
                ctx.fillText('[Изображение]', it.x + 10, it.y + it.h / 2);
            }
            if (erot) ctx.restore();
        }
        try {
            exportCanvas.toBlob(async (blob) => {
                if (!blob) { showToast('Ошибка создания изображения', true); return; }
                try {
                    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
                    showToast('Доска скопирована в буфер обмена ✅');
                    track('board_export');
                } catch (err) {
                    showToast('Не удалось скопировать. Попробуйте сохранить как файл.', true);
                }
            }, 'image/png');
        } catch (err) {
            showToast('Ошибка экспорта', true);
        }
    }

    const copyBoardBtnEl = document.getElementById('copyBoardBtn');
    if (copyBoardBtnEl) copyBoardBtnEl.onclick = exportBoardToClipboard;

    // ==========================================
    // КАНБАН v2
    // ==========================================
    let kanbanDragId: string | null = null;
    let kcolDragId: string | null = null;
    let kcolMove: { id: string } | null = null;
    const KCOL_COLORS = ['#1f1f1f', '#e74c3c', '#e67e22', '#f1c40f', '#2ecc71', '#3498db', '#9b59b6', '#ecf0f1'];
    const T2 = (ru: string, en: string) => ((window as any).__t ? (window as any).__t(ru, en) : ru);

    const kcModal = document.getElementById('kanbanCardModal') as HTMLElement;
    const kcTitle = document.getElementById('kcTitle') as HTMLInputElement;
    const kcDesc = document.getElementById('kcDesc') as HTMLTextAreaElement;
    const kcAssignee = document.getElementById('kcAssignee') as HTMLInputElement;
    const kcPriority = document.getElementById('kcPriority') as HTMLSelectElement;
    const kcTags = document.getElementById('kcTags') as HTMLInputElement;
    const kcDeadline = document.getElementById('kcDeadline') as HTMLInputElement;
    const kcChecklist = document.getElementById('kcChecklist') as HTMLElement;
    const kcFiles = document.getElementById('kcFiles') as HTMLElement;

    let kcEditId: string | null = null;
    let kcNewColId: string | null = null;
    let kcCheck: { text: string; done: boolean }[] = [];
    let kcFileList: { name: string; url: string; kind: string }[] = [];

    function isOverdue(c: BoardItem): boolean {
        const m = (c as any).meta || {};
        return !!m.deadline && new Date(m.deadline).getTime() < Date.now();
    }

    function renderKcChecklist() {
        kcChecklist.innerHTML = '';
        kcCheck.forEach((row, i) => {
            const wrap = document.createElement('div');
            wrap.className = 'kc-check-row';
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.checked = row.done;
            cb.onchange = () => { row.done = cb.checked; };
            const tx = document.createElement('input');
            tx.type = 'text';
            tx.value = row.text;
            tx.oninput = () => { row.text = tx.value; };
            const del = document.createElement('button');
            del.className = 'kc-check-del';
            del.textContent = '✕';
            del.onclick = () => { kcCheck.splice(i, 1); renderKcChecklist(); };
            wrap.appendChild(cb); wrap.appendChild(tx); wrap.appendChild(del);
            kcChecklist.appendChild(wrap);
        });
    }

    function renderKcFiles() {
        kcFiles.innerHTML = '';
        kcFileList.forEach((f, i) => {
            const row = document.createElement('div');
            row.className = 'kfile';
            const sp = document.createElement('span');
            sp.textContent = `${f.kind === 'note' ? '📝' : f.kind === 'image' ? '🖼' : '📎'} ${f.name}`;
            const del = document.createElement('button');
            del.className = 'kc-check-del';
            del.textContent = '✕';
            del.onclick = () => { kcFileList.splice(i, 1); renderKcFiles(); };
            row.appendChild(sp); row.appendChild(del);
            kcFiles.appendChild(row);
        });
    }

    function openCardModal(card: BoardItem | null, colId: string | null) {
        kcEditId = card ? card.id : null;
        kcNewColId = colId;
        const m = (card ? (card as any).meta : null) || {};
        kcTitle.value = card ? card.text : '';
        kcDesc.value = m.desc || '';
        kcAssignee.value = m.assignee || '';
        kcPriority.value = m.priority || '';
        kcTags.value = (m.tags || []).join(', ');
        kcDeadline.value = m.deadline || '';
        kcCheck = (m.check || []).map((x: any) => ({ ...x }));
        kcFileList = (m.files || []).map((x: any) => ({ ...x }));
        renderKcChecklist();
        renderKcFiles();
        kcModal.classList.remove('hidden');
    }

    document.getElementById('kcAddCheckBtn')!.onclick = () => { kcCheck.push({ text: '', done: false }); renderKcChecklist(); };
    document.getElementById('kcCancelBtn')!.onclick = () => kcModal.classList.add('hidden');
    document.querySelector('.close-kc-modal')!.addEventListener('click', () => kcModal.classList.add('hidden'));
    document.getElementById('kcAttachImgBtn')!.onclick = async () => {
        const url = await window.electronAPI.uploadImage();
        if (url) { kcFileList.push({ name: decodeURIComponent(url.split('/').pop() || 'image'), url, kind: 'image' }); renderKcFiles(); }
    };
    document.getElementById('kcAttachFileBtn')!.onclick = async () => {
        const res = await (window.electronAPI as any).attachFile();
        if (res) { kcFileList.push({ name: res.name, url: res.url, kind: 'file' }); renderKcFiles(); }
    };
    document.getElementById('kcAttachNoteBtn')!.onclick = async () => {
        const res = await promptDialog('Прикрепить заметку', [{ id: 'q', label: 'Название заметки', value: '' }]);
        if (!res || !res.q.trim()) return;
        const q = res.q.trim().toLowerCase();
        const note = store.get().data.notes.find(n => !n.deleted && (n.title || '').toLowerCase().includes(q));
        if (!note) { showToast('Заметка не найдена', true); return; }
        kcFileList.push({ name: note.title, url: String(note.id), kind: 'note' });
        renderKcFiles();
    };
    document.getElementById('kcSaveBtn')!.onclick = () => {
        const title = kcTitle.value.trim();
        if (!title) { showToast('Введите название карточки', true); return; }
        const oldMeta = kcEditId ? ((items.find(i => i.id === kcEditId) as any) || {}).meta || {} : {};
        const meta = {
            desc: kcDesc.value.trim(),
            assignee: kcAssignee.value.trim(),
            priority: kcPriority.value,
            tags: kcTags.value.split(',').map(s => s.trim().replace(/^#/, '')).filter(Boolean),
            deadline: kcDeadline.value,
            check: kcCheck.filter(x => x.text.trim()),
            files: kcFileList,
            pinned: !!oldMeta.pinned
        };
        if (kcEditId) {
            const it = items.find(i => i.id === kcEditId);
            if (it) { it.text = title; (it as any).meta = meta; }
        } else if (kcNewColId) {
            pushHistory();
            items.push({ id: crypto.randomUUID(), type: 'kcard', x: 0, y: 0, w: 0, h: 0, color: '#3498db', text: title, frameId: kcNewColId, meta } as any);
        }
        kcModal.classList.add('hidden');
        renderKanban();
        scheduleSave();
    };

    // --- ПКМ-меню карточки и колонки ---
    const kcardMenu = document.createElement('div');
    kcardMenu.className = 'board-ctx-menu';
    kcardMenu.innerHTML = `
        <button data-kact="edit">✏️ Редактировать</button>
        <button data-kact="dup">📋 Копировать</button>
        <button data-kact="pin">📌 Закрепить</button>
        <button data-kact="del">🗑️ Удалить</button>`;
    document.body.appendChild(kcardMenu);

    const kcolMenu = document.createElement('div');
    kcolMenu.className = 'board-ctx-menu';
    kcolMenu.innerHTML = `
        <button data-kact="rename">✏️ Переименовать</button>
        <div class="ctx-row" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            ${KCOL_COLORS.map(c => `<button data-kcolor="${c}" style="width:18px;height:18px;border-radius:4px;background:${c};border:none;cursor:pointer;"></button>`).join('')}
        </div>
        <button data-kact="coldel">🗑️ Удалить колонку</button>`;
    document.body.appendChild(kcolMenu);

    let kmenuTarget: string | null = null;
    function hideKMenus() { kcardMenu.style.display = 'none'; kcolMenu.style.display = 'none'; kmenuTarget = null; }
    document.addEventListener('mousedown', (e) => { if (!kcardMenu.contains(e.target as Node) && !kcolMenu.contains(e.target as Node)) hideKMenus(); });

    kcardMenu.addEventListener('click', async (e) => {
        const btn = (e.target as HTMLElement).closest('button') as HTMLElement | null;
        if (!btn || !kmenuTarget) return;
        const it = items.find(i => i.id === kmenuTarget);
        hideKMenus();
        if (!it) return;
        const m = (it as any).meta || ((it as any).meta = {});
        if (btn.dataset.kact === 'edit') openCardModal(it, null);
        else if (btn.dataset.kact === 'dup') {
            pushHistory();
            items.push({ ...it, id: crypto.randomUUID(), meta: JSON.parse(JSON.stringify(m)) } as any);
            renderKanban(); scheduleSave();
        } else if (btn.dataset.kact === 'pin') {
            m.pinned = !m.pinned;
            renderKanban(); scheduleSave();
        } else if (btn.dataset.kact === 'del') {
            if (await confirmDialog('Удалить карточку?')) { items = items.filter(i => i.id !== it.id); renderKanban(); scheduleSave(); }
        }
    });

    kcolMenu.addEventListener('click', async (e) => {
        const btn = (e.target as HTMLElement).closest('button') as HTMLElement | null;
        if (!btn || !kmenuTarget) return;
        const col = items.find(i => i.id === kmenuTarget);
        const kcol = btn.dataset.kcolor;
        if (kcol && col) { col.color = kcol; hideKMenus(); renderKanban(); scheduleSave(); return; }
        hideKMenus();
        if (!col) return;
        if (btn.dataset.kact === 'rename') {
            const res = await promptDialog('Переименовать колонку', [{ id: 'name', label: 'Название', value: col.text }]);
            if (res && res.name.trim()) { col.text = res.name.trim(); renderKanban(); scheduleSave(); }
        } else if (btn.dataset.kact === 'coldel') {
            const cnt = items.filter(i => i.type === 'kcard' && i.frameId === col.id).length;
            if (await confirmDialog(`Удалить колонку "${col.text}" и её карточки (${cnt})?`)) {
                items = items.filter(i => i.id !== col.id && !(i.type === 'kcard' && i.frameId === col.id));
                renderKanban(); scheduleSave();
            }
        }
    });
    document.addEventListener('mousemove', (e) => {
        if (!kcolMove) return;
        const under = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
        const colUnder = under && under.closest ? (under.closest('.kanban-col') as HTMLElement | null) : null;
        document.querySelectorAll('.kanban-col.drag-over').forEach(x => x.classList.remove('drag-over'));
        if (colUnder && colUnder.dataset.col !== kcolMove.id) colUnder.classList.add('drag-over');
    });

    document.addEventListener('mouseup', (e) => {
        if (!kcolMove) return;
        const src = items.find(i => i.id === kcolMove!.id);
        kcolMove = null;
        document.querySelectorAll('.kanban-col.col-dragging').forEach(x => x.classList.remove('col-dragging'));
        document.querySelectorAll('.kanban-col.drag-over').forEach(x => x.classList.remove('drag-over'));
        if (!src) return;
        const under = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
        const targetColEl = under && under.closest ? (under.closest('.kanban-col') as HTMLElement | null) : null;
        if (!targetColEl) return;
        const targetId = targetColEl.dataset.col;
        if (!targetId || targetId === src.id) return;
        const target = items.find(i => i.id === targetId);
        if (!target) return;
        const fromIdx = items.indexOf(src);
        const targetIdx = items.indexOf(target);
        items = items.filter(i => i.id !== src.id);
        const insertIdx = items.indexOf(target) + (fromIdx < targetIdx ? 1 : 0);
        items.splice(insertIdx, 0, src);
        renderKanban();
        scheduleSave();
    });

    function renderKanban() {
        const kv = document.getElementById('kanbanContent');
        if (!kv) return;
        kv.innerHTML = '';
        const q = ((document.getElementById('kanbanSearch') as HTMLInputElement | null)?.value || '').trim().toLowerCase();
        const fp = (document.getElementById('kanbanFilterPrio') as HTMLSelectElement | null)?.value || '';
        const ft = ((document.getElementById('kanbanFilterTag') as HTMLInputElement | null)?.value || '').trim().toLowerCase().replace(/^#/, '');
        const fo = (document.getElementById('kanbanOverdueChk') as HTMLInputElement | null)?.checked || false;

        const cols = items.filter(i => i.type === 'kcol');
        cols.forEach(col => {
            let cards = items.filter(i => i.type === 'kcard' && i.frameId === col.id);
            cards = cards.filter(c => {
                const m = (c as any).meta || {};
                if (q && !((c.text || '').toLowerCase().includes(q) || (m.desc || '').toLowerCase().includes(q) || (m.tags || []).some((t: string) => t.toLowerCase().includes(q)))) return false;
                if (fp && m.priority !== fp) return false;
                if (ft && !(m.tags || []).some((t: string) => t.toLowerCase().includes(ft))) return false;
                if (fo && !isOverdue(c)) return false;
                return true;
            });
            cards.sort((a, b) => (((b as any).meta || {}).pinned ? 1 : 0) - (((a as any).meta || {}).pinned ? 1 : 0));

            const colEl = document.createElement('div');
            colEl.className = 'kanban-col';
            colEl.dataset.col = col.id;
            colEl.style.borderTop = `4px solid ${safeColor(col.color, '#60a5fa')}`;

            const head = document.createElement('div');
            head.className = 'kanban-col-head';
            head.title = 'Тяни за шапку — перестановка колонок; ПКМ — меню';
            head.innerHTML = `<span class="kanban-col-name">${escapeHtml(col.text || 'Колонка')}</span><span class="kanban-count">${cards.length}</span>`;
            head.addEventListener('mousedown', (e) => {
                if ((e.target as HTMLElement).closest('button')) return;
                e.preventDefault();
                kcolMove = { id: col.id };
                colEl.classList.add('col-dragging');
            });
            head.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                kmenuTarget = col.id;
                kcolMenu.style.display = 'flex';
                kcolMenu.style.left = Math.min(e.clientX, window.innerWidth - 210) + 'px';
                kcolMenu.style.top = Math.min(e.clientY, window.innerHeight - 170) + 'px';
            });
            const addCard = document.createElement('button');
            addCard.className = 'kanban-add-card';
            addCard.title = 'Добавить карточку';
            addCard.textContent = '+';
            addCard.onclick = () => openCardModal(null, col.id);
            head.appendChild(addCard);
            colEl.appendChild(head);

            // Перенос колонок: вся колонка — зона приёма
            colEl.addEventListener('dragover', (e) => {
                if (!kcolDragId) return;
                e.preventDefault();
                colEl.classList.add('drag-over');
            });
            colEl.addEventListener('dragleave', () => colEl.classList.remove('drag-over'));
            colEl.addEventListener('drop', (e) => {
                if (!kcolDragId || kcolDragId === col.id) return;
                e.preventDefault();
                colEl.classList.remove('drag-over');
                const dragCol = items.find(i => i.id === kcolDragId);
                kcolDragId = null;
                if (dragCol) {
                    items = items.filter(i => i.id !== dragCol.id);
                    items.splice(items.indexOf(col), 0, dragCol);
                    renderKanban();
                    scheduleSave();
                }
            });

            const list = document.createElement('div');
            list.className = 'kanban-cards';
            cards.forEach(c => {
                const m = (c as any).meta || {};
                const card = document.createElement('div');
                card.className = 'kanban-card' + (isOverdue(c) ? ' kanban-overdue' : '');
                card.draggable = true;
                card.dataset.id = c.id;
                const tags = (m.tags || []).map((t: string) => `<span class="kchip">#${escapeHtml(t)}</span>`).join('');
                const prioLbl = m.priority === 'high' ? '🔴 Высокий' : m.priority === 'mid' ? '🟡 Средний' : m.priority === 'low' ? '🟢 Низкий' : '';
                const checkHtml = (m.check || []).length
                    ? `<div class="kcheck">${(m.check || []).map((x: any, ci: number) => `<div class="kcheck-row"><span class="kcheck-box" data-ci="${ci}">${x.done ? '✅' : '⬜'}</span> ${escapeHtml(x.text)}</div>`).join('')}</div>`
                    : '';
                card.innerHTML = `
                    <div class="kanban-card-text">${m.pinned ? '📌 ' : ''}${escapeHtml(c.text || '')}</div>
                    ${m.desc ? `<div class="kdesc">${escapeHtml(m.desc)}</div>` : ''}
                    ${checkHtml}
                    ${tags ? `<div class="krow">${tags}</div>` : ''}
                    <div class="krow">
                        ${m.assignee ? `<span class="kmeta">👤 ${escapeHtml(m.assignee)}</span>` : ''}
                        ${prioLbl ? `<span class="kmeta">${prioLbl}</span>` : ''}
                        ${m.deadline ? `<span class="kmeta ${isOverdue(c) ? 'kover' : ''}">📅 ${escapeHtml(String(m.deadline).replace('T', ' '))}</span>` : ''}
                        ${(m.files || []).length ? `<span class="kmeta">📎 ${(m.files || []).length}</span>` : ''}
                    </div>`;
                card.querySelectorAll('.kcheck-box').forEach(sp => {
                    sp.addEventListener('click', (e) => {
                        e.stopPropagation();
                        const idx = parseInt((sp as HTMLElement).dataset.ci || '0', 10);
                        const row = (((c as any).meta || {}).check || [])[idx];
                        if (row) { row.done = !row.done; renderKanban(); scheduleSave(); }
                    });
                });
                card.addEventListener('dragstart', () => { kanbanDragId = c.id; });
                card.addEventListener('dragend', () => { kanbanDragId = null; });
                card.addEventListener('dblclick', () => openCardModal(c, null));
                card.addEventListener('contextmenu', (e) => {
                    e.preventDefault();
                    kmenuTarget = c.id;
                    kcardMenu.style.display = 'flex';
                    kcardMenu.style.left = Math.min(e.clientX, window.innerWidth - 210) + 'px';
                    kcardMenu.style.top = Math.min(e.clientY, window.innerHeight - 190) + 'px';
                });
                list.appendChild(card);
            });
            list.addEventListener('dragover', (e) => { e.preventDefault(); colEl.classList.add('drag-over'); });
            list.addEventListener('dragleave', () => colEl.classList.remove('drag-over'));
            list.addEventListener('drop', (e) => {
                e.preventDefault();
                colEl.classList.remove('drag-over');
                if (kcolDragId && kcolDragId !== col.id) {
                    const dragCol = items.find(i => i.id === kcolDragId);
                    kcolDragId = null;
                    if (dragCol) {
                        items = items.filter(i => i.id !== dragCol.id);
                        items.splice(items.indexOf(col), 0, dragCol);
                        renderKanban(); scheduleSave();
                    }
                    return;
                }
                if (!kanbanDragId) return;
                const cardIt = items.find(i => i.id === kanbanDragId);
                kanbanDragId = null;
                if (!cardIt || cardIt.frameId === col.id) return;
                items = items.filter(i => i.id !== cardIt.id);
                cardIt.frameId = col.id;
                items.push(cardIt);
                renderKanban();
                scheduleSave();
            });
            colEl.appendChild(list);
            kv.appendChild(colEl);
        });

        const addCol = document.createElement('button');
        addCol.className = 'kanban-add-col';
        addCol.textContent = T2('+ Добавить колонку', '+ Add column');
        addCol.onclick = async () => {
            const res = await promptDialog('Новая колонка', [{ id: 'name', label: 'Название', value: '' }]);
            if (!res || !res.name.trim()) return;
            pushHistory();
            items.push({ id: crypto.randomUUID(), type: 'kcol', x: 0, y: 0, w: 0, h: 0, color: '#60a5fa', text: res.name.trim() } as any);
            renderKanban();
            scheduleSave();
        };
        kv.appendChild(addCol);
    }

    ['kanbanSearch', 'kanbanFilterTag'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.addEventListener('input', () => renderKanban());
    });
    const kpEl = document.getElementById('kanbanFilterPrio');
    if (kpEl) kpEl.addEventListener('change', () => renderKanban());
    const koEl = document.getElementById('kanbanOverdueChk');
    if (koEl) koEl.addEventListener('change', () => renderKanban());
    // ==========================================
    // ИНСТРУМЕНТЫ И ОБЪЕКТЫ (B4)
    // ==========================================
    const toolsBar = document.getElementById('boardTools')!;
    const marqueeEl = document.createElement('div');
    marqueeEl.className = 'board-marquee';
    canvasWrap.appendChild(marqueeEl);

    const STICKY_COLORS = ['#e2e8f0', '#1f1f1f', '#e74c3c', '#e67e22', '#f1c40f', '#a3e635', '#2ecc71', '#15803d', '#38bdf8', '#3498db', '#2563eb', '#9b59b6', '#d946ef', '#f472b6'];
    const NOTES_COLORS = ['#1f1f1f', '#e74c3c', '#e67e22', '#f1c40f', '#2ecc71', '#3498db', '#9b59b6', '#ecf0f1'];
    const PEN_COLORS = ['#e2e8f0', '#1f1f1f', '#e74c3c', '#e67e22', '#f1c40f', '#a3e635', '#2ecc71', '#15803d', '#38bdf8', '#3498db', '#2563eb', '#9b59b6', '#d946ef', '#f472b6'];

    // Фигуры: контур и заливка храним в color в виде "контур|заливка"
    function shapeColors(it: BoardItem): { stroke: string; fill: string } {
        const parts = String(it.color || '#60a5fa').split('|');
        const stroke = safeColor(parts[0] || '#60a5fa', '#60a5fa');
        const rawFill = parts[1] !== undefined ? parts[1] : stroke + '33';
        const fill = safeColor(rawFill, stroke);
        return { stroke, fill };
    }
        // Точка на контуре объекта в направлении цели
    function edgePoint(it: BoardItem, tx: number, ty: number): { x: number; y: number } {
        const cx = it.x + it.w / 2, cy = it.y + it.h / 2;
        const dx = tx - cx, dy = ty - cy;
        if (dx === 0 && dy === 0) return { x: cx, y: cy };
        if (it.type === 'ellipse') {
            const ang = Math.atan2(dy, dx);
            return { x: cx + (it.w / 2) * Math.cos(ang), y: cy + (it.h / 2) * Math.sin(ang) };
        }
        if (it.type === 'diamond') {
            const rx = it.w / 2, ry = it.h / 2;
            const s = 1 / ((Math.abs(dx) / rx) + (Math.abs(dy) / ry) || 1);
            return { x: cx + dx * s, y: cy + dy * s };
        }
        const sx = dx !== 0 ? (it.w / 2) / Math.abs(dx) : Infinity;
        const sy = dy !== 0 ? (it.h / 2) / Math.abs(dy) : Infinity;
        const s = Math.min(sx, sy);
        return { x: cx + dx * s, y: cy + dy * s };
    }

    function setShapeColor(it: BoardItem, kind: 'stroke' | 'fill', val: string) {
        const cur = shapeColors(it);
        const safeVal = safeColor(val, cur[kind]);
        it.color = kind === 'stroke' ? `${safeVal}|${cur.fill}` : `${cur.stroke}|${safeVal}`;
    }

    // Общий габарит набора объектов
    function bboxOf(list: BoardItem[]) {
        let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
        list.forEach(i => { l = Math.min(l, i.x); t = Math.min(t, i.y); r = Math.max(r, i.x + i.w); b = Math.max(b, i.y + i.h); });
        return { l, t, r, b, cx: (l + r) / 2, cy: (t + b) / 2 };
    }

    // --- Фреймы: привязка объекта к фрейму под его центром ---
    function assignFrame(it: BoardItem) {        const cx = it.x + it.w / 2, cy = it.y + it.h / 2;
        let found: string | undefined = undefined;
        for (const f of items) {
            if (f.type === 'frame' && f.id !== it.id && cx >= f.x && cx <= f.x + f.w && cy >= f.y && cy <= f.y + f.h) found = f.id;
        }
        it.frameId = found;
    }
    // При перемещении фрейма тянем его содержимое
    function computeMoveIds(): Set<string> {
        const ids = new Set(selection);
        selection.forEach(id => {
            const f = items.find(i => i.id === id);
            if (f && f.type === 'frame') items.forEach(c => { if (c.frameId === id) ids.add(c.id); });
        });
        return ids;
    }
    // Удалили фрейм — дети становятся свободными
    function cleanupFrames() {
        items.forEach(i => { if (i.frameId && !items.some(f => f.id === i.frameId && (f.type === 'frame' || f.type === 'kcol'))) i.frameId = undefined; });
    }
    
    // --- Undo/Redo: снимки items (до 50 шагов), повреждённые снимки пропускаются ---
    function pushHistory() {
        boardHistory.push(items);
    }
    function undo() {
        const result = boardHistory.undo(items);
        if (!result.ok) {
            if (result.corrupted) showToast('История действий повреждена', true);
            return;
        }
        items = result.items;
        selection.clear(); renderItems(); scheduleSave();
    }
    function redo() {
        const result = boardHistory.redo(items);
        if (!result.ok) {
            if (result.corrupted) showToast('История действий повреждена', true);
            return;
        }
        items = result.items;
        selection.clear(); renderItems(); scheduleSave();
    }

    // --- Ctrl+C / Ctrl+V на холсте ---
    let clipboard: BoardItem[] | null = null;
    function copySelection() {
        if (!selection.size) return;
        clipboard = items.filter(i => selection.has(i.id) && i.type !== 'connector').map(i => ({ ...i }));
    }
    function pasteClipboard() {
        if (!clipboard || !clipboard.length) return;
        pushHistory();
        const now = Date.now();
        const newIds = new Set<string>();
        const copies = clipboard.map((i, idx) => {
            const nid = crypto.randomUUID();
            newIds.add(nid);
            return { ...i, id: nid, x: i.x + 24, y: i.y + 24 };
        });
        items.push(...copies);
        selection = new Set(newIds);
        renderItems(); scheduleSave();
    }
    let tool: 'select' | 'place' | 'erase' | 'erase-part' = 'select';
    let placeType: BoardItemType | null = null;
    let placeColor = STICKY_COLORS[0];
    let penColor = '#e2e8f0';
    let drawDrag: string | null = null;
    let arrowDrag: string | null = null;
    let connectorFrom: string | null = null; // первый клик для коннектора    
    let selection = new Set<string>();
    let editingId: string | null = null;
    let moveDrag: { lastX: number; lastY: number; ids: Set<string>; pushed: boolean } | null = null;
    let guideX: number | null = null;
    let guideY: number | null = null;
    let resizeDrag: { handle: string; lastX: number; lastY: number; ow: number; oh: number } | null = null;
    let arrowEdit: { it: BoardItem; idx: number } | null = null;
    let rotateDrag: { id: string; startRot: number; startAng: number } | null = null;

    // Пересчёт габарита стрелки/прямой после движения точки
    function normalizeArrow(it: BoardItem) {
        const pts = it.points!;
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (let i = 0; i + 1 < pts.length; i += 2) {
            minX = Math.min(minX, pts[i]); maxX = Math.max(maxX, pts[i]);
            minY = Math.min(minY, pts[i + 1]); maxY = Math.max(maxY, pts[i + 1]);
        }
        it.x += minX; it.y += minY;
        for (let i = 0; i + 1 < pts.length; i += 2) { pts[i] -= minX; pts[i + 1] -= minY; }
        it.w = Math.max(10, maxX - minX); it.h = Math.max(10, maxY - minY);
    }
    let marqueeDrag: { sx: number; sy: number } | null = null;

    // --- Ластик: стирает только перо и стрелки (пункт 5) ---
    let eraseDrag = false;
    function eraseAt(e: MouseEvent) {
        const el = (e.target as HTMLElement).closest('.board-item') as HTMLElement | null;
        if (!el) return;
        const it = items.find(i => i.id === el.dataset.id);
        if (!it || (it.type !== 'draw' && it.type !== 'arrow' && it.type !== 'line')) return;
        items = items.filter(i => i.id !== it.id);
        selection.delete(it.id);
        track('board_erase');
        renderItems();
        scheduleSave();
    }

    // --- Частичный ластик: стирает фрагмент линии, размер настраивается ---
    let eraseSize = 20;
    const eraseCursor = document.createElement('div');
    eraseCursor.style.cssText = 'position:absolute;border:1.5px dashed #e2e8f0;border-radius:50%;pointer-events:none;display:none;z-index:5;';
    canvasWrap.appendChild(eraseCursor);
    canvasWrap.addEventListener('mousemove', (e) => {
        if (tool === 'erase-part') {
            const rect = canvasWrap.getBoundingClientRect();
            const d = eraseSize * 2 * view.zoom;
            eraseCursor.style.display = 'block';
            eraseCursor.style.width = d + 'px';
            eraseCursor.style.height = d + 'px';
            eraseCursor.style.left = (e.clientX - rect.left - d / 2) + 'px';
            eraseCursor.style.top = (e.clientY - rect.top - d / 2) + 'px';
        } else {
            eraseCursor.style.display = 'none';
        }
    });

    function erasePartAt(e: MouseEvent) {
        const el = (e.target as HTMLElement).closest('.board-item') as HTMLElement | null;
        if (!el) return;
        const it = items.find(i => i.id === el.dataset.id);
        if (!it || it.type !== 'draw' || !it.points || it.points.length < 4) return;
        const w = screenToWorld(e.clientX, e.clientY);
        const lx = w.x - it.x, ly = w.y - it.y;
        const r = eraseSize;
        // Уплотняем линию: точки каждые ~3px, чтобы край стирания был ровным
        const dense: number[] = [];
        for (let i = 0; i + 3 < it.points.length; i += 2) {
            const x0 = it.points[i], y0 = it.points[i + 1], x1 = it.points[i + 2], y1 = it.points[i + 3];
            const dist = Math.hypot(x1 - x0, y1 - y0);
            const steps = Math.max(1, Math.ceil(dist / 3));
            for (let s = 0; s < steps; s++) dense.push(x0 + (x1 - x0) * s / steps, y0 + (y1 - y0) * s / steps);
        }
        dense.push(it.points[it.points.length - 2], it.points[it.points.length - 1]);
        const keep: boolean[] = [];
        for (let i = 0; i + 1 < dense.length; i += 2) {
            const dx = dense[i] - lx, dy = dense[i + 1] - ly;
            keep.push(dx * dx + dy * dy > r * r);
        }
        if (keep.every(k => k)) return;
        if (keep.every(k => !k)) {
            items = items.filter(i => i.id !== it.id);
            track('board_erase_part');
            renderItems();
            scheduleSave();
            return;
        }
        const segs: number[][] = [];
        let cur: number[] = [];
        for (let i = 0; i < keep.length; i++) {
            if (keep[i]) cur.push(dense[i * 2], dense[i * 2 + 1]);
            else { if (cur.length >= 4) segs.push(cur); cur = []; }
        }
        if (cur.length >= 4) segs.push(cur);
        if (!segs.length) {
            items = items.filter(i => i.id !== it.id);
        } else {
            const newItems: BoardItem[] = segs.map((pts, idx) => {
                let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
                for (let i = 0; i + 1 < pts.length; i += 2) {
                    minX = Math.min(minX, pts[i]); maxX = Math.max(maxX, pts[i]);
                    minY = Math.min(minY, pts[i + 1]); maxY = Math.max(maxY, pts[i + 1]);
                }
                const norm: number[] = [];
                for (let i = 0; i + 1 < pts.length; i += 2) norm.push(pts[i] - minX, pts[i + 1] - minY);
                return { id: crypto.randomUUID(), type: 'draw', x: it.x + minX, y: it.y + minY, w: Math.max(2, maxX - minX), h: Math.max(2, maxY - minY), color: it.color, text: '', points: norm };
            });
            items.splice(items.indexOf(it), 1, ...newItems);
        }
        track('board_erase_part');
        renderItems();
        scheduleSave();
    }
    toolsBar.innerHTML = `
        <button data-tool="select" class="active" title="Мышь: выделение и перемещение">➤</button>
        <div class="bt-sticky-wrap">
            <button data-tool="sticky" title="Стикеры">📝</button>
            <div class="bt-sticky-fly" style="flex-direction:row;flex-wrap:wrap;width:176px;">${STICKY_COLORS.map(c => `<button data-sticky-color="${c}" style="background:${c}" title="Стикер этого цвета"></button>`).join('')}</div>
        </div>
        <button data-tool="text" title="Текст">T</button>
        <div class="bt-sticky-wrap">
            <button data-tool="shapes" title="Фигуры">◇</button>
            <div class="bt-sticky-fly bt-fly-shapes">
                <button data-tool="rect" title="Прямоугольник">▭</button>
                <button data-tool="ellipse" title="Эллипс">◯</button>
                <button data-tool="diamond" title="Ромб">◇</button>
                <button data-tool="triangle" title="Треугольник">△</button>
            </div>
        </div>
        <button data-tool="frame" title="Фрейм (контейнер для объектов)">📦</button>
        <button data-tool="table" title="Таблица">▦</button>
        <button data-tool="notelink" title="Ссылка на заметку">🔗</button>
        <div class="bt-sticky-wrap">
            <button data-tool="draw" title="Перо (рисование от руки)">✏️</button>
            <div class="bt-sticky-fly" style="flex-direction:row;flex-wrap:wrap;width:112px;">${PEN_COLORS.map(c => `<button data-pen-color="${c}" style="background:${c}" title="Цвет пера"></button>`).join('')}</div>
        </div>
        <button data-tool="arrow" title="Стрелка (можно изгибать)">↗</button>
        <button data-tool="line" title="Прямая линия (можно изгибать)">―</button>
        <button data-tool="connector" title="Коннектор: соединить объекты">🔗</button>
        <button data-tool="erase" title="Ластик: удаляет линию/стрелку целиком">🧽</button>
        <div class="bt-sticky-wrap">
            <button data-tool="erase-part" title="Ластик: стирает часть линии, размер настраивается">🩹</button>
            <div class="bt-sticky-fly" style="flex-direction:row;align-items:center;gap:6px;width:auto;padding:6px 8px;">
                <input type="range" id="eraseSizeRange" min="5" max="100" value="20" title="Радиус ластика">
                <span id="eraseSizeLabel" style="font-size:11px;min-width:22px;text-align:center;">20</span>
            </div>
        </div>
        <button data-tool="image" title="Изображение">🖼</button>
        <button data-tool="delete" title="Удалить выделенное">🗑</button>
    `;

    const eraseSizeRange = toolsBar.querySelector('#eraseSizeRange') as HTMLInputElement;
    const eraseSizeLabel = toolsBar.querySelector('#eraseSizeLabel') as HTMLElement;
    eraseSizeRange.addEventListener('input', () => {
        eraseSize = parseInt(eraseSizeRange.value, 10) || 20;
        eraseSizeLabel.textContent = String(eraseSize);
    });

    function setTool(t: 'select' | 'place' | 'erase' | 'erase-part', pt: BoardItemType | null = null) {
        tool = t; placeType = pt;
        toolsBar.querySelectorAll('button[data-tool]').forEach(b => b.classList.toggle('active', b.getAttribute('data-tool') === (pt || t)));
        const shapesBtn = toolsBar.querySelector('button[data-tool="shapes"]');
        if (shapesBtn) shapesBtn.classList.toggle('active', pt === 'rect' || pt === 'ellipse' || pt === 'diamond' || pt === 'triangle');
        canvasWrap.style.cursor = t === 'place' ? 'crosshair' : ((t === 'erase' || t === 'erase-part') ? 'cell' : 'default');
    }

    function screenToWorld(cx: number, cy: number) {
        const rect = canvasWrap.getBoundingClientRect();
        return { x: (cx - rect.left - view.x) / view.zoom, y: (cy - rect.top - view.y) / view.zoom };
    }

    function startEditing(id: string) {
        const itemEl = Array.from(canvas.querySelectorAll<HTMLElement>('.board-item'))
            .find(node => node.dataset.id === id) || null;
        const el = itemEl ? itemEl.querySelector('.board-item-text') as HTMLElement | null : null;
        if (!el) return;
        editingId = id;
        bbHost = el;
        el.contentEditable = 'true';
        el.focus();
        el.addEventListener('blur', () => {
            const it = items.find(i => i.id === id);
            if (it) it.text = sanitizeNoteHtml(el.innerHTML);
            editingId = null;
            bbHost = null;
            bb.classList.remove('show');
            el.contentEditable = 'false';
            renderItems();
            scheduleSave();
        }, { once: true });
    }

    function createItemAt(world: { x: number; y: number }) {
        const type = placeType;
        if (!type || type === 'image') return;
        pushHistory();
        const id = crypto.randomUUID();
        let it: BoardItem;
        if (type === 'sticky') it = { id, type, x: world.x - 100, y: world.y - 100, w: 200, h: 200, color: placeColor, text: '' };
        else if (type === 'text') it = { id, type, x: world.x, y: world.y - 16, w: 240, h: 36, color: '#1f1f1f', text: '', fontSize: 18 };
        else if (type === 'rect') it = { id, type, x: world.x - 75, y: world.y - 50, w: 150, h: 100, color: '#60a5fa', text: '' };
        else if (type === 'diamond') it = { id, type, x: world.x - 75, y: world.y - 60, w: 150, h: 120, color: '#60a5fa', text: '' };
        else if (type === 'triangle') it = { id, type, x: world.x - 75, y: world.y - 60, w: 150, h: 120, color: '#60a5fa', text: '' };
        else if (type === 'frame') it = { id, type, x: world.x - 200, y: world.y - 150, w: 400, h: 300, color: '#60a5fa', text: 'Фрейм' };
        else it = { id, type, x: world.x - 60, y: world.y - 60, w: 120, h: 120, color: '#4ade80', text: '' };
        items.push(it);
        if (type !== 'frame' && type !== 'connector') assignFrame(it);
        if (type === 'frame') track('board_frame');
        track('board_item');
        if (type === 'sticky') track('board_sticky');
        if (items.length === 50) track('board_50');
        selection = new Set([id]);
        setTool('select');
        renderItems();
        scheduleSave();
        if (type === 'sticky' || type === 'text') startEditing(id);
    }

    toolsBar.addEventListener('click', async (e) => {
        const btn = (e.target as HTMLElement).closest('button') as HTMLElement | null;
        if (!btn) return;
        const sc = btn.dataset.stickyColor;
        if (sc) { placeColor = sc; setTool('place', 'sticky'); return; }
        const pc = btn.dataset.penColor;
        if (pc) { penColor = pc; setTool('place', 'draw'); return; }
        const t = btn.dataset.tool;
        if (!t) return;
        if (t === 'select') setTool('select');
        else if (t === 'erase') setTool('erase');
        else if (t === 'erase-part') setTool('erase-part');
        else if (t === 'sticky' || t === 'text' || t === 'rect' || t === 'ellipse' || t === 'diamond' || t === 'triangle' || t === 'frame' || t === 'draw' || t === 'arrow' || t === 'line' || t === 'notelink' || t === 'connector') setTool('place', t as BoardItemType);
        else if (t === 'table') {
            (async () => {
                const res = await promptDialog('Таблица на доске', [
                    { id: 'rows', label: 'Строк (включая шапку)', value: '4', type: 'number' },
                    { id: 'cols', label: 'Столбцов', value: '3', type: 'number' }
                ]);
                if (!res) return;
                const rows = Math.max(1, parseInt(res.rows, 10) || 4);
                const cols = Math.max(1, parseInt(res.cols, 10) || 3);
                let html = '<table><tr>' + Array.from({ length: cols }, (_, c) => `<th>Колонка ${c + 1}</th>`).join('') + '</tr>';
                for (let r = 1; r < rows; r++) html += '<tr>' + Array.from({ length: cols }, () => '<td>&nbsp;</td>').join('') + '</tr>';
                html += '</table>';
                pushHistory();
                const rect = canvasWrap.getBoundingClientRect();
                const c = screenToWorld(rect.left + rect.width / 2, rect.top + rect.height / 2);
                items.push({ id: crypto.randomUUID(), type: 'table', x: c.x - (cols * 140) / 2, y: c.y - (rows * 36) / 2, w: cols * 140, h: rows * 36, color: '#e2e8f0', text: html });
                track('board_item');
                setTool('select');
                renderItems();
                scheduleSave();
            })();
        }
        else if (t === 'delete') {
            if (selection.size) { items = items.filter(it => !selection.has(it.id)); selection.clear(); renderItems(); scheduleSave(); }
        } else if (t === 'image') {
            const url = await window.electronAPI.uploadImage();
            if (url) {
                pushHistory();
                const rect = canvasWrap.getBoundingClientRect();
                const c = screenToWorld(rect.left + rect.width / 2, rect.top + rect.height / 2);
                items.push({ id: crypto.randomUUID(), type: 'image', x: c.x - 160, y: c.y - 120, w: 320, h: 240, color: '#fff', text: '', src: url });
                track('board_image');
                renderItems(); scheduleSave();
            }
            setTool('select');
        }
    });
    // --- ВЫБОР ЗАМЕТКИ ДЛЯ КАРТОЧКИ-ССЫЛКИ ---
    const notePicker = document.createElement('div');
    notePicker.className = 'wiki-autocomplete';
    notePicker.style.display = 'none';
    document.body.appendChild(notePicker);
    let notePickerPoint: { x: number; y: number } | null = null;

    function hideNotePicker() { notePicker.style.display = 'none'; notePickerPoint = null; }

    function showNotePicker(sx: number, sy: number, world: { x: number; y: number }) {
        const notes = store.get().data.notes.filter(n => !n.deleted);
        notePickerPoint = world;
        notePicker.innerHTML = `<input class="np-filter" placeholder="Поиск заметки..." style="width:100%;box-sizing:border-box;margin-bottom:6px;padding:6px 8px;background:var(--bg-hover);border:1px solid var(--border-color);border-radius:6px;color:var(--text-main);">` +
            notes.slice(0, 60).map(n => `<div class="wiki-option" data-nid="${escapeAttr(n.id)}"><span class="wiki-option-icon">📝</span><span class="wiki-option-title">${escapeHtml(n.title)}</span></div>`).join('');
        notePicker.style.display = 'block';
        notePicker.style.left = sx + 'px';
        notePicker.style.top = sy + 'px';
        const flt = notePicker.querySelector('.np-filter') as HTMLInputElement;
        setTimeout(() => flt.focus(), 0);
        flt.oninput = () => {
            const q = flt.value.toLowerCase();
            notePicker.querySelectorAll<HTMLElement>('.wiki-option').forEach(o => {
                o.style.display = (o.textContent || '').toLowerCase().includes(q) ? '' : 'none';
            });
        };
        notePicker.querySelectorAll('.wiki-option').forEach(o => {
            o.addEventListener('mousedown', (ev) => {
                ev.preventDefault();
                const nid = (o as HTMLElement).dataset.nid!;
                const note = store.get().data.notes.find(n => String(n.id) === nid);
                if (note && notePickerPoint) {
                    pushHistory();
                    items.push({ id: crypto.randomUUID(), type: 'notecard', x: notePickerPoint.x, y: notePickerPoint.y, w: 180, h: 44, color: '#3498db', text: note.title, noteId: String(note.id) } as BoardItem);
                    track('board_item');
                    renderItems();
                    scheduleSave();
                }
                hideNotePicker();
                setTool('select');
            });
        });
    }

    // --- ЛКМ: создание / перемещение / рамка / ресайз ---
    canvasWrap.addEventListener('mousedown', (e) => {
        if ((e.target as HTMLElement).closest('#boardTools') || (e.target as HTMLElement).closest('.board-ctx-menu')) return;
        if (e.button !== 0) return;
        if (editingId && (e.target as HTMLElement).closest('.board-item-text')) return;
        if (tool === 'erase') {
            e.preventDefault();
            pushHistory();
            eraseAt(e);
            eraseDrag = true;
            return;
        }
        if (tool === 'erase-part') {
            e.preventDefault();
            pushHistory();
            erasePartAt(e);
            eraseDrag = true;
            return;
        }
        const target = e.target as HTMLElement;
        const h = target.closest('.board-handle') as HTMLElement | null;
        if (h && selection.size === 1) {
            e.preventDefault();
            pushHistory();
            const selIt = items.find(i => i.id === [...selection][0]);
            resizeDrag = { handle: h.dataset.handle!, lastX: e.clientX, lastY: e.clientY, ow: selIt ? selIt.w : 100, oh: selIt ? selIt.h : 100 };
            return;
        }
                const ah = target.closest('.board-ahandle') as HTMLElement | null;
        if (ah && selection.size === 1) {
            e.preventDefault();
            pushHistory();
            const selIt = items.find(i => i.id === [...selection][0]);
            if (selIt && selIt.points) {
                const key = ah.dataset.ahandle || '';
                if (key.startsWith('m')) {
                    // изгиб: вставляем вершину в середину сегмента и сразу тащим её
                    const i = parseInt(key.slice(1), 10);
                    const mx = (selIt.points[i] + selIt.points[i + 2]) / 2;
                    const my = (selIt.points[i + 1] + selIt.points[i + 3]) / 2;
                    selIt.points.splice(i + 2, 0, mx, my);
                    arrowEdit = { it: selIt, idx: i + 2 };
                } else {
                    arrowEdit = { it: selIt, idx: parseInt(key.slice(1), 10) };
                }
            }
            return;
        }
                const rh = target.closest('.board-rhandle') as HTMLElement | null;
        if (rh && selection.size === 1) {
            e.preventDefault();
            pushHistory();
            const selIt = items.find(i => i.id === [...selection][0]);
            if (selIt) {
                const c = { x: selIt.x + selIt.w / 2, y: selIt.y + selIt.h / 2 };
                const w0 = screenToWorld(e.clientX, e.clientY);
                rotateDrag = { id: selIt.id, startRot: (selIt as any).rot || 0, startAng: Math.atan2(w0.y - c.y, w0.x - c.x) };
            }
            return;
        }
        const world = screenToWorld(e.clientX, e.clientY);
                if (tool === 'place' && placeType === 'connector') {
            const itemEl = target.closest('.board-item') as HTMLElement | null;
            if (itemEl) {
                e.preventDefault();
                const id = itemEl.dataset.id!;
                const clickedItem = items.find(i => i.id === id);
                if (!clickedItem || clickedItem.type === 'connector') return; // коннектор к коннектору нельзя
                if (!connectorFrom) {
                    connectorFrom = id;
                    itemEl.classList.add('connector-selected');
                } else if (connectorFrom !== id) {
                    // Проверяем, нет ли уже такого коннектора
                    const exists = items.some(i => i.type === 'connector' &&
                        ((i.fromId === connectorFrom && i.toId === id) ||
                         (i.fromId === id && i.toId === connectorFrom)));
                    if (!exists) {
                        pushHistory();
                        items.push({
                            id: crypto.randomUUID(),
                            type: 'connector',
                            fromId: connectorFrom,
                            toId: id,
                            x: 0, y: 0, w: 0, h: 0,
                            color: '#94a3b8',
                            text: ''
                        });
                        track('board_connector');
                        scheduleSave();
                    }
                    canvas.querySelectorAll('.connector-selected').forEach(el => el.classList.remove('connector-selected'));
                    connectorFrom = null;
                    setTool('select');
                    renderItems();
                }
            } else {
                // Клик мимо объекта — отмена
                canvas.querySelectorAll('.connector-selected').forEach(el => el.classList.remove('connector-selected'));
                connectorFrom = null;
            }
            return;
        }
        if (tool === 'place') {
            if ((placeType as string) === 'notelink') {
                e.preventDefault();
                showNotePicker(e.clientX + 8, e.clientY + 8, screenToWorld(e.clientX, e.clientY));
                return;
            }
            if (placeType === 'draw') {
                e.preventDefault();
                pushHistory();
                const id = crypto.randomUUID();
                items.push({ id, type: 'draw', x: world.x, y: world.y, w: 2, h: 2, color: penColor, text: '', points: [0, 0] });
                drawDrag = id;
            } else if (placeType === 'arrow' || placeType === 'line') {
                e.preventDefault();
                pushHistory();
                const id = crypto.randomUUID();
                items.push({ id, type: placeType, x: world.x, y: world.y, w: 2, h: 2, color: penColor, text: '', points: [0, 0, 0, 0] });
                arrowDrag = id;
            } else createItemAt(world);
            return;
        }
        const itemEl = target.closest('.board-item') as HTMLElement | null;
        if (itemEl) {
            e.preventDefault();
            let id = itemEl.dataset.id!;
            if (e.altKey) {
                const src = items.find(i => i.id === id);
                if (src && src.type !== 'connector') {
                    pushHistory();
                    const copy = { ...src, id: crypto.randomUUID(), x: src.x + 16, y: src.y + 16 };
                    items.push(copy);
                    id = copy.id;
                    renderItems();
                }
            }
            if (!selection.has(id)) { selection = new Set([id]); renderItems(); }
            if (e.detail >= 2) {
                const dblIt = items.find(i => i.id === id);
                if (dblIt && (dblIt.type === 'sticky' || dblIt.type === 'text' || dblIt.type === 'frame' || dblIt.type === 'table' || dblIt.type === 'rect' || dblIt.type === 'ellipse' || dblIt.type === 'diamond' || dblIt.type === 'triangle')) {
                    startEditing(id);
                    return;
                }
                if (dblIt && dblIt.type === 'notecard') {
                    const w = window as any;
                    if (w.__openNoteFromBoard && (dblIt as any).noteId) w.__openNoteFromBoard((dblIt as any).noteId);
                    return;
                }
            }
            moveDrag = { lastX: e.clientX, lastY: e.clientY, ids: computeMoveIds(), pushed: false };
        } else {
            e.preventDefault();
            selection.clear(); renderItems();
            marqueeDrag = { sx: e.clientX, sy: e.clientY };
            marqueeEl.style.display = 'block';
        }
    });

    document.addEventListener('mousemove', (e) => {
        if (eraseDrag) { if (tool === 'erase-part') erasePartAt(e); else eraseAt(e); return; }
                if (rotateDrag) {
            const it = items.find(i => i.id === rotateDrag!.id);
            if (it) {
                const c = { x: it.x + it.w / 2, y: it.y + it.h / 2 };
                const w = screenToWorld(e.clientX, e.clientY);
                const ang = Math.atan2(w.y - c.y, w.x - c.x);
                let deg = rotateDrag.startRot + (ang - rotateDrag.startAng) * 180 / Math.PI;
                deg = Math.round(deg);
                if (e.shiftKey) deg = Math.round(deg / 15) * 15;
                (it as any).rot = ((deg % 360) + 360) % 360;
                renderItems();
            }
            return;
        }
                if (arrowEdit) {
            const w = screenToWorld(e.clientX, e.clientY);
            const it = arrowEdit.it;
            if (it.points) {
                it.points[arrowEdit.idx] = w.x - it.x;
                it.points[arrowEdit.idx + 1] = w.y - it.y;
                normalizeArrow(it);
            }
            renderItems();
            return;
        }
        if (drawDrag) {
            const it = items.find(i => i.id === drawDrag);
            if (it && it.points) {
                const w = screenToWorld(e.clientX, e.clientY);
                it.points.push(w.x - it.x, w.y - it.y);
                let minX = 0, minY = 0, maxX = 0, maxY = 0;
                for (let i = 0; i < it.points.length; i += 2) {
                    minX = Math.min(minX, it.points[i]); minY = Math.min(minY, it.points[i + 1]);
                    maxX = Math.max(maxX, it.points[i]); maxY = Math.max(maxY, it.points[i + 1]);
                }
                if (minX < 0 || minY < 0) {
                    it.x += minX; it.y += minY;
                    for (let i = 0; i < it.points.length; i += 2) { it.points[i] -= minX; it.points[i + 1] -= minY; }
                }
                it.w = Math.max(2, maxX - minX); it.h = Math.max(2, maxY - minY);
                renderItems();
            }
            return;
        }
        if (arrowDrag) {
            const it = items.find(i => i.id === arrowDrag);
            if (it && it.points) {
                const w = screenToWorld(e.clientX, e.clientY);
                it.points[2] = w.x - it.x; it.points[3] = w.y - it.y;
                renderItems();
            }
            return;
        }
        if (moveDrag) {
            if (!moveDrag.pushed) { pushHistory(); moveDrag.pushed = true; }
            let dx = (e.clientX - moveDrag.lastX) / view.zoom;
            let dy = (e.clientY - moveDrag.lastY) / view.zoom;
            moveDrag.lastX = e.clientX; moveDrag.lastY = e.clientY;
            // --- Направляющие: совпадение краёв/центров с другими объектами ---
            const movingItems = items.filter(i => moveDrag!.ids.has(i.id));
            const others = items.filter(i => !moveDrag!.ids.has(i.id) && i.type !== 'connector' && i.type !== 'draw' && i.type !== 'arrow');
            const snapOn = !boardSnapChk || boardSnapChk.checked;
            if (snapOn && movingItems.length && others.length) {
                const th = 3 / view.zoom; // мягкий порог примагничивания (3 экранных px)
                const m = bboxOf(movingItems);
                const tl = m.l + dx, tcx = m.cx + dx, tr = m.r + dx;
                const tt = m.t + dy, tcy = m.cy + dy, tb = m.b + dy;
                let snapX: number | null = null, snapY: number | null = null;
                guideX = null; guideY = null;
                for (const o of others) {
                    if (snapX === null) {
                        for (const X of [o.x, o.x + o.w / 2, o.x + o.w]) {
                            for (const T of [tl, tcx, tr]) {
                                if (Math.abs(X - T) < th) { snapX = X - T; guideX = X; break; }
                            }
                            if (snapX !== null) break;
                        }
                    }
                    if (snapY === null) {
                        for (const Y of [o.y, o.y + o.h / 2, o.y + o.h]) {
                            for (const T of [tt, tcy, tb]) {
                                if (Math.abs(Y - T) < th) { snapY = Y - T; guideY = Y; break; }
                            }
                            if (snapY !== null) break;
                        }
                    }
                    if (snapX !== null && snapY !== null) break;
                }
                if (snapX !== null) dx += snapX;
                if (snapY !== null) dy += snapY;
            } else {
                guideX = null; guideY = null;
            }
            items.forEach(it => { if (moveDrag!.ids.has(it.id)) { it.x += dx; it.y += dy; } });
            // Точечное обновление только перемещаемых элементов, без полного renderItems()
            moveDrag!.ids.forEach(id => {
                const it = items.find(x => x.id === id);
                if (!it) return;
                const el = canvas.querySelector(`.board-item[data-id="${id}"]`) as HTMLElement | null;
                if (el) { el.style.left = it.x + 'px'; el.style.top = it.y + 'px'; }
            });
            // Направляющие
            canvas.querySelectorAll('.board-guide').forEach(g => g.remove());
            if (guideX !== null) {
                const g = document.createElement('div');
                g.className = 'board-guide board-guide-v';
                g.style.left = guideX + 'px';
                canvas.appendChild(g);
            }
            if (guideY !== null) {
                const g = document.createElement('div');
                g.className = 'board-guide board-guide-h';
                g.style.top = guideY + 'px';
                canvas.appendChild(g);
            }
        } else if (resizeDrag && selection.size === 1) {
            const it = items.find(i => i.id === [...selection][0]);
            if (it) {
                const sdx = (e.clientX - resizeDrag.lastX) / view.zoom;
                const sdy = (e.clientY - resizeDrag.lastY) / view.zoom;
                const rr = ((it as any).rot || 0) * Math.PI / 180;
                const dx = sdx * Math.cos(rr) + sdy * Math.sin(rr);
                const dy = -sdx * Math.sin(rr) + sdy * Math.cos(rr);
                resizeDrag.lastX = e.clientX; resizeDrag.lastY = e.clientY;
                const h = resizeDrag.handle;
                let nw = it.w, nh = it.h;
                if (h.includes('e')) nw = Math.max(40, it.w + dx);
                if (h.includes('w')) nw = Math.max(40, it.w - dx);
                if (h.includes('s')) nh = Math.max(40, it.h + dy);
                if (h.includes('n')) nh = Math.max(40, it.h - dy);
                if (e.shiftKey) {
                    const ratio = resizeDrag.ow / resizeDrag.oh;
                    if (nw / nh > ratio) nh = Math.max(40, nw / ratio); else nw = Math.max(40, nh * ratio);
                }
                if (h.includes('w')) it.x += it.w - nw;
                if (h.includes('n')) it.y += it.h - nh;
                it.w = nw; it.h = nh;
                renderItems();
            }
        } else if (marqueeDrag) {
            const rect = canvasWrap.getBoundingClientRect();
            const x1 = Math.min(marqueeDrag.sx, e.clientX) - rect.left;
            const y1 = Math.min(marqueeDrag.sy, e.clientY) - rect.top;
            marqueeEl.style.left = x1 + 'px'; marqueeEl.style.top = y1 + 'px';
            marqueeEl.style.width = Math.abs(e.clientX - marqueeDrag.sx) + 'px';
            marqueeEl.style.height = Math.abs(e.clientY - marqueeDrag.sy) + 'px';
        }
    });

    document.addEventListener('mouseup', (e) => {
        if (eraseDrag) eraseDrag = false;
        if (arrowEdit) { arrowEdit = null; renderItems(); scheduleSave(); }
        if (rotateDrag) { rotateDrag = null; renderItems(); scheduleSave(); }
        if (drawDrag) { drawDrag = null; track('board_draw'); scheduleSave(); }
        if (arrowDrag) {
            const it = items.find(i => i.id === arrowDrag);
            arrowDrag = null;
            if (it && it.points) {
                const [x1, y1, x2, y2] = it.points;
                if (Math.abs(x2 - x1) < 6 && Math.abs(y2 - y1) < 6) {
                    items = items.filter(i => i.id !== it.id);
                } else {
                    const nx = Math.min(x1, x2), ny = Math.min(y1, y2);
                    it.x += nx; it.y += ny;
                    it.w = Math.max(10, Math.abs(x2 - x1)); it.h = Math.max(10, Math.abs(y2 - y1));
                    it.points = [x1 - nx, y1 - ny, x2 - nx, y2 - ny];
                    track('board_arrow');
                }
            }
            renderItems();
            scheduleSave();
        }
        if (moveDrag) {
            const ids = moveDrag.ids;
            moveDrag = null;
            guideX = null; guideY = null;
            renderItems();
            ids.forEach(id => {
                const it = items.find(i => i.id === id);
                if (it && it.type !== 'frame' && it.type !== 'connector') assignFrame(it);
            });
            scheduleSave();
        }
        if (resizeDrag) { resizeDrag = null; renderItems(); scheduleSave(); }
        if (marqueeDrag) {
            const a = screenToWorld(Math.min(marqueeDrag.sx, e.clientX), Math.min(marqueeDrag.sy, e.clientY));
            const b = screenToWorld(Math.max(marqueeDrag.sx, e.clientX), Math.max(marqueeDrag.sy, e.clientY));
            marqueeDrag = null;
            marqueeEl.style.display = 'none';
            if (b.x - a.x > 4 || b.y - a.y > 4) {
                selection = new Set(items.filter(it => it.x < b.x && it.x + it.w > a.x && it.y < b.y && it.y + it.h > a.y).map(it => it.id));
            }
            renderItems();
        }
    });

    // --- Двойной клик — редактирование текста / открытие заметки ---
    canvas.addEventListener('dblclick', (e) => {
        if ((e.target as HTMLElement).closest('button')) return;
        const itemEl = (e.target as HTMLElement).closest('.board-item') as HTMLElement | null;
        if (!itemEl) return;
        const it = items.find(i => i.id === itemEl.dataset.id);
        if (it && (it.type === 'sticky' || it.type === 'text' || it.type === 'frame' || it.type === 'table' || it.type === 'rect' || it.type === 'ellipse' || it.type === 'diamond' || it.type === 'triangle')) startEditing(it.id);
        if (it && it.type === 'notecard') {
            const w = window as any;
            if (w.__openNoteFromBoard && (it as any).noteId) w.__openNoteFromBoard((it as any).noteId);
        }
        if (it && it.type === 'connector') {
            (async () => {
                const res = await promptDialog(T2('Подпись коннектора', 'Connector label'), [{ id: 'label', label: T2('Текст подписи', 'Label text'), value: it.text || '' }]);
                if (res) { it.text = (res.label || '').trim(); renderItems(); scheduleSave(); }
            })();
        }
    });

    // --- Кнопки таблицы: +строка / +столбец ---
    canvas.addEventListener('click', (e) => {
        const t = e.target as HTMLElement;
        if (!t.closest('.bt-tbl-addrow') && !t.closest('.bt-tbl-addcol')) return;
        const itemEl = t.closest('.board-item') as HTMLElement | null;
        if (!itemEl) return;
        const it = items.find(i => i.id === itemEl.dataset.id);
        if (!it || it.type !== 'table') return;
        const tmp = document.createElement('div');
        tmp.innerHTML = sanitizeNoteHtml(it.text || '');
        const tbl = tmp.querySelector('table');
        if (!tbl) return;
        if (t.closest('.bt-tbl-addrow')) {
            const cols = (tbl.querySelector('tr') || { children: { length: 3 } }).children.length;
            const tr = document.createElement('tr');
            for (let c = 0; c < cols; c++) tr.appendChild(document.createElement('td'));
            tbl.appendChild(tr);
            it.h += 36;
        } else {
            tbl.querySelectorAll('tr').forEach((tr, idx) => {
                const cell = document.createElement(idx === 0 ? 'th' : 'td');
                if (idx === 0) cell.textContent = 'Колонка';
                else cell.innerHTML = '&nbsp;';
                tr.appendChild(cell);
            });
            it.w += 140;
        }
        it.text = tmp.innerHTML;
        renderItems();
        scheduleSave();
    });

    // --- Delete — удалить выделенное ---
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            canvas.querySelectorAll('.connector-selected').forEach(el => el.classList.remove('connector-selected'));
            connectorFrom = null;
            hideNotePicker();
            setTool('select');
            return;
        }
        const ae = document.activeElement as HTMLElement | null;
        const editing = !!ae && (ae.isContentEditable || ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA');
        if ((e.ctrlKey || e.metaKey) && !editing) {
            if (e.code === 'KeyZ' && !e.shiftKey) { e.preventDefault(); undo(); return; }
            if (e.code === 'KeyY' || (e.code === 'KeyZ' && e.shiftKey)) { e.preventDefault(); redo(); return; }
            if (e.code === 'KeyC') { e.preventDefault(); copySelection(); return; }
            if (e.code === 'KeyV') { e.preventDefault(); pasteClipboard(); return; }
        }
        if (e.key !== 'Delete' && e.key !== 'Backspace') return;
        if (editing) return;
        if (boardCanvasView.classList.contains('hidden') || !selection.size) return;
        pushHistory();
        items = items.filter(it => !selection.has(it.id));
        selection.clear();
        renderItems();
        scheduleSave();
    });

    // --- Drag&Drop изображения на холст ---
    canvasWrap.addEventListener('dragover', (e) => { e.preventDefault(); });
    canvasWrap.addEventListener('drop', async (e) => {
        e.preventDefault();
        const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (!f || !f.type.startsWith('image/')) return;
        const buf = await f.arrayBuffer();
        const ext = '.' + (f.type.split('/')[1] || 'png');
        const url = await window.electronAPI.saveImageBuffer(new Uint8Array(buf), ext);
        if (!url) return;
        pushHistory();
        const w = screenToWorld(e.clientX, e.clientY);
        items.push({ id: crypto.randomUUID(), type: 'image', x: w.x - 160, y: w.y - 120, w: 320, h: 240, color: '#fff', text: '', src: url });
        track('board_image');
        renderItems();
        scheduleSave();
    });
        // --- ПКМ ПО ОБЪЕКТУ: МЕНЮ ПЕРСОНАЛИЗАЦИИ ---
    const ctxMenu = document.createElement('div');
    ctxMenu.className = 'board-ctx-menu';
    const ctxSwatches = (extra: string) => NOTES_COLORS.map(c => `<button data-color="${c}" style="background:${c}" title="Цвет"></button>`).join('') + extra;
    ctxMenu.innerHTML = `
        <button data-act="edit">✏️ Редактировать текст</button>
        <div class="ctx-row" data-target="color" style="display:flex;align-items:center;gap:8px;">
            <span style="font-size:11px;color:var(--text-muted);min-width:46px;">Цвет</span>
            <div class="ctx-colors" style="display:flex;flex-wrap:wrap;gap:4px;max-width:132px;">${ctxSwatches('')}</div>
        </div>
        <div class="ctx-row" data-target="stroke" style="display:none;align-items:center;gap:8px;">
            <span style="font-size:11px;color:var(--text-muted);min-width:46px;">Контур</span>
            <div class="ctx-colors" style="display:flex;flex-wrap:wrap;gap:4px;max-width:132px;">${ctxSwatches('')}</div>
        </div>
        <div class="ctx-row" data-target="fill" style="display:none;align-items:center;gap:8px;">
            <span style="font-size:11px;color:var(--text-muted);min-width:46px;">Заливка</span>
            <div class="ctx-colors" style="display:flex;flex-wrap:wrap;gap:4px;max-width:132px;">${ctxSwatches('<button data-color="transparent" style="background:linear-gradient(45deg,transparent 45%,#e74c3c 45% 55%,transparent 55%)" title="Без заливки"></button>')}</div>
        </div>
        <div class="ctx-row" data-target="strokeW" style="display:none;align-items:center;gap:8px;">
            <span style="font-size:11px;color:var(--text-muted);min-width:46px;">Толщина</span>
            <input type="range" id="ctxStrokeRange" min="1" max="20" value="3" style="flex:1;">
            <span id="ctxStrokeLabel" style="font-size:11px;min-width:20px;text-align:center;">3</span>
        </div>
        <button data-act="up-layer">⬆ Выше слой</button>
        <button data-act="down-layer">⬇ Ниже слой</button>
        <button data-act="dup">📄 Дублировать</button>
        <button data-act="del">🗑 Удалить</button>
    `;
    canvasWrap.appendChild(ctxMenu);
    const ctxRowColor = ctxMenu.querySelector('.ctx-row[data-target="color"]') as HTMLElement;
    const ctxRowStroke = ctxMenu.querySelector('.ctx-row[data-target="stroke"]') as HTMLElement;
    const ctxRowFill = ctxMenu.querySelector('.ctx-row[data-target="fill"]') as HTMLElement;
    const ctxRowStrokeW = ctxMenu.querySelector('.ctx-row[data-target="strokeW"]') as HTMLElement;
    const ctxStrokeRange = ctxMenu.querySelector('#ctxStrokeRange') as HTMLInputElement;
    const ctxStrokeLabel = ctxMenu.querySelector('#ctxStrokeLabel') as HTMLElement;
    ctxStrokeRange.addEventListener('input', () => {
        if (!ctxTarget) return;
        const it = items.find(i => i.id === ctxTarget);
        if (!it) return;
        (it as any).sw = parseInt(ctxStrokeRange.value, 10) || 3;
        ctxStrokeLabel.textContent = ctxStrokeRange.value;
        renderItems();
        scheduleSave();
    });
    const ctxEditBtn = ctxMenu.querySelector('button[data-act="edit"]') as HTMLElement;
    let ctxTarget: string | null = null;
    function hideCtx() { ctxMenu.style.display = 'none'; ctxTarget = null; }

    canvasWrap.addEventListener('contextmenu', (e) => {
        const itemEl = (e.target as HTMLElement).closest('.board-item') as HTMLElement | null;
        if (!itemEl) { hideCtx(); return; }
        e.preventDefault();
        ctxTarget = itemEl.dataset.id!;
        const it = items.find(i => i.id === ctxTarget);
        const isShape = !!it && (it.type === 'rect' || it.type === 'ellipse' || it.type === 'diamond' || it.type === 'triangle');
        const isText = !!it && (it.type === 'sticky' || it.type === 'text' || it.type === 'frame');
        const isConnector = !!it && it.type === 'connector';
        ctxRowColor.style.display = isShape ? 'none' : 'flex';
        ctxRowStroke.style.display = isShape ? 'flex' : 'none';
        ctxRowFill.style.display = isShape ? 'flex' : 'none';
        const isLineLike = !!it && (it.type === 'arrow' || it.type === 'line' || it.type === 'draw');
        ctxRowStrokeW.style.display = (isShape || isLineLike) ? 'flex' : 'none';
        if (isShape || isLineLike) {
            ctxStrokeRange.value = String((it as any).sw || 3);
            ctxStrokeLabel.textContent = String((it as any).sw || 3);
        }
        ctxEditBtn.style.display = isText ? '' : 'none';
        // Для коннектора скрываем кнопки слоёв и дублирования
        const ctxUpBtn = ctxMenu.querySelector('button[data-act="up-layer"]') as HTMLElement;
        const ctxDownBtn = ctxMenu.querySelector('button[data-act="down-layer"]') as HTMLElement;
        const ctxDupBtn = ctxMenu.querySelector('button[data-act="dup"]') as HTMLElement;
        if (ctxUpBtn) ctxUpBtn.style.display = isConnector ? 'none' : '';
        if (ctxDownBtn) ctxDownBtn.style.display = isConnector ? 'none' : '';
        if (ctxDupBtn) ctxDupBtn.style.display = isConnector ? 'none' : '';
        const rect = canvasWrap.getBoundingClientRect();
        ctxMenu.style.display = 'flex';
        ctxMenu.style.left = Math.max(8, Math.min(e.clientX - rect.left, rect.width - 190)) + 'px';
        ctxMenu.style.top = Math.max(8, Math.min(e.clientY - rect.top, rect.height - 250)) + 'px';
    });
    document.addEventListener('mousedown', (e) => {
        if (!ctxMenu.contains(e.target as Node)) hideCtx();
    });
    ctxMenu.addEventListener('click', (e) => {
        const btn = (e.target as HTMLElement).closest('button') as HTMLElement | null;
        if (!btn || !ctxTarget) return;
        const it = items.find(i => i.id === ctxTarget);
        if (!it) { hideCtx(); return; }
        const col = btn.dataset.color;
        const act = btn.dataset.act;
        if (col !== undefined) {
            pushHistory();
            const row = btn.closest('.ctx-row') as HTMLElement | null;
            const target = row ? row.dataset.target : 'color';
            if (target === 'stroke') setShapeColor(it, 'stroke', col);
            else if (target === 'fill') setShapeColor(it, 'fill', col);
            else it.color = safeColor(col, it.color);
            hideCtx();
            renderItems();
            scheduleSave();
            return;
        }
        if (act === 'up-layer' || act === 'down-layer') {
            pushHistory();
            const idx = items.indexOf(it);
            if (act === 'up-layer' && idx < items.length - 1) { items.splice(idx, 1); items.splice(idx + 1, 0, it); }
            else if (act === 'down-layer' && idx > 0) { items.splice(idx, 1); items.splice(idx - 1, 0, it); }
            track('board_layer');
            hideCtx();
            renderItems();
            scheduleSave();
            return;
        }
        if (act === 'edit' && (it.type === 'sticky' || it.type === 'text')) {
            hideCtx();
            renderItems();          // сначала перерисовать холст…
            startEditing(it.id);    // …потом открыть редактирование (иначе не работало)
            return;
        }
        pushHistory();
        if (act === 'dup') {
            const copy = { ...it, id: crypto.randomUUID(), x: it.x + 24, y: it.y + 24 };
            items.push(copy);
            selection = new Set([copy.id]);
        } else if (btn.dataset.act === 'del') {
            items = items.filter(i => i.id !== it.id);
            selection.clear();
        }
        hideCtx();
        renderItems();
        scheduleSave();
    });

    // --- ПУЗЫРЬ НАД ВЫДЕЛЕННЫМ ТЕКСТОМ ПРИ РЕДАКТИРОВАНИИ ---
    const bb = document.createElement('div');
    bb.className = 'selection-toolbar';
    bb.innerHTML = `
        <button data-bb-act="size-minus" title="Уменьшить размер">−</button>
        <span class="bb-size-label" style="min-width:24px;text-align:center;font-size:12px;">16</span>
        <button data-bb-act="size-plus" title="Увеличить размер">＋</button>
        <span class="st-sep"></span>
        <button data-cmd="bold" title="Жирный"><b>B</b></button>
        <button data-cmd="italic" title="Курсив"><i>I</i></button>
        <button data-cmd="underline" title="Подчёркнутый"><u>U</u></button>
        <button data-cmd="strikeThrough" title="Зачёркнутый"><s>S</s></button>
        <span class="st-sep"></span>
        <button data-cmd="justifyLeft" title="По левому краю">⇤</button>
        <button data-cmd="justifyCenter" title="По центру">⇔</button>
        <button data-cmd="justifyRight" title="По правому краю">⇥</button>
        <span class="st-sep"></span>
        <button data-bb-act="valign-top" title="Текст сверху">⤒</button>
        <button data-bb-act="valign-mid" title="Текст по центру">⇕</button>
        <button data-bb-act="valign-bot" title="Текст снизу">⤓</button>
        <span class="st-sep"></span>
        <button data-cmd="insertUnorderedList" title="Список с точкой">•</button>
        <button data-bb-act="check" title="Список с галочками">☑</button>
        <span class="st-sep"></span>
        <button data-cmd="removeFormat" title="Очистить стиль">🚫</button>
        <span class="st-sep"></span>
        <span class="ctx-colors bb-colors">${NOTES_COLORS.map(c => `<button data-bb-color="${c}" style="background:${c}" title="Цвет текста"></button>`).join('')}</span>
    `;
    document.body.appendChild(bb);
    bb.addEventListener('mousedown', (e) => e.preventDefault());
    let bbHost: HTMLElement | null = null;

    const bbSizeLabel = bb.querySelector('.bb-size-label') as HTMLElement;
    let bbCurrentSize = 16;

    function bbApplySize(px: number) {
        const sel = window.getSelection();
        if (!sel || !sel.rangeCount || !bbHost) return;
        const range = sel.getRangeAt(0);
        if (range.collapsed || !bbHost.contains(range.commonAncestorContainer)) return;
        const sp = sizedSpan(px);
        sp.appendChild(range.extractContents());
        range.insertNode(sp);
        const r = document.createRange(); r.selectNodeContents(sp);
        sel.removeAllRanges(); sel.addRange(r);
    }

    function bbShow() {
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0 || sel.isCollapsed || !bbHost) { bb.classList.remove('show'); return; }
        const range = sel.getRangeAt(0);
        if (!bbHost.contains(range.commonAncestorContainer)) { bb.classList.remove('show'); return; }
        bb.classList.add('show');
        const r = range.getBoundingClientRect();
        const tbr = bb.getBoundingClientRect();
        let top = r.top - tbr.height - 8; if (top < 8) top = r.bottom + 8;
        const left = Math.max(8, Math.min(r.left + r.width / 2 - tbr.width / 2, window.innerWidth - tbr.width - 8));
        bb.style.top = top + 'px'; bb.style.left = left + 'px';
    }
    document.addEventListener('mouseup', () => setTimeout(bbShow, 0));
    document.addEventListener('keyup', () => setTimeout(bbShow, 0));

    bb.addEventListener('click', (e) => {
        const btn = (e.target as HTMLElement).closest('button') as HTMLElement | null;
        if (!btn) return;
        const act = btn.dataset.bbAct;
        if (act && act.startsWith('size-') && bbHost) {
            bbCurrentSize = Math.max(8, Math.min(96, bbCurrentSize + (act === 'size-plus' ? 2 : -2)));
            bbSizeLabel.textContent = String(bbCurrentSize);
            bbApplySize(bbCurrentSize);
            setTimeout(bbShow, 0);
            return;
        }
        if (act === 'check' && bbHost) {
            document.execCommand('insertHTML', false, '<div class="checklist-item"><input type="checkbox"><span>Новый пункт</span></div>');
            setTimeout(bbShow, 0);
            return;
        }
        if (act && act.startsWith('valign-') && bbHost) {
            const itemEl = bbHost.closest('.board-item') as HTMLElement | null;
            const valIt = itemEl ? items.find(i => i.id === itemEl.dataset.id) : null;
            if (valIt) {
                (valIt as any).valign = act === 'valign-top' ? 'top' : act === 'valign-mid' ? 'mid' : 'bot';
                renderItems();
                scheduleSave();
            }
            return;
        }
        const bbCol = btn.dataset.bbColor;
        if (bbCol && bbHost) {
            document.execCommand('foreColor', false, bbCol);
            setTimeout(bbShow, 0);
            return;
        }
        if (!btn.dataset.cmd) return;
        document.execCommand(btn.dataset.cmd);
        setTimeout(bbShow, 0);
    });
    return {
        onTabBoard, openBoard,
        kanbanCards: () => items.filter(i => i.type === 'kcard').map(c => ({ id: c.id, title: c.text, meta: (c as any).meta || {} }))
    };
}