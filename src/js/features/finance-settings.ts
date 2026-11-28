import { buildIconPicker } from '../utils';
import type {
    FinanceAccount,
    FinanceCategory,
    FinanceCurrency,
    FinanceSettings
} from '../types';
import { amountToInputString, escapeHtml, parseAmountToMinor } from './finance-utils';
declare global {
    interface Window {
        __finFmt?: (minor: number, code?: string | null) => string;
    }
}

export interface SettingsState {
    settings: FinanceSettings | null;
    currencies: FinanceCurrency[];
    accounts: FinanceAccount[];
    categories: FinanceCategory[];
}

export interface SettingsActions {
    createAccount(data: any): Promise<any>;
    updateAccount(data: any): Promise<any>;
    deleteAccount(id: string): Promise<any>;
    createCategory(data: any): Promise<any>;
    updateCategory(data: any): Promise<any>;
    deleteCategory(id: string): Promise<any>;
    setBaseCurrency(code: string): Promise<any>;
    setCurrencyRate(code: string, rate: number | null): Promise<any>;
    onChanged(): Promise<void>;
    toast(msg: string, err?: boolean): void;
    confirm(msg: string): Promise<boolean>;
    formatMoney(minor: number, code?: string | null): string;
    currencyByCode(code?: string | null): FinanceCurrency | undefined;
}

type SubTab = 'accounts' | 'categories' | 'currencies';
type CatKind = 'income' | 'expense' | 'transfer';

// сохраняем позицию между перерисовками (onChanged перерисовывает всю вкладку)
let lastSub: SubTab = 'accounts';
let lastCatKind: CatKind = 'expense';
let showArchivedAccounts = false;
let showArchivedCats = false;
let collapsedGroups = new Set<string>();

const ACCOUNT_TYPES: Array<[string, string]> = [
    ['cash', 'Наличные'],
    ['card', 'Карта'],
    ['savings', 'Вклад'],
    ['broker', 'Брокерский'],
    ['crypto', 'Крипто'],
    ['other', 'Другое']
];
const KIND_LABEL: Record<CatKind, string> = { income: 'Доходы', expense: 'Расходы', transfer: 'Переводы' };

let overlay: HTMLElement | null = null;
let escBound = false;
let modalController: AbortController | null = null;

function bindEsc(): void {
    if (escBound) return;
    escBound = true;
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && overlay) closeModal();
    });
}

function ensureOverlay(signal: AbortSignal): HTMLElement {
    if (overlay && document.body.contains(overlay)) overlay.remove();
    overlay = document.createElement('div');
    overlay.className = 'fin-modal-overlay';
    overlay.addEventListener('mousedown', (e) => {
        if (e.target === overlay) closeModal();
    }, { signal });
    document.body.appendChild(overlay);
    bindEsc();
    return overlay;
}

function closeModal(): void {
    if (modalController) {
        modalController.abort();
        modalController = null;
    }
    if (overlay) {
        overlay.remove();   // убираем оболочку целиком: не остаётся размытого блокирующего слоя
        overlay = null;
    }
}

function fieldHTML(label: string, inner: string): string {
    return `<div class="fin-field"><label>${escapeHtml(label)}</label>${inner}</div>`;
}

// ============================ СЧЕТА ============================
function accountsHTML(st: SettingsState): string {
    const list = st.accounts.filter(a => showArchivedAccounts ? true : !a.archived);
    const cards = list.length ? list.map(a => {
        const cur = st.currencies.find(c => c.code === a.currency);
        const bal = Number(a.balance_minor || 0);
        const typeLabel = (ACCOUNT_TYPES.find(t => t[0] === a.type) || ['', a.type])[1];
        return `
            <div class="fin-ref-card ${a.archived ? 'archived' : ''}" data-acc-id="${escapeHtml(a.id)}">
                <span class="fin-ref-icon">${escapeHtml(a.icon || '💳')}</span>
                <div class="fin-ref-main">
                    <div class="fin-ref-title">${escapeHtml(a.name)} ${a.archived ? '<span class="fin-arch-tag">архив</span>' : ''}</div>
                    <div class="fin-ref-sub">${escapeHtml(typeLabel)} · ${escapeHtml(cur?.symbol || a.currency)}</div>
                </div>
                <div class="fin-ref-amount">${escapeHtml(window.__finFmt?.(bal, a.currency) ?? '')}</div>
                <div class="fin-ref-actions">
                    ${a.archived
                        ? `<button type="button" class="fin-mini-btn" data-acc-restore="${escapeHtml(a.id)}" title="Восстановить">♻</button>`
                        : `<button type="button" class="fin-mini-btn" data-acc-edit="${escapeHtml(a.id)}" title="Редактировать">✏️</button>
                           <button type="button" class="fin-mini-btn danger" data-acc-del="${escapeHtml(a.id)}" title="Удалить / архивировать">🗑</button>`}
                </div>
            </div>`;
    }).join('') : `<div class="fin-empty">Счетов пока нет. Добавьте первый.</div>`;

    return `
        <div class="fin-sec-head">
            <h4>Счета</h4>
            <div class="fin-sec-tools">
                <label class="fin-check"><input type="checkbox" id="finShowArchAcc" ${showArchivedAccounts ? 'checked' : ''}> Показывать архивные</label>
                <button type="button" class="btn-primary" data-acc-add>+ Добавить счёт</button>
            </div>
        </div>
        <div class="fin-ref-list">${cards}</div>`;
}

function openAccountModal(st: SettingsState, act: SettingsActions, acc?: FinanceAccount): void {
    if (modalController) modalController.abort();
    modalController = new AbortController();
    const signal = modalController.signal;
    const ov = ensureOverlay(signal);
    const isEdit = !!acc;
    const cur = acc ? act.currencyByCode(acc.currency) : act.currencyByCode(st.settings?.base_currency);
    const decimals = cur?.decimals ?? 2;

    const curOpts = st.currencies.filter(c => c.is_active).map(c =>
        `<option value="${escapeHtml(c.code)}" ${acc && acc.currency === c.code ? 'selected' : ''}>${escapeHtml(c.symbol)} ${escapeHtml(c.name)} (${escapeHtml(c.code)})</option>`
    ).join('');
    const typeOpts = ACCOUNT_TYPES.map(([v, l]) =>
        `<option value="${v}" ${acc && acc.type === v ? 'selected' : ''}>${escapeHtml(l)}</option>`
    ).join('');

    ov.innerHTML = `
        <div class="fin-modal">
            <div class="fin-modal-head"><h3>${isEdit ? 'Редактировать счёт' : 'Новый счёт'}</h3><button type="button" class="fin-modal-x" data-close>✕</button></div>
            <div class="fin-modal-body">
                ${fieldHTML('Название', `<input type="text" id="faName" maxlength="60" value="${escapeHtml(acc?.name || '')}" placeholder="Например: Основная карта">`)}
                ${fieldHTML('Тип', `<select id="faType">${typeOpts}</select>`)}
                ${fieldHTML('Валюта', `<select id="faCur">${curOpts}</select>`)}
                ${fieldHTML('Начальный остаток', `<input type="text" id="faStart" value="${acc ? amountToInputString(Number(acc.starting_balance_minor || 0), decimals) : '0'}" placeholder="0,00">`)}
                <div class="fin-field"><label>Иконка</label><div class="icon-picker" id="faIcon"></div></div>
                ${fieldHTML('Цвет', `<input type="color" id="faColor" value="${escapeHtml(acc?.color || '#3b82f6')}">`)}
                <div class="fin-modal-hint" id="faHint"></div>
            </div>
            <div class="fin-modal-foot">
                <button type="button" class="btn-secondary" data-close>Отмена</button>
                <button type="button" class="btn-primary" id="faSave">${isEdit ? 'Сохранить' : 'Создать'}</button>
            </div>
        </div>`;

    let icon = acc?.icon || '💳';
    buildIconPicker(ov.querySelector('#faIcon') as HTMLElement, icon, (i) => { icon = i; });

    const hint = ov.querySelector('#faHint') as HTMLElement;
    const checkRate = () => {
        const code = (ov.querySelector('#faCur') as HTMLSelectElement).value;
        const c = act.currencyByCode(code);
        const base = st.settings?.base_currency;
        if (code !== base && (!c || c.rate_to_base == null || Number(c.rate_to_base) <= 0)) {
            hint.textContent = `⚠ Курс ${code} не задан. Сначала укажите курс в разделе «Валюты».`;
            hint.classList.add('warn');
        } else { hint.textContent = ''; hint.classList.remove('warn'); }
    };
    (ov.querySelector('#faCur') as HTMLSelectElement).addEventListener('change', checkRate, { signal });
    checkRate();

    ov.addEventListener('click', async (e) => {
        const t = e.target as HTMLElement;
        if (t.closest('[data-close]')) { closeModal(); return; }
        if (!t.closest('#faSave')) return;

        const name = (ov.querySelector('#faName') as HTMLInputElement).value.trim();
        const type = (ov.querySelector('#faType') as HTMLSelectElement).value;
        const currency = (ov.querySelector('#faCur') as HTMLSelectElement).value;
        const startStr = (ov.querySelector('#faStart') as HTMLInputElement).value;
        const color = (ov.querySelector('#faColor') as HTMLInputElement).value;
        const c = act.currencyByCode(currency);
        const startMinor = parseAmountToMinor(startStr, c?.decimals ?? 2) ?? 0;

        if (!name) { act.toast('Введите название счёта', true); return; }
        if (!Number.isSafeInteger(startMinor)) { act.toast('Некорректный начальный остаток', true); return; }

        const payload: any = { name, type, currency, starting_balance_minor: startMinor, icon, color };
        try {
            const res = isEdit
                ? await act.updateAccount({ id: acc!.id, ...payload })
                : await act.createAccount(payload);
            if (!res || !res.ok) throw new Error(mapErr(res && res.error));
            act.toast(isEdit ? 'Счёт обновлён ✅' : 'Счёт создан ✅');
            closeModal();
            await act.onChanged();
        } catch (err) { act.toast('Ошибка: ' + String(err), true); }
    }, { signal });
}

// ============================ КАТЕГОРИИ ============================
function categoriesHTML(st: SettingsState): string {
    const all = st.categories.filter(c => showArchivedCats ? true : !c.archived);
    const groups = all.filter(c => c.is_group && c.kind === lastCatKind);
    const leaves = all.filter(c => !c.is_group && c.kind === lastCatKind);

    const orphanLeaves = leaves.filter(l => !groups.some(g => g.id === l.parent_id));

    const groupBlocks = groups.map(g => {
        const kids = leaves.filter(l => l.parent_id === g.id);
        const collapsed = collapsedGroups.has(g.id);
        const kidRows = kids.length
            ? kids.map(l => leafRow(l, g.name)).join('')
            : `<div class="fin-empty sm">Внутри пока пусто</div>`;

        return `
            <div class="fin-cat-group ${g.archived ? 'archived' : ''}" data-cat-group="${escapeHtml(g.id)}" data-group-name="${escapeHtml(g.name)}">
                <div class="fin-cat-ghead">
                    <button type="button" class="fin-cat-caret" data-cat-toggle="${escapeHtml(g.id)}" title="Свернуть/развернуть">
                        ${collapsed ? '▶' : '▼'}
                    </button>
                    <span class="fin-ref-icon">${escapeHtml(g.icon)}</span>
                    <div class="fin-ref-main">
                        <div class="fin-ref-title">${escapeHtml(g.name)} ${g.archived ? '<span class="fin-arch-tag">архив</span>' : ''}</div>
                    </div>
                    <div class="fin-ref-actions">
                        <button type="button" class="fin-mini-btn" data-cat-addleaf="${escapeHtml(g.id)}" title="Добавить подкатегорию">＋</button>
                        <button type="button" class="fin-mini-btn" data-cat-edit="${escapeHtml(g.id)}" title="Редактировать">✏️</button>
                        <button type="button" class="fin-mini-btn danger" data-cat-del="${escapeHtml(g.id)}" title="Удалить / архивировать">🗑</button>
                    </div>
                </div>
                <div class="fin-cat-kids ${collapsed ? 'collapsed' : ''}">${kidRows}</div>
            </div>`;
    }).join('');

    const orphanBlock = orphanLeaves.length ? `
        <div class="fin-cat-group" data-cat-group="orphan" data-group-name="">
            <div class="fin-cat-ghead">
                <button type="button" class="fin-cat-caret" data-cat-toggle="orphan" title="Свернуть/развернуть">
                    ${collapsedGroups.has('orphan') ? '▶' : '▼'}
                </button>
                <span class="fin-ref-icon">🗂</span>
                <div class="fin-ref-main">
                    <div class="fin-ref-title">Без группы</div>
                </div>
            </div>
            <div class="fin-cat-kids ${collapsedGroups.has('orphan') ? 'collapsed' : ''}">
                ${orphanLeaves.map(l => leafRow(l, '')).join('')}
            </div>
        </div>` : '';

    const kindTabs = (['expense', 'income', 'transfer'] as CatKind[]).map(k =>
        `<button type="button" class="fin-kind-tab ${k === lastCatKind ? 'active' : ''}" data-catkind="${k}">${KIND_LABEL[k]}</button>`
    ).join('');

    return `
        <div class="fin-sec-head">
            <h4>Категории</h4>
            <div class="fin-sec-tools">
                <label class="fin-check"><input type="checkbox" id="finShowArchCat" ${showArchivedCats ? 'checked' : ''}> Показывать архивные</label>
                <button type="button" class="btn-primary" data-cat-addgroup>+ Новая группа</button>
            </div>
        </div>
        <div class="fin-kind-tabs">${kindTabs}</div>
        <div class="fin-cat-search">
            <input type="text" id="finCatSearch" placeholder="🔍 Поиск по названию категории...">
        </div>
        <div class="fin-cat-tree">${groupBlocks || `<div class="fin-empty">Групп нет. Создайте первую.</div>`}${orphanBlock}</div>`;
}

function leafRow(l: FinanceCategory, groupName: string): string {
    return `
        <div class="fin-ref-card leaf ${l.archived ? 'archived' : ''}"
             data-cat-id="${escapeHtml(l.id)}"
             data-cat-leaf
             data-name="${escapeHtml(l.name)}"
             data-group-name="${escapeHtml(groupName)}">
            <span class="fin-ref-icon">${escapeHtml(l.icon)}</span>
            <div class="fin-ref-main">
                <div class="fin-ref-title">${escapeHtml(l.name)} ${l.archived ? '<span class="fin-arch-tag">архив</span>' : ''}</div>
            </div>
            <div class="fin-ref-actions">
                <button type="button" class="fin-mini-btn" data-cat-edit="${escapeHtml(l.id)}" title="Редактировать">✏️</button>
                <button type="button" class="fin-mini-btn danger" data-cat-del="${escapeHtml(l.id)}" title="Удалить / архивировать">🗑</button>
            </div>
        </div>`;
}

function openCategoryModal(st: SettingsState, act: SettingsActions, opts: { cat?: FinanceCategory; parentGroup?: FinanceCategory; kind?: CatKind }): void {
    if (modalController) modalController.abort();
    modalController = new AbortController();
    const signal = modalController.signal;
    const ov = ensureOverlay(signal);
    const cat = opts.cat;
    const isEdit = !!cat;
    const kind: CatKind = (cat?.kind as CatKind) || opts.parentGroup?.kind || opts.kind || 'expense';
    const isGroup = cat ? !!cat.is_group : !opts.parentGroup; // при «+ подкатегория» из группы -> лист

    const kindOpts = (['expense', 'income', 'transfer'] as CatKind[]).map(k =>
        `<option value="${k}" ${k === kind ? 'selected' : ''}>${KIND_LABEL[k]}</option>`).join('');

    ov.innerHTML = `
        <div class="fin-modal">
            <div class="fin-modal-head"><h3>${isEdit ? 'Редактировать категорию' : (isGroup ? 'Новая группа' : 'Новая подкатегория')}</h3><button type="button" class="fin-modal-x" data-close>✕</button></div>
            <div class="fin-modal-body">
                ${fieldHTML('Название', `<input type="text" id="fcName" maxlength="60" value="${escapeHtml(cat?.name || '')}" placeholder="Например: Продукты">`)}
                <div class="fin-field"><label>Иконка</label><div class="icon-picker" id="fcIcon"></div></div>
                ${fieldHTML('Тип (доход/расход/перевод)', `<select id="fcKind" ${isEdit ? '' : 'disabled'}>${kindOpts}</select>`)}
                <label class="fin-check inline"><input type="checkbox" id="fcIsGroup" ${isGroup ? 'checked' : ''} ${isEdit ? 'disabled' : ''}> Это группа (родитель для подкатегорий)</label>
                <div class="fin-field" id="fcParentWrap"><label>Родительская группа</label><select id="fcParent"></select></div>
                ${fieldHTML('Цвет (необязательно)', `<input type="color" id="fcColor" value="${escapeHtml(cat?.color || '#3b82f6')}">`)}
            </div>
            <div class="fin-modal-foot">
                <button type="button" class="btn-secondary" data-close>Отмена</button>
                <button type="button" class="btn-primary" id="fcSave">${isEdit ? 'Сохранить' : 'Создать'}</button>
            </div>
        </div>`;

    let icon = cat?.icon || (isGroup ? '📁' : '🏷️');
    buildIconPicker(ov.querySelector('#fcIcon') as HTMLElement, icon, (i) => { icon = i; });

    const parentSel = ov.querySelector('#fcParent') as HTMLSelectElement;
    const groupSel = ov.querySelector('#fcIsGroup') as HTMLInputElement;
    const kindSel = ov.querySelector('#fcKind') as HTMLSelectElement;
    const parentWrap = ov.querySelector('#fcParentWrap') as HTMLElement;

    const fillParents = () => {
        const k = kindSel.value as CatKind;
        const groups = st.categories.filter(c => c.is_group && c.kind === k && !c.archived && c.id !== cat?.id);
        parentSel.innerHTML = `<option value="">— выберите группу —</option>` + groups.map(g =>
            `<option value="${escapeHtml(g.id)}" ${cat && cat.parent_id === g.id ? 'selected' : (opts.parentGroup && opts.parentGroup.id === g.id ? 'selected' : '')}>${escapeHtml(g.icon)} ${escapeHtml(g.name)}</option>`).join('');
    };
    const syncParentVis = () => { parentWrap.style.display = groupSel.checked ? 'none' : ''; };
    fillParents(); syncParentVis();
    groupSel.addEventListener('change', syncParentVis, { signal });
    kindSel.addEventListener('change', fillParents, { signal });

    ov.addEventListener('click', async (e) => {
        const t = e.target as HTMLElement;
        if (t.closest('[data-close]')) { closeModal(); return; }
        if (!t.closest('#fcSave')) return;

        const name = (ov.querySelector('#fcName') as HTMLInputElement).value.trim();
        const k = kindSel.value as CatKind;
        const grp = groupSel.checked;
        const color = (ov.querySelector('#fcColor') as HTMLInputElement).value;
        const parent = grp ? null : parentSel.value;

        if (!name) { act.toast('Введите название', true); return; }
        if (!grp && !parent) { act.toast('Выберите родительскую группу', true); return; }

        const payload: any = { name, icon, kind: k, is_group: grp, color, parent_id: parent };
        try {
            const res = isEdit
                ? await act.updateCategory({ id: cat!.id, ...payload })
                : await act.createCategory(payload);
            if (!res || !res.ok) throw new Error(mapErr(res && res.error));
            act.toast(isEdit ? 'Категория обновлена ✅' : 'Категория создана ✅');
            closeModal();
            await act.onChanged();
        } catch (err) { act.toast('Ошибка: ' + String(err), true); }
    }, { signal });
}

// ============================ ВАЛЮТЫ ============================
function currenciesHTML(st: SettingsState): string {
    const base = st.settings?.base_currency || 'RUB';
    const baseOpts = st.currencies.filter(c => c.is_active).map(c =>
        `<option value="${escapeHtml(c.code)}" ${c.code === base ? 'selected' : ''}>${escapeHtml(c.symbol)} ${escapeHtml(c.name)} (${escapeHtml(c.code)})</option>`).join('');

    const rows = st.currencies.map(c => {
        const isBase = c.code === base;
        const rateVal = isBase ? '1' : (c.rate_to_base != null ? String(c.rate_to_base) : '');
        return `
            <div class="fin-cur-row" data-cur="${escapeHtml(c.code)}">
                <span class="fin-cur-sym">${escapeHtml(c.symbol)}</span>
                <div class="fin-cur-main"><div class="fin-ref-title">${escapeHtml(c.name)}</div><div class="fin-ref-sub">${escapeHtml(c.code)}${isBase ? ' · базовая' : ''}</div></div>
                <input type="text" class="fin-cur-rate" data-currate="${escapeHtml(c.code)}" value="${escapeHtml(rateVal)}" ${isBase ? 'readonly' : ''} placeholder="курс к ${escapeHtml(base)}">
                ${isBase ? '' : `<button type="button" class="fin-mini-btn" data-cursave="${escapeHtml(c.code)}" title="Сохранить курс">💾</button>`}
            </div>`;
    }).join('');

    return `
        <div class="fin-sec-head"><h4>Валюты и курсы</h4></div>
        <div class="fin-cur-base">
            <label>Базовая валюта (в ней считаются итоги, бюджеты и диаграммы)</label>
            <select id="finBaseCur">${baseOpts}</select>
        </div>
        <div class="fin-cur-list">${rows}</div>
        <div class="fin-modal-hint">Курсы задаются вручную: сколько единиц базовой валюты стоит 1 единица этой валюты. Например, если база ₽, а курс USD = 92, то $1 = 92 ₽. После смены курса история операций пересчитывается автоматически.</div>`;
}

// ============================ ХЕЛПЕР ОШИБОК ============================
function mapErr(code?: string): string {
    const m: Record<string, string> = {
        name: 'введите название', type: 'некорректный тип', currency: 'неизвестная валюта',
        rate: 'не задан курс валюты', starting: 'некорректный остаток', account: 'счёт не найден',
        currency_locked: 'у счёта есть операции — валюту менять нельзя',
        kind: 'некорректный вид категории', parent: 'родительская группа не найдена',
        parent_kind: 'группа другого вида', parent_required: 'выберите группу-родителя',
        has_children: 'сначала удалите/архивируйте вложенные категории',
        category: 'категория не найдена', need_rate: 'сначала задайте курс этой валюты'
    };
    return m[code || ''] || (code || 'неизвестная ошибка');
}

// ============================ ГЛАВНЫЙ РЕНДЕР ============================
export function renderFinanceSettings(
    container: HTMLElement,
    getState: () => SettingsState,
    act: SettingsActions
): void {
    // временный мост для форматирования внутри HTML-строк счетов
    (window as any).__finFmt = act.formatMoney;

    const wrap = document.createElement('div');
    wrap.className = 'fin-settings';
    container.replaceChildren(wrap);

    const tabs: SubTab[] = ['accounts', 'categories', 'currencies'];
    wrap.innerHTML = `
        <div class="fin-settings-tabs">
            ${tabs.map((v) => {
                const label = v === 'accounts' ? '💳 Счета' : v === 'categories' ? '🏷️ Категории' : '💱 Валюты';
                return `<button type="button" class="fin-settings-tab ${v === lastSub ? 'active' : ''}" data-sub="${v}">${label}</button>`;
            }).join('')}
        </div>
        <div class="fin-settings-content"></div>`;

    const content = wrap.querySelector('.fin-settings-content') as HTMLElement;

    function applyCatFilter(): void {
        const input = content.querySelector('#finCatSearch') as HTMLInputElement | null;
        const q = (input?.value || '').trim().toLowerCase();

        const groupEls = Array.from(content.querySelectorAll<HTMLElement>('[data-cat-group]'));

        groupEls.forEach(groupEl => {
            const groupName = (groupEl.dataset.groupName || '').toLowerCase();
            const kids = groupEl.querySelector<HTMLElement>('[data-cat-kids]');
            const leafEls = kids ? Array.from(kids.querySelectorAll<HTMLElement>('[data-cat-leaf]')) : [];

            const groupMatch = !q || groupName.includes(q);
            let anyLeafMatch = false;

            leafEls.forEach(leafEl => {
                const leafName = (leafEl.dataset.name || '').toLowerCase();
                const leafGroup = (leafEl.dataset.groupName || '').toLowerCase();
                const match = !q || groupMatch || leafName.includes(q) || leafGroup.includes(q);

                leafEl.style.display = match ? '' : 'none';
                if (match && q) anyLeafMatch = true;
            });

            const visible = !q || groupMatch || anyLeafMatch;
            groupEl.style.display = visible ? '' : 'none';

            if (kids) {
                const id = groupEl.dataset.catGroup || '';
                const caret = groupEl.querySelector<HTMLElement>('[data-cat-toggle]');

                if (q) {
                    kids.classList.remove('collapsed');
                    if (caret) caret.textContent = '▼';
                } else {
                    const collapsed = collapsedGroups.has(id);
                    kids.classList.toggle('collapsed', collapsed);
                    if (caret) caret.textContent = collapsed ? '▶' : '▼';
                }
            }
        });
    }

    const paint = () => {
        const st = getState();

        if (lastSub === 'accounts') {
            content.innerHTML = accountsHTML(st);
        } else if (lastSub === 'categories') {
            content.innerHTML = categoriesHTML(st);
            applyCatFilter();
        } else {
            content.innerHTML = currenciesHTML(st);
        }
    };

    wrap.querySelector('.fin-settings-tabs')!.addEventListener('click', (e) => {
        const b = (e.target as HTMLElement).closest('[data-sub]') as HTMLElement | null;
        if (!b) return;
        lastSub = b.dataset.sub as SubTab;
        wrap.querySelectorAll('.fin-settings-tab').forEach(t => t.classList.toggle('active', (t as HTMLElement).dataset.sub === lastSub));
        paint();
    });

    content.addEventListener('click', async (e) => {
        const t = e.target as HTMLElement;
        const st = getState();

        const closestAttr = (attr: string) => t.closest(`[${attr}]`) as HTMLElement | null;

        // --- счета ---
        if (t.closest('[data-acc-add]')) { openAccountModal(st, act); return; }
        const accEdit = closestAttr('data-acc-edit');
        if (accEdit) { const a = st.accounts.find(x => x.id === accEdit.dataset.accEdit); if (a) openAccountModal(st, act, a); return; }
        const accDel = closestAttr('data-acc-del');
        if (accDel) {
            if (!(await act.confirm('Удалить счёт? Если по нему есть операции — он будет архивирован.'))) return;
            try {
                const res = await act.deleteAccount(accDel.dataset.accDel!);
                if (!res || !res.ok) throw new Error(mapErr(res && res.error));
                act.toast(res.archived ? 'Счёт архивирован (по нему есть операции) ✅' : 'Счёт удалён ✅');
                await act.onChanged();
            } catch (err) { act.toast('Ошибка: ' + String(err), true); }
            return;
        }
        const accRest = closestAttr('data-acc-restore');
        if (accRest) {
            try {
                const res = await act.updateAccount({ id: accRest.dataset.accRestore!, archived: false });
                if (!res || !res.ok) throw new Error(mapErr(res && res.error));
                act.toast('Счёт восстановлен ✅'); await act.onChanged();
            } catch (err) { act.toast('Ошибка: ' + String(err), true); }
            return;
        }

        // --- категории ---
        const catToggle = t.closest('[data-cat-toggle]') as HTMLElement | null;
        if (catToggle) {
            const groupEl = catToggle.closest('[data-cat-group]') as HTMLElement | null;
            const kids = groupEl?.querySelector('[data-cat-kids]') as HTMLElement | null;

            if (groupEl && kids) {
                const id = groupEl.dataset.catGroup || '';

                if (collapsedGroups.has(id)) collapsedGroups.delete(id);
                else collapsedGroups.add(id);

                const collapsed = collapsedGroups.has(id);
                kids.classList.toggle('collapsed', collapsed);
                catToggle.textContent = collapsed ? '▶' : '▼';
            }

            return;
        }

        if (t.closest('[data-cat-addgroup]')) { openCategoryModal(st, act, { kind: lastCatKind }); return; }
        const addLeaf = closestAttr('data-cat-addleaf');
        if (addLeaf) { const g = st.categories.find(x => x.id === addLeaf.dataset.catAddleaf); if (g) openCategoryModal(st, act, { parentGroup: g }); return; }
        const catEdit = closestAttr('data-cat-edit');
        if (catEdit) { const c = st.categories.find(x => x.id === catEdit.dataset.catEdit); if (c) openCategoryModal(st, act, { cat: c }); return; }
        const catDel = closestAttr('data-cat-del');
        if (catDel) {
            if (!(await act.confirm('Удалить категорию? Если по ней есть операции — она будет архивирована.'))) return;
            try {
                const res = await act.deleteCategory(catDel.dataset.catDel!);
                if (!res || !res.ok) throw new Error(mapErr(res && res.error));
                act.toast(res.archived ? 'Категория архивирована (по ней есть операции) ✅' : 'Категория удалена ✅');
                await act.onChanged();
            } catch (err) { act.toast('Ошибка: ' + String(err), true); }
            return;
        }
        const kindTab = closestAttr('data-catkind');
        if (kindTab) { lastCatKind = kindTab.dataset.catkind as CatKind; paint(); return; }

        // --- валюты ---
        const curSave = closestAttr('data-cursave');
        if (curSave) {
            const code = curSave.dataset.cursave!;
            const input = content.querySelector(`[data-currate="${code}"]`) as HTMLInputElement | null;
            const raw = (input?.value || '').trim().replace(',', '.');
            const rate = Number(raw);
            if (!raw || !Number.isFinite(rate) || rate <= 0) { act.toast('Введите корректный курс (> 0)', true); return; }
            try {
                const res = await act.setCurrencyRate(code, rate);
                if (!res || !res.ok) throw new Error(mapErr(res && res.error));
                act.toast(`Курс ${code} сохранён, история пересчитана ✅`);
                await act.onChanged();
            } catch (err) { act.toast('Ошибка: ' + String(err), true); }
            return;
        }
    });

    content.addEventListener('change', async (e) => {
        const t = e.target as HTMLElement;
        const st = getState();

        if (t.id === 'finShowArchAcc') { showArchivedAccounts = (t as HTMLInputElement).checked; paint(); return; }
        if (t.id === 'finShowArchCat') { showArchivedCats = (t as HTMLInputElement).checked; paint(); return; }

        if (t.id === 'finBaseCur') {
            const code = (t as HTMLSelectElement).value;
            try {
                const res = await act.setBaseCurrency(code);
                if (!res || !res.ok) throw new Error(mapErr(res && res.error));
                act.toast(`Базовая валюта: ${code}. История пересчитана ✅`);
                await act.onChanged();
            } catch (err) {
                act.toast('Ошибка: ' + String(err), true);
                paint(); // откат селекта
            }
        }
    });

    content.addEventListener('input', (e) => {
        const target = e.target as HTMLElement;
        if (target.id === 'finCatSearch') applyCatFilter();
    });

    paint();
}