import type {
    FinanceAccount,
    FinanceCategory,
    FinanceCurrency,
    FinanceSettings,
    FinanceTransaction
} from '../types';

import { compactMoney, escapeHtml, parseAmountToMinor } from './finance-utils';
import { donutSVG } from './finance-charts';

export interface TableRefState {
    settings: FinanceSettings | null;
    currencies: FinanceCurrency[];
    accounts: FinanceAccount[];
    categories: FinanceCategory[];
}

export interface TableActions {
    listTransactions(params: any): Promise<any>;
    deleteTransaction(id: string): Promise<any>;
    openEdit(tx: FinanceTransaction): void;
    toast(msg: string, err?: boolean): void;
    confirm(msg: string): Promise<boolean>;
    formatMoney(minor: number, code?: string | null): string;
    formatDate(iso?: string | null): string;
    currencyByCode(code?: string | null): FinanceCurrency | undefined;
}

type Kind = 'income' | 'expense';

interface FilterState {
    categoryId: string | null;
    groupId: string | null;
    subCategoryId: string | null;
    accountId: string;
    min: string;
    max: string;
    minMinor: number | null;
    maxMinor: number | null;
    sortBy: 'date' | 'amount' | 'category';
    sortDir: 'asc' | 'desc';
    page: number;
    pageSize: number;
}

const PALETTE = ['#3b82f6', '#2ecc71', '#f1c40f', '#9b59b6', '#e67e22', '#1abc9c', '#e74c3c', '#34495e'];

function createState(): FilterState {
    return {
        categoryId: null,
        groupId: null,
        subCategoryId: null,
        accountId: '',
        min: '',
        max: '',
        minMinor: null,
        maxMinor: null,
        sortBy: 'date',
        sortDir: 'desc',
        page: 1,
        pageSize: 25
    };
}

const states: Record<Kind, FilterState> = {
    income: createState(),
    expense: createState()
};

const requestIds: Record<Kind, number> = {
    income: 0,
    expense: 0
};

export function renderFinanceTables(
    container: HTMLElement,
    kind: Kind,
    getState: () => TableRefState,
    actions: TableActions
): void {
    const st = states[kind];
    const ref = getState();
    const isIncome = kind === 'income';
    // Хардкод 'RUB' — только fallback, если базовая валюта ещё не загружена.
    // В норме она приходит из bootstrap.
    const baseCode = ref.settings?.base_currency || 'RUB';

    let currentItems: FinanceTransaction[] = [];

    const incomeCats = isIncome
        ? ref.categories.filter(c => c.kind === 'income' && !c.is_group && !c.archived)
        : [];

    const expenseGroups = !isIncome
        ? ref.categories.filter(c => c.kind === 'expense' && c.is_group && !c.archived)
        : [];

    const expenseLeaves = !isIncome
        ? ref.categories.filter(c => c.kind === 'expense' && !c.is_group && !c.archived)
        : [];

    const accounts = ref.accounts.filter(a => !a.archived);

    const typeFilterHTML = isIncome ? `
        <div class="fin-chips" id="finTypeChips">
            <button type="button" class="fin-chip" data-clear-type>Все</button>
            ${incomeCats.map(c => `
                <button type="button" class="fin-chip" data-income-cat="${escapeHtml(c.id)}">
                    ${escapeHtml(c.icon)} ${escapeHtml(c.name)}
                </button>
            `).join('')}
        </div>
    ` : `
        <select id="finGroupSelect" class="sort-select" title="Группа">
            <option value="">Все группы</option>
            ${expenseGroups.map(g => `
                <option value="${escapeHtml(g.id)}">${escapeHtml(g.icon)} ${escapeHtml(g.name)}</option>
            `).join('')}
        </select>
        <select id="finCatSelect" class="sort-select" title="Подкатегория" style="display:none;">
            <option value="">Все подкатегории</option>
        </select>
        <select id="finSubCatSelect" class="sort-select" title="Деталь" style="display:none;">
            <option value="">Все детали</option>
        </select>
    `;

    container.innerHTML = `
        <div class="fin-table-toolbar">
            ${typeFilterHTML}

            <select id="finAccountSelect" class="sort-select" title="Счёт">
                <option value="">Все счета</option>
                ${accounts.map(a => `
                    <option value="${escapeHtml(a.id)}">${escapeHtml(a.icon || '💳')} ${escapeHtml(a.name)}</option>
                `).join('')}
            </select>

            <div class="fin-range">
                <label>Больше</label>
                <input type="text" id="finMin" placeholder="0">
                <label>Меньше</label>
                <input type="text" id="finMax" placeholder="∞">
                <button type="button" class="btn-secondary" id="finRangeApply">OK</button>
            </div>

            <button type="button" class="fin-sort-btn" data-sort="date">Дата</button>
            <button type="button" class="fin-sort-btn" data-sort="amount">Сумма</button>
            <button type="button" class="fin-sort-btn" data-sort="category">Категория</button>

            <select id="finPageSize" class="sort-select" title="Строк на странице">
                <option value="10">10</option>
                <option value="25">25</option>
                <option value="50">50</option>
                <option value="100">100</option>
            </select>

            <button type="button" class="btn-secondary" id="finReset">Сброс</button>
            <div class="fin-hint" id="finHint"></div>
        </div>

        <div class="fin-table-layout">
            <div class="fin-table-main">
                <div class="fin-table-wrap">
                    <table class="fin-table">
                        <thead>
                            <tr>
                                <th>Дата</th>
                                <th>Категория</th>
                                <th>Счёт</th>
                                <th>Комментарий</th>
                                <th class="amount">Сумма</th>
                                <th></th>
                            </tr>
                        </thead>
                        <tbody id="finTbody"></tbody>
                    </table>
                </div>

                <div class="fin-pagination">
                    <button type="button" class="btn-secondary" id="finPrev">←</button>
                    <span id="finPageInfo">—</span>
                    <button type="button" class="btn-secondary" id="finNext">→</button>
                </div>

                <div class="fin-totals" id="finTotals"></div>
            </div>

            <aside class="fin-donut-panel">
                <div class="fin-donut-title">${isIncome ? 'Доходы по типам' : 'Расходы по категориям'}</div>
                <div id="finDonutBox"></div>
                <div class="fin-legend" id="finLegend"></div>
            </aside>
        </div>
    `;

    const tbody = container.querySelector('#finTbody') as HTMLElement;
    const pageInfo = container.querySelector('#finPageInfo') as HTMLElement;
    const prevBtn = container.querySelector('#finPrev') as HTMLButtonElement;
    const nextBtn = container.querySelector('#finNext') as HTMLButtonElement;
    const totals = container.querySelector('#finTotals') as HTMLElement;
    const donutBox = container.querySelector('#finDonutBox') as HTMLElement;
    const legend = container.querySelector('#finLegend') as HTMLElement;
    const hint = container.querySelector('#finHint') as HTMLElement;

    const minInput = container.querySelector('#finMin') as HTMLInputElement;
    const maxInput = container.querySelector('#finMax') as HTMLInputElement;
    const groupSelect = container.querySelector('#finGroupSelect') as HTMLSelectElement | null;
    const catSelect = container.querySelector('#finCatSelect') as HTMLSelectElement | null;
    const subCatSelect = container.querySelector('#finSubCatSelect') as HTMLSelectElement | null;
    const accountSelect = container.querySelector('#finAccountSelect') as HTMLSelectElement;
    const pageSizeSelect = container.querySelector('#finPageSize') as HTMLSelectElement;
    const chips = container.querySelector('#finTypeChips');

    function syncControls(): void {
        if (chips) {
            chips.querySelectorAll<HTMLElement>('[data-income-cat]').forEach(btn => {
                btn.classList.toggle('active', st.categoryId === btn.dataset.incomeCat);
            });

            const clearBtn = chips.querySelector('[data-clear-type]') as HTMLElement | null;
            clearBtn?.classList.toggle('active', !st.categoryId && !st.groupId);
        }

        // Синхронизация каскадных фильтров для расходов
        if (groupSelect) {
            groupSelect.value = st.groupId || '';
            updateCatSelectOptions();
            
            if (catSelect) {
                catSelect.value = st.categoryId || '';
                updateSubCatSelectOptions();
                
                if (subCatSelect) {
                    subCatSelect.value = st.subCategoryId || '';
                }
            }
        } else if (catSelect) {
            // Fallback для доходов (chips уже обработан выше)
            catSelect.value = st.groupId
                ? `g:${st.groupId}`
                : st.categoryId
                    ? `c:${st.categoryId}`
                    : '';
        }

        accountSelect.value = st.accountId;
        minInput.value = st.min;
        maxInput.value = st.max;
        pageSizeSelect.value = String(st.pageSize);

        container.querySelectorAll<HTMLElement>('.fin-sort-btn').forEach(btn => {
            const field = btn.dataset.sort;
            const active = st.sortBy === field;
            btn.classList.toggle('active', active);
            const labels: Record<string, string> = { date: 'Дата', amount: 'Сумма', category: 'Категория' };
            btn.textContent = (labels[field || ''] || field || '') + (active ? (st.sortDir === 'asc' ? ' ↑' : ' ↓') : '');
        });

        if (st.minMinor != null && st.maxMinor != null && st.minMinor > st.maxMinor) {
            hint.textContent = '⚠ «Больше» больше «Меньше» — результат будет пустым.';
        } else {
            hint.textContent = '';
        }
    }

    function updateCatSelectOptions(): void {
        if (!catSelect || !groupSelect) return;
        
        const groupId = groupSelect.value;
        if (!groupId) {
            catSelect.innerHTML = '<option value="">Все подкатегории</option>';
            catSelect.style.display = 'none';
            updateSubCatSelectOptions();
            return;
        }

        // Уровень 2: элементы с parent_id == groupId
        const level2Items = ref.categories.filter(c => 
            c.kind === 'expense' && !c.archived && c.parent_id === groupId
        );

        if (level2Items.length === 0) {
            catSelect.innerHTML = '<option value="">Нет подкатегорий</option>';
            catSelect.style.display = 'none';
            updateSubCatSelectOptions();
            return;
        }

        catSelect.innerHTML = '<option value="">Все подкатегории</option>' + 
            level2Items.map(l => `<option value="${escapeHtml(l.id)}">${escapeHtml(l.icon)} ${escapeHtml(l.name)}</option>`).join('');
        catSelect.style.display = '';
        updateSubCatSelectOptions();
    }

    function updateSubCatSelectOptions(): void {
        if (!subCatSelect || !catSelect) return;
        
        const catId = catSelect.value;
        if (!catId) {
            subCatSelect.innerHTML = '<option value="">Все детали</option>';
            subCatSelect.style.display = 'none';
            return;
        }

        const catItem = ref.categories.find(c => c.id === catId);
        // Показываем уровень 3 только если уровень 2 — группа
        if (!catItem || !catItem.is_group) {
            subCatSelect.innerHTML = '<option value="">Все детали</option>';
            subCatSelect.style.display = 'none';
            return;
        }

        // Уровень 3: элементы с parent_id == catId
        const level3Items = ref.categories.filter(c => 
            c.kind === 'expense' && !c.is_group && !c.archived && c.parent_id === catId
        );

        if (level3Items.length === 0) {
            subCatSelect.innerHTML = '<option value="">Нет деталей</option>';
            subCatSelect.style.display = 'none';
            return;
        }

        subCatSelect.innerHTML = '<option value="">Все детали</option>' + 
            level3Items.map(l => `<option value="${escapeHtml(l.id)}">${escapeHtml(l.icon)} ${escapeHtml(l.name)}</option>`).join('');
        subCatSelect.style.display = '';
    }

    function update(patch: Partial<FilterState>, resetPage = true): void {
        Object.assign(st, patch);
        if (resetPage && patch.page === undefined) st.page = 1;
        syncControls();
        void load();
    }

    function applyRange(): void {
        const minRaw = minInput.value.trim();
        const maxRaw = maxInput.value.trim();

        let minMinor: number | null = null;
        let maxMinor: number | null = null;

        if (minRaw) {
            minMinor = parseAmountToMinor(minRaw, 2);
            if (minMinor == null || minMinor < 0) {
                actions.toast('Некорректное значение «Больше»', true);
                return;
            }
        }

        if (maxRaw) {
            maxMinor = parseAmountToMinor(maxRaw, 2);
            if (maxMinor == null || maxMinor < 0) {
                actions.toast('Некорректное значение «Меньше»', true);
                return;
            }
        }

        update({
            min: minRaw,
            max: maxRaw,
            minMinor,
            maxMinor
        });
    }

    function toggleSegment(id: string): void {
        if (!id || id === 'unknown') return;

        if (isIncome) {
            update({
                categoryId: st.categoryId === id ? null : id,
                groupId: null
            });
            return;
        }

        const cat = ref.categories.find(c => c.id === id);
        if (cat && cat.is_group) {
            update({
                groupId: st.groupId === id ? null : id,
                categoryId: null
            });
        } else {
            update({
                categoryId: st.categoryId === id ? null : id,
                groupId: null
            });
        }
    }

    function rowHTML(tx: FinanceTransaction): string {
        const id = escapeHtml(tx.id);

        const catText = isIncome
            ? `${tx.category_icon || '💵'} ${tx.category_name || 'Без категории'}`
            : tx.group_name
                ? `${tx.group_icon || ''} ${tx.group_name} › ${tx.category_icon || ''} ${tx.category_name || ''}`
                : `${tx.category_icon || '💸'} ${tx.category_name || 'Без категории'}`;

        const amountOriginal = actions.formatMoney(Number(tx.amount_minor || 0), tx.currency);
        const baseEq = tx.currency !== baseCode && tx.base_amount_minor != null
            ? `<span class="fin-base-eq">≈ ${escapeHtml(actions.formatMoney(Number(tx.base_amount_minor), baseCode))}</span>`
            : '';

        const tone = isIncome ? 'pos' : 'neg';

        return `
            <tr data-tx-id="${id}">
                <td>${escapeHtml(actions.formatDate(tx.date))}</td>
                <td>${escapeHtml(catText.trim())}</td>
                <td>${escapeHtml(tx.account_name || '—')}</td>
                <td class="comment">${escapeHtml(tx.comment || '—')}</td>
                <td class="amount ${tone}">${escapeHtml(amountOriginal)}${baseEq}</td>
                <td class="actions">
                    <button type="button" class="fin-mini-btn" data-tx-edit="${id}" title="Редактировать">✏️</button>
                    <button type="button" class="fin-mini-btn danger" data-tx-del="${id}" title="Удалить">✕</button>
                </td>
            </tr>
        `;
    }

    function renderDonut(segments: any[]): void {
        const list = (Array.isArray(segments) ? segments : [])
            .map(s => ({
                id: String(s.id || 'unknown'),
                label: String(s.label || 'Без категории'),
                icon: String(s.icon || ''),
                value: Number(s.value_base_minor || 0)
            }))
            .filter(s => s.value > 0);

        const total = list.reduce((sum, s) => sum + s.value, 0);

        if (!total) {
            donutBox.innerHTML = `<div class="fin-empty sm">Нет данных для диаграммы</div>`;
            legend.innerHTML = '';
            return;
        }

        const colored = list.map((s, i) => ({
            ...s,
            color: PALETTE[i % PALETTE.length]
        }));

        const baseCur = actions.currencyByCode(baseCode);
        const centerStr = compactMoney(total, baseCur?.symbol || baseCode, baseCur?.decimals ?? 2);

        donutBox.innerHTML = donutSVG(
            colored.map(s => ({
                id: s.id,
                label: s.label,
                value: s.value,
                color: s.color
            })),
            centerStr,
            isIncome ? 'доходы' : 'расходы'
        );

        legend.innerHTML = colored.map(s => {
            const percent = Math.round((s.value / total) * 100);
            const active = isIncome
                ? st.categoryId === s.id
                : (st.groupId === s.id || st.categoryId === s.id);

            return `
                <button type="button" class="fin-legend-item ${active ? 'active' : ''}" data-seg-id="${escapeHtml(s.id)}">
                    <span class="fin-legend-dot" style="background:${escapeHtml(s.color)}"></span>
                    <span class="fin-legend-label">${escapeHtml(s.icon)} ${escapeHtml(s.label)}</span>
                    <span class="fin-legend-value">${escapeHtml(actions.formatMoney(s.value, baseCode))} · ${percent}%</span>
                </button>
            `;
        }).join('');
    }

    function paint(res: any): void {
        const items: FinanceTransaction[] = Array.isArray(res.items) ? res.items : [];
        currentItems = items;

        const total = Number(res.total || 0);
        const pageSize = Number(res.pageSize || st.pageSize);
        const pages = Math.max(1, Math.ceil(total / pageSize));

        if (st.page > pages) {
            st.page = pages;
            syncControls();
            void load();
            return;
        }

        if (!items.length) {
            tbody.innerHTML = `<tr><td colspan="6" class="fin-empty">Нет операций по текущим фильтрам.</td></tr>`;
        } else {
            tbody.innerHTML = items.map(rowHTML).join('');
        }

        pageInfo.textContent = `Стр. ${st.page} из ${pages} · всего ${total}`;
        prevBtn.disabled = st.page <= 1;
        nextBtn.disabled = st.page >= pages;

        const filtersActive = Boolean(
            st.categoryId ||
            st.groupId ||
            st.accountId ||
            st.minMinor != null ||
            st.maxMinor != null
        );

        totals.innerHTML = `
            <span>За месяц: <b>${escapeHtml(actions.formatMoney(Number(res.month_total_minor || 0), baseCode))}</b></span>
            <span>За год: <b>${escapeHtml(actions.formatMoney(Number(res.year_total_minor || 0), baseCode))}</b></span>
            ${filtersActive ? `<span>По фильтрам: <b>${escapeHtml(actions.formatMoney(Number(res.filtered_total_minor || 0), baseCode))}</b></span>` : ''}
        `;

        renderDonut(Array.isArray(res.segments) ? res.segments : []);
    }

    async function load(): Promise<void> {
        const rid = ++requestIds[kind];

        tbody.innerHTML = `<tr><td colspan="6" class="fin-empty">Загрузка…</td></tr>`;

        try {
            const res = await actions.listTransactions({
                type: kind,
                categoryId: st.categoryId || undefined,
                groupId: st.groupId || undefined,
                accountId: st.accountId || undefined,
                minBaseMinor: st.minMinor ?? undefined,
                maxBaseMinor: st.maxMinor ?? undefined,
                sortBy: st.sortBy,
                sortDir: st.sortDir,
                page: st.page,
                pageSize: st.pageSize
            });

            if (rid !== requestIds[kind]) return;
            if (!res || !res.ok) throw new Error((res && res.error) || 'list');

            paint(res);
        } catch (err) {
            if (rid !== requestIds[kind]) return;
            tbody.innerHTML = `<tr><td colspan="6" class="fin-empty">Ошибка загрузки: ${escapeHtml(String(err))}</td></tr>`;
        }
    }

    // --- события ---

    if (chips) {
        chips.addEventListener('click', (e) => {
            const target = e.target as HTMLElement;

            if (target.closest('[data-clear-type]')) {
                update({ categoryId: null, groupId: null, subCategoryId: null });
                return;
            }

            const btn = target.closest('[data-income-cat]') as HTMLElement | null;
            if (btn && btn.dataset.incomeCat) {
                const id = btn.dataset.incomeCat;
                update({
                    categoryId: st.categoryId === id ? null : id,
                    groupId: null,
                    subCategoryId: null
                });
            }
        });
    }

    // Каскадный фильтр для расходов: группа → подкатегория → деталь
    groupSelect?.addEventListener('change', () => {
        const groupId = groupSelect.value || null;
        update({ 
            groupId, 
            categoryId: null, 
            subCategoryId: null 
        });
    });

    catSelect?.addEventListener('change', () => {
        const catId = catSelect.value || null;
        update({ 
            categoryId: catId, 
            subCategoryId: null 
        });
    });

    subCatSelect?.addEventListener('change', () => {
        const subCatId = subCatSelect.value || null;
        update({ subCategoryId: subCatId });
    });

    accountSelect.addEventListener('change', () => {
        update({ accountId: accountSelect.value });
    });

    container.querySelector('#finRangeApply')?.addEventListener('click', applyRange);

    minInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            applyRange();
        }
    });

    maxInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            applyRange();
        }
    });

    container.querySelectorAll<HTMLButtonElement>('.fin-sort-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const field = btn.dataset.sort as 'date' | 'amount' | 'category' | undefined;
            if (!field) return;

            if (st.sortBy === field) {
                update({ sortDir: st.sortDir === 'asc' ? 'desc' : 'asc' });
            } else {
                update({ sortBy: field, sortDir: 'desc' });
            }
        });
    });

    pageSizeSelect.addEventListener('change', () => {
        update({ pageSize: parseInt(pageSizeSelect.value, 10) || 25 });
    });

    container.querySelector('#finReset')?.addEventListener('click', () => {
        Object.assign(st, createState());
        syncControls();
        void load();
    });

    prevBtn.addEventListener('click', () => {
        if (st.page > 1) update({ page: st.page - 1 }, false);
    });

    nextBtn.addEventListener('click', () => {
        update({ page: st.page + 1 }, false);
    });

    tbody.addEventListener('click', async (e) => {
        const target = e.target as Element;

        const del = target.closest('[data-tx-del]') as HTMLElement | null;
        if (del) {
            e.stopPropagation();
            const id = del.dataset.txDel || '';
            if (!id) return;

            if (!(await actions.confirm('Удалить эту операцию?'))) return;

            try {
                const res = await actions.deleteTransaction(id);
                if (!res || !res.ok) throw new Error((res && res.error) || 'delete');
                actions.toast('Операция удалена ✅');
                await load();
            } catch (err) {
                actions.toast('Не удалось удалить операцию: ' + String(err), true);
            }
            return;
        }

        const edit = target.closest('[data-tx-edit]') as HTMLElement | null;
        const row = target.closest('[data-tx-id]') as HTMLElement | null;
        const id = edit?.dataset.txEdit || row?.dataset.txId || '';

        if (!id) return;

        const tx = currentItems.find(t => t.id === id);
        if (tx) actions.openEdit(tx);
    });

    donutBox.addEventListener('click', (e) => {
        const seg = (e.target as Element).closest('[data-donut-id]') as Element | null;
        if (!seg) return;
        toggleSegment(seg.getAttribute('data-donut-id') || '');
    });

    legend.addEventListener('click', (e) => {
        const btn = (e.target as HTMLElement).closest('[data-seg-id]') as HTMLElement | null;
        if (!btn) return;
        toggleSegment(btn.dataset.segId || '');
    });

    syncControls();
    void load();
}