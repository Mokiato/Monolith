import type {
    FinanceBudget,
    FinanceCategory,
    FinanceCurrency,
    FinanceSettings
} from '../types';

import { amountToInputString, escapeHtml, parseAmountToMinor } from './finance-utils';

export interface BudgetRefState {
    settings: FinanceSettings | null;
    currencies: FinanceCurrency[];
    categories: FinanceCategory[];
}

export interface BudgetActions {
    listBudgets(params: any): Promise<any>;
    createBudget(data: any): Promise<any>;
    updateBudget(data: any): Promise<any>;
    deleteBudget(id: string): Promise<any>;
    copyBudget(id: string): Promise<any>;
    toast(msg: string, err?: boolean): void;
    confirm(msg: string): Promise<boolean>;
    formatMoney(minor: number, code?: string | null): string;
    currencyByCode(code?: string | null): FinanceCurrency | undefined;
}

type PeriodType = 'week' | 'month' | 'quarter' | 'half' | 'year';

interface BudgetItem extends FinanceBudget {
    spent_minor: number;
    remaining_minor: number;
    percent: number;
}

let currentPeriod: PeriodType = 'month';
let lastResult: any = null;
let overlay: HTMLElement | null = null;
let escBound = false;
let modalController: AbortController | null = null;

const PERIODS: Array<{ id: PeriodType; label: string }> = [
    { id: 'week', label: 'Неделя' },
    { id: 'month', label: 'Месяц' },
    { id: 'quarter', label: 'Квартал' },
    { id: 'half', label: 'Полгода' },
    { id: 'year', label: 'Год' }
];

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
    overlay.id = 'finBudgetModalOverlay';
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
        overlay.remove();
        overlay = null;
    }
}

function fieldHTML(label: string, inner: string): string {
    return `<div class="fin-field"><label>${escapeHtml(label)}</label>${inner}</div>`;
}

function progressClass(percent: number): string {
    if (percent > 100) return 'over';
    if (percent >= 80) return 'warn';
    return 'ok';
}

function periodLabel(): string {
    if (lastResult && lastResult.period_type === currentPeriod) {
        return String(lastResult.period_label || '');
    }

    const p = PERIODS.find(x => x.id === currentPeriod);
    return p ? p.label : 'Период';
}

function categoryLabel(item: BudgetItem, categories: FinanceCategory[]): string {
    const cat = categories.find(c => c.id === item.category_id);

    if (!cat) {
        return item.category_name || 'Удалённая категория';
    }

    if (cat.is_group) {
        return `${cat.icon} ${cat.name}`;
    }

    const parent = categories.find(c => c.id === cat.parent_id);
    if (parent) {
        return `${parent.icon} ${parent.name} › ${cat.icon} ${cat.name}`;
    }

    return `${cat.icon} ${cat.name}`;
}

function formatError(code?: string): string {
    const map: Record<string, string> = {
        exists: 'бюджет на эту категорию и период уже существует',
        category: 'категория не найдена или архивирована',
        limit: 'некорректный лимит',
        kind: 'бюджет можно привязать только к расходам',
        budget: 'бюджет не найден',
        period: 'некорректный период'
    };

    return map[code || ''] || (code || 'неизвестная ошибка');
}

function overallHTML(res: any, actions: BudgetActions): string {
    const items: BudgetItem[] = Array.isArray(res.items) ? res.items : [];

    if (!items.length) {
        return `
            <div class="fin-budget-empty">
                <div>Бюджетов на этот период пока нет.</div>
                <button type="button" class="btn-primary" data-budget-add>+ Создать первый бюджет</button>
            </div>
        `;
    }

    const spent = Number(res.overall_spent_minor || 0);
    const limit = Number(res.overall_limit_minor || 0);
    const remaining = Number(res.overall_remaining_minor || 0);
    const percent = Number(res.overall_percent || 0);
    const cls = progressClass(percent);

    return `
        <div class="fin-budget-overall">
            <div class="fin-budget-overall-head">
                <div>
                    <div class="fin-budget-period">${escapeHtml(res.period_label || periodLabel())}</div>
                    <div class="fin-budget-overall-title">Общий бюджет</div>
                </div>

                <div class="fin-budget-overall-sums">
                    <span>
                        Потрачено <b>${escapeHtml(actions.formatMoney(spent, res.base_currency))}</b>
                        из <b>${escapeHtml(actions.formatMoney(limit, res.base_currency))}</b>
                    </span>
                    <span class="${remaining < 0 ? 'neg' : 'pos'}">
                        ${remaining >= 0 ? 'Остаток' : 'Перерасход'}
                        ${escapeHtml(actions.formatMoney(Math.abs(remaining), res.base_currency))}
                    </span>
                </div>
            </div>

            <div class="fin-budget-bigbar ${cls}">
                <div class="fin-budget-bigbar-fill" style="width:${Math.min(100, percent)}%"></div>
                <span class="fin-budget-bigbar-pct">${percent}%</span>
            </div>

            ${res.has_nested_excluded ? `
                <div class="fin-budget-note">
                    ℹ Общий итог не учитывает вложенные бюджеты, чтобы одни и те же траты не считались дважды.
                </div>
            ` : ''}
        </div>
    `;
}

function listHTML(res: any, categories: FinanceCategory[], actions: BudgetActions): string {
    const items: BudgetItem[] = Array.isArray(res.items) ? res.items : [];

    if (!items.length) {
        return `<div class="fin-budget-empty sm">Нет бюджетов за этот период.</div>`;
    }

    const rows = items.map(i => {
        const percent = Number(i.percent || 0);
        const remaining = Number(i.remaining_minor || 0);
        const cls = progressClass(percent);

        return `
            <tr data-budget-id="${escapeHtml(i.id)}" class="${Number(i.category_is_group) === 1 ? 'group' : ''}">
                <td>${escapeHtml(categoryLabel(i, categories))}</td>
                <td class="num">${escapeHtml(actions.formatMoney(Number(i.limit_minor || 0), res.base_currency))}</td>
                <td class="num">${escapeHtml(actions.formatMoney(Number(i.spent_minor || 0), res.base_currency))}</td>
                <td class="num ${remaining < 0 ? 'neg' : 'pos'}">${escapeHtml(actions.formatMoney(remaining, res.base_currency))}</td>
                <td class="prog">
                    <div class="fin-mini-bar ${cls}">
                        <div class="fin-mini-bar-fill" style="width:${Math.min(100, percent)}%"></div>
                        <span>${percent}%</span>
                    </div>
                </td>
                <td class="actions">
                    <button type="button" class="fin-mini-btn" data-budget-edit="${escapeHtml(i.id)}" title="Редактировать">✏️</button>
                    <button type="button" class="fin-mini-btn" data-budget-copy="${escapeHtml(i.id)}" title="Скопировать на следующий период">⧉</button>
                    <button type="button" class="fin-mini-btn danger" data-budget-del="${escapeHtml(i.id)}" title="Удалить">🗑</button>
                </td>
            </tr>
        `;
    }).join('');

    return `
        <div class="fin-budget-table-wrap">
            <table class="fin-budget-table">
                <thead>
                    <tr>
                        <th>Категория</th>
                        <th class="num">Лимит</th>
                        <th class="num">Потрачено</th>
                        <th class="num">Остаток</th>
                        <th>Прогресс</th>
                        <th></th>
                    </tr>
                </thead>
                <tbody>${rows}</tbody>
            </table>
        </div>
    `;
}

function openBudgetModal(
    getState: () => BudgetRefState,
    actions: BudgetActions,
    reload: () => Promise<void>,
    item?: BudgetItem
): void {
    if (modalController) modalController.abort();
    modalController = new AbortController();
    const signal = modalController.signal;
    const st = getState();
    const base = st.settings?.base_currency || 'RUB';
    const cur = actions.currencyByCode(base);
    const decimals = cur?.decimals ?? 2;
    const symbol = cur?.symbol || base;

    const isEdit = !!item;
    const ov = ensureOverlay(signal);

    const expenseCats = st.categories.filter(c => c.kind === 'expense' && !c.archived);
    const groups = expenseCats.filter(c => c.is_group);
    const leaves = expenseCats.filter(c => !c.is_group);

    const selected = isEdit
        ? (Number(item!.category_is_group) === 1 ? `g:${item!.category_id}` : `c:${item!.category_id}`)
        : '';

    const options = `
        <option value="">— выберите категорию —</option>
        ${groups.map(g => `
            <option value="g:${escapeHtml(g.id)}" ${selected === `g:${g.id}` ? 'selected' : ''}>
                ${escapeHtml(g.icon)} ${escapeHtml(g.name)} (группа)
            </option>
        `).join('')}
        ${leaves.map(l => {
            const parent = groups.find(g => g.id === l.parent_id);
            return `
                <option value="c:${escapeHtml(l.id)}" ${selected === `c:${l.id}` ? 'selected' : ''}>
                    ${parent ? '— ' : ''}${escapeHtml(l.icon)} ${escapeHtml(l.name)}
                </option>
            `;
        }).join('')}
    `;

    const periodText = isEdit
        ? `${item!.period_start} — ${item!.period_end}`
        : periodLabel();

    ov.innerHTML = `
        <div class="fin-modal">
            <div class="fin-modal-head">
                <h3>${isEdit ? 'Редактировать бюджет' : 'Новый бюджет'}</h3>
                <button type="button" class="fin-modal-x" data-close>✕</button>
            </div>

            <div class="fin-modal-body">
                ${isEdit ? '' : fieldHTML('Категория', `<select id="fbCategory">${options}</select>`)}
                ${isEdit ? `
                    <div class="fin-field">
                        <label>Категория</label>
                        <div class="fin-readonly">${escapeHtml(item ? categoryLabel(item, st.categories) : '')}</div>
                    </div>
                ` : ''}

                <div class="fin-field">
                    <label>Период</label>
                    <div class="fin-readonly">${escapeHtml(periodText)}</div>
                </div>

                ${fieldHTML(
                    `Лимит (${escapeHtml(symbol)})`,
                    `<input type="text" id="fbLimit" placeholder="0,00" value="${isEdit ? escapeHtml(amountToInputString(Number(item!.limit_minor || 0), decimals)) : ''}">`
                )}

                <div class="fin-modal-hint">
                    Лимит задаётся в базовой валюте. Если бюджет назначен группе, в расход попадают все её подкатегории.
                </div>
            </div>

            <div class="fin-modal-foot">
                <button type="button" class="btn-secondary" data-close>Отмена</button>
                <button type="button" class="btn-primary" id="fbSave">${isEdit ? 'Сохранить' : 'Создать'}</button>
            </div>
        </div>
    `;

    ov.addEventListener('click', async (e) => {
        const target = e.target as HTMLElement;

        if (target.closest('[data-close]')) {
            closeModal();
            return;
        }

        if (!target.closest('#fbSave')) return;

        const limitInput = ov.querySelector('#fbLimit') as HTMLInputElement | null;
        const categorySelect = ov.querySelector('#fbCategory') as HTMLSelectElement | null;

        const limitStr = limitInput?.value || '';
        const limitMinor = parseAmountToMinor(limitStr, decimals);

        if (limitMinor == null || limitMinor <= 0) {
            actions.toast('Введите корректный лимит больше нуля', true);
            return;
        }

        try {
            let res: any;

            if (isEdit) {
                res = await actions.updateBudget({
                    id: item!.id,
                    limit_minor: limitMinor
                });
            } else {
                const catVal = categorySelect?.value || '';
                if (!catVal) {
                    actions.toast('Выберите категорию', true);
                    return;
                }

                const payload: any = {
                    category_id: catVal.slice(2),
                    period_type: currentPeriod,
                    limit_minor: limitMinor
                };

                if (lastResult && lastResult.period_type === currentPeriod) {
                    payload.period_start = lastResult.period_start;
                    payload.period_end = lastResult.period_end;
                }

                res = await actions.createBudget(payload);
            }

            if (!res || !res.ok) {
                throw new Error(formatError(res && res.error));
            }

            actions.toast(isEdit ? 'Бюджет обновлён ✅' : 'Бюджет создан ✅');
            closeModal();
            await reload();
        } catch (err) {
            actions.toast('Ошибка: ' + String(err), true);
        }
    }, { signal });
}

export function renderFinanceBudget(
    container: HTMLElement,
    getState: () => BudgetRefState,
    actions: BudgetActions
): void {
    const wrap = document.createElement('div');
    wrap.className = 'fin-budget';
    container.replaceChildren(wrap);

    wrap.innerHTML = `
        <div class="fin-budget-toolbar">
            <div class="fin-period-tabs">
                ${PERIODS.map(p => `
                    <button type="button" class="fin-period-tab ${p.id === currentPeriod ? 'active' : ''}" data-period="${p.id}">
                        ${escapeHtml(p.label)}
                    </button>
                `).join('')}
            </div>

            <button type="button" class="btn-primary" data-budget-add>+ Добавить бюджет</button>
        </div>

        <div id="finBudgetOverall"></div>
        <div id="finBudgetList"></div>
    `;

    const overallBox = wrap.querySelector('#finBudgetOverall') as HTMLElement;
    const listBox = wrap.querySelector('#finBudgetList') as HTMLElement;

    async function load(): Promise<void> {
        listBox.innerHTML = `<div class="fin-empty">Загрузка бюджетов…</div>`;

        try {
            const res = await actions.listBudgets({ period_type: currentPeriod });

            if (!res || !res.ok) {
                throw new Error(formatError(res && res.error));
            }

            lastResult = res;

            overallBox.innerHTML = overallHTML(res, actions);
            listBox.innerHTML = listHTML(res, getState().categories, actions);

            wrap.querySelectorAll<HTMLElement>('[data-period]').forEach(btn => {
                btn.classList.toggle('active', btn.dataset.period === currentPeriod);
            });
        } catch (err) {
            overallBox.innerHTML = '';
            listBox.innerHTML = `<div class="fin-empty">Ошибка загрузки: ${escapeHtml(String(err))}</div>`;
        }
    }

    wrap.addEventListener('click', async (e) => {
        const target = e.target as HTMLElement;

        const periodBtn = target.closest('[data-period]') as HTMLElement | null;
        if (periodBtn && periodBtn.dataset.period) {
            currentPeriod = periodBtn.dataset.period as PeriodType;
            await load();
            return;
        }

        if (target.closest('[data-budget-add]')) {
            openBudgetModal(getState, actions, load);
            return;
        }

        const editBtn = target.closest('[data-budget-edit]') as HTMLElement | null;
        if (editBtn && editBtn.dataset.budgetEdit) {
            const id = editBtn.dataset.budgetEdit;
            const items: BudgetItem[] = Array.isArray(lastResult?.items) ? lastResult.items : [];
            const item = items.find(i => i.id === id);

            if (item) openBudgetModal(getState, actions, load, item);
            else actions.toast('Бюджет не найден', true);

            return;
        }

        const copyBtn = target.closest('[data-budget-copy]') as HTMLElement | null;
        if (copyBtn && copyBtn.dataset.budgetCopy) {
            const id = copyBtn.dataset.budgetCopy;

            try {
                const res = await actions.copyBudget(id);
                if (!res || !res.ok) throw new Error(formatError(res && res.error));

                actions.toast(`Бюджет скопирован на период: ${res.period_label || 'следующий'} ✅`);
                await load();
            } catch (err) {
                actions.toast('Ошибка: ' + String(err), true);
            }

            return;
        }

        const delBtn = target.closest('[data-budget-del]') as HTMLElement | null;
        if (delBtn && delBtn.dataset.budgetDel) {
            const id = delBtn.dataset.budgetDel;

            if (!(await actions.confirm('Удалить этот бюджет?'))) return;

            try {
                const res = await actions.deleteBudget(id);
                if (!res || !res.ok) throw new Error(formatError(res && res.error));

                actions.toast('Бюджет удалён ✅');
                await load();
            } catch (err) {
                actions.toast('Ошибка: ' + String(err), true);
            }
        }
    });

    void load();
}