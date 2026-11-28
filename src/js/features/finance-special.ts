import type {
    FinanceAccount,
    FinanceCategory,
    FinanceCurrency,
    FinanceDebt,
    FinanceGoal,
    FinanceRecurring,
    FinanceSettings
} from '../types';

import { amountToInputString, escapeHtml, parseAmountToMinor } from './finance-utils';

export type SpecialKind = 'goal' | 'debt' | 'recurring';

export interface SpecialState {
    settings: FinanceSettings | null;
    currencies: FinanceCurrency[];
    accounts: FinanceAccount[];
    categories: FinanceCategory[];
    goals: FinanceGoal[];
    debts: FinanceDebt[];
    recurring: FinanceRecurring[];
}

export interface SpecialActions {
    createGoal(data: any): Promise<any>;
    updateGoal(data: any): Promise<any>;
    deleteGoal(id: string): Promise<any>;

    createDebt(data: any): Promise<any>;
    updateDebt(data: any): Promise<any>;
    deleteDebt(id: string): Promise<any>;

    createRecurring(data: any): Promise<any>;
    updateRecurring(data: any): Promise<any>;
    deleteRecurring(id: string): Promise<any>;

    toast(msg: string, err?: boolean): void;
    confirm(msg: string): Promise<boolean>;
    formatMoney(minor: number, code?: string | null): string;
    currencyByCode(code?: string | null): FinanceCurrency | undefined;
    reload(): Promise<void>;
}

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
    overlay.id = 'finSpecialModalOverlay';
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

function currencyOptions(state: SpecialState, selected?: string | null): string {
    const list = state.currencies.filter(c => c.is_active || c.code === selected);
    return list.map(c => `
        <option value="${escapeHtml(c.code)}" ${selected === c.code ? 'selected' : ''}>
            ${escapeHtml(c.symbol)} ${escapeHtml(c.name)} (${escapeHtml(c.code)})
        </option>
    `).join('');
}

function accountOptions(state: SpecialState, selected?: string | null): string {
    const list = state.accounts.filter(a => !a.archived || a.id === selected);
    return list.map(a => `
        <option value="${escapeHtml(a.id)}" ${selected === a.id ? 'selected' : ''}>
            ${escapeHtml(a.icon || '💳')} ${escapeHtml(a.name)}
        </option>
    `).join('');
}

function categoryOptions(state: SpecialState, kind: 'income' | 'expense', selected?: string | null): string {
    const groups = state.categories.filter(c => c.is_group && c.kind === kind && !c.archived);
    const leaves = state.categories.filter(c => !c.is_group && c.kind === kind && !c.archived);

    return `
        <option value="">— выберите категорию —</option>
        ${leaves.map(l => {
            const g = groups.find(x => x.id === l.parent_id);
            return `
                <option value="${escapeHtml(l.id)}" ${selected === l.id ? 'selected' : ''}>
                    ${g ? escapeHtml(g.icon + ' ' + g.name + ' › ') : ''}${escapeHtml(l.icon)} ${escapeHtml(l.name)}
                </option>
            `;
        }).join('')}
    `;
}

function formatError(code?: string): string {
    const map: Record<string, string> = {
        name: 'введите название',
        target: 'некорректная целевая сумма',
        saved: 'некорректная накопленная сумма',
        total: 'некорректная сумма долга',
        paid: 'некорректная выплаченная сумма',
        amount: 'некорректная сумма',
        direction: 'некорректное направление долга',
        type: 'некорректный тип платежа',
        period: 'некорректная периодичность',
        day: 'некорректный день',
        account: 'счёт не найден или архивирован',
        category: 'категория не найдена',
        category_kind: 'категория не соответствует типу',
        currency: 'неизвестная валюта',
        rate: 'не задан курс валюты',
        goal: 'цель не найдена',
        debt: 'долг не найден',
        recurring: 'платёж не найден'
    };

    return map[code || ''] || (code || 'неизвестная ошибка');
}

export function renderSpecialList(
    kind: SpecialKind,
    state: SpecialState,
    formatMoney: (minor: number, code?: string | null) => string
): string {
    const addLabel = kind === 'goal'
        ? '+ Добавить цель'
        : kind === 'debt'
            ? '+ Добавить долг'
            : '+ Добавить платёж';

    let rows = '';

    if (kind === 'goal') {
        const items = state.goals || [];
        if (!items.length) {
            rows = `<div class="fin-empty sm">Целей пока нет.</div>`;
        } else {
            rows = items.map(g => {
                const target = Number(g.target_minor || 0);
                const saved = Number(g.saved_minor || 0);
                const percent = target > 0 ? Math.round((saved / target) * 100) : 0;
                const cls = progressClass(percent);

                return `
                    <div class="fin-special-row" data-special-edit="goal:${escapeHtml(g.id)}">
                        <span class="fin-special-icon">🎯</span>
                        <div class="fin-special-main">
                            <div class="fin-special-title">${escapeHtml(g.title)}</div>
                            <div class="fin-special-sub">
                                ${escapeHtml(formatMoney(saved, g.currency))} / ${escapeHtml(formatMoney(target, g.currency))}
                                ${g.deadline ? ` · до ${escapeHtml(g.deadline)}` : ''}
                            </div>
                        </div>
                        <div class="fin-special-right">
                            <span class="fin-special-pct">${percent}%</span>
                            <div class="fin-mini-bar ${cls}">
                                <div class="fin-mini-bar-fill" style="width:${Math.min(100, percent)}%"></div>
                            </div>
                        </div>
                        <div class="fin-special-actions">
                            <button type="button" class="fin-mini-btn" data-special-edit="goal:${escapeHtml(g.id)}" title="Редактировать">✏️</button>
                            <button type="button" class="fin-mini-btn danger" data-special-del="goal:${escapeHtml(g.id)}" title="Удалить">🗑</button>
                        </div>
                    </div>
                `;
            }).join('');
        }
    }

    if (kind === 'debt') {
        const items = state.debts || [];
        if (!items.length) {
            rows = `<div class="fin-empty sm">Долгов пока нет.</div>`;
        } else {
            rows = items.map(d => {
                const total = Number(d.total_minor || 0);
                const paid = Number(d.paid_minor || 0);
                const percent = total > 0 ? Math.round((paid / total) * 100) : 0;
                const cls = progressClass(percent);
                const icon = d.direction === 'owe' ? '😰' : '🤝';
                const dir = d.direction === 'owe' ? 'Я должен' : 'Мне должны';

                return `
                    <div class="fin-special-row" data-special-edit="debt:${escapeHtml(d.id)}">
                        <span class="fin-special-icon">${icon}</span>
                        <div class="fin-special-main">
                            <div class="fin-special-title">${escapeHtml(d.title)}</div>
                            <div class="fin-special-sub">
                                ${escapeHtml(dir)} · ${escapeHtml(formatMoney(paid, d.currency))} / ${escapeHtml(formatMoney(total, d.currency))}
                                ${d.due_date ? ` · до ${escapeHtml(d.due_date)}` : ''}
                            </div>
                        </div>
                        <div class="fin-special-right">
                            <span class="fin-special-pct">${percent}%</span>
                            <div class="fin-mini-bar ${cls}">
                                <div class="fin-mini-bar-fill" style="width:${Math.min(100, percent)}%"></div>
                            </div>
                        </div>
                        <div class="fin-special-actions">
                            <button type="button" class="fin-mini-btn" data-special-edit="debt:${escapeHtml(d.id)}" title="Редактировать">✏️</button>
                            <button type="button" class="fin-mini-btn danger" data-special-del="debt:${escapeHtml(d.id)}" title="Удалить">🗑</button>
                        </div>
                    </div>
                `;
            }).join('');
        }
    }

    if (kind === 'recurring') {
        const items = state.recurring || [];
        if (!items.length) {
            rows = `<div class="fin-empty sm">Регулярных платежей пока нет.</div>`;
        } else {
            rows = items.map(r => {
                const icon = r.type === 'expense' ? '🔁' : '💰';
                const period = r.period_type === 'monthly'
                    ? `Ежемесячно, день ${r.day_of_month || '?'}`
                    : `Еженедельно, ${['Пн','Вт','Ср','Чт','Пт','Сб','Вс'][Number(r.day_of_week || 0)] || '?'}`;

                const sub = [
                    r.account_name ? `${r.account_icon || ''} ${r.account_name}` : '',
                    r.category_name ? `${r.category_icon || ''} ${r.category_name}` : '',
                    period,
                    r.next_due_date ? `следующий: ${r.next_due_date}` : ''
                ].filter(Boolean).join(' · ');

                return `
                    <div class="fin-special-row" data-special-edit="recurring:${escapeHtml(r.id)}">
                        <span class="fin-special-icon">${icon}</span>
                        <div class="fin-special-main">
                            <div class="fin-special-title">${escapeHtml(r.title)}</div>
                            <div class="fin-special-sub">${escapeHtml(sub)}</div>
                        </div>
                        <div class="fin-special-right">
                            <span class="fin-special-amount ${r.type === 'expense' ? 'neg' : 'pos'}">
                                ${r.type === 'expense' ? '−' : '+'}${escapeHtml(formatMoney(Number(r.amount_minor || 0), r.currency))}
                            </span>
                        </div>
                        <div class="fin-special-actions">
                            <button type="button" class="fin-mini-btn" data-special-edit="recurring:${escapeHtml(r.id)}" title="Редактировать">✏️</button>
                            <button type="button" class="fin-mini-btn danger" data-special-del="recurring:${escapeHtml(r.id)}" title="Удалить">🗑</button>
                        </div>
                    </div>
                `;
            }).join('');
        }
    }

    return `
        <div class="fin-special-list">
            <button type="button" class="fin-special-add" data-special-add="${kind}">${escapeHtml(addLabel)}</button>
            ${rows}
        </div>
    `;
}

export function openSpecialModal(
    kind: SpecialKind,
    getState: () => SpecialState,
    actions: SpecialActions,
    item?: FinanceGoal | FinanceDebt | FinanceRecurring
): void {
    if (modalController) modalController.abort();
    modalController = new AbortController();
    const signal = modalController.signal;
    const st = getState();
    const ov = ensureOverlay(signal);
    const isEdit = !!item;

    if (kind === 'goal') {
        const g = item as FinanceGoal | undefined;
        const currency = g?.currency || st.settings?.base_currency || 'RUB';
        const cur = actions.currencyByCode(currency);
        const decimals = cur?.decimals ?? 2;
        const symbol = cur?.symbol || currency;

        ov.innerHTML = `
            <div class="fin-modal">
                <div class="fin-modal-head">
                    <h3>${isEdit ? 'Редактировать цель' : 'Новая цель'}</h3>
                    <button type="button" class="fin-modal-x" data-close>✕</button>
                </div>
                <div class="fin-modal-body">
                    ${fieldHTML('Название', `<input type="text" id="fsTitle" maxlength="120" value="${escapeHtml(g?.title || '')}" placeholder="Например: На машину">`)}
                    ${fieldHTML('Валюта', `<select id="fsCurrency">${currencyOptions(st, currency)}</select>`)}
                    ${fieldHTML(`Целевая сумма (${escapeHtml(symbol)})`, `<input type="text" id="fsTarget" value="${g ? escapeHtml(amountToInputString(Number(g.target_minor || 0), decimals)) : ''}" placeholder="0,00">`)}
                    ${fieldHTML(`Уже накоплено (${escapeHtml(symbol)})`, `<input type="text" id="fsSaved" value="${g ? escapeHtml(amountToInputString(Number(g.saved_minor || 0), decimals)) : '0'}" placeholder="0,00">`)}
                    ${fieldHTML('Дедлайн (необязательно)', `<input type="date" id="fsDeadline" value="${escapeHtml(g?.deadline || '')}">`)}
                    ${fieldHTML('Цвет', `<input type="color" id="fsColor" value="${escapeHtml(g?.color || '#3b82f6')}">`)}
                </div>
                <div class="fin-modal-foot">
                    <button type="button" class="btn-secondary" data-close>Отмена</button>
                    <button type="button" class="btn-primary" id="fsSave">${isEdit ? 'Сохранить' : 'Создать'}</button>
                </div>
            </div>
        `;

        ov.addEventListener('click', async (e) => {
            const target = e.target as HTMLElement;
            if (target.closest('[data-close]')) { closeModal(); return; }
            if (!target.closest('#fsSave')) return;

            const title = (ov.querySelector('#fsTitle') as HTMLInputElement).value.trim();
            const curCode = (ov.querySelector('#fsCurrency') as HTMLSelectElement).value;
            const c = actions.currencyByCode(curCode);
            const dec = c?.decimals ?? 2;

            const targetMinor = parseAmountToMinor((ov.querySelector('#fsTarget') as HTMLInputElement).value, dec);
            const savedMinor = parseAmountToMinor((ov.querySelector('#fsSaved') as HTMLInputElement).value || '0', dec) ?? 0;
            const deadline = (ov.querySelector('#fsDeadline') as HTMLInputElement).value || null;
            const color = (ov.querySelector('#fsColor') as HTMLInputElement).value;

            if (!title) { actions.toast('Введите название цели', true); return; }
            if (targetMinor == null || targetMinor <= 0) { actions.toast('Введите корректную целевую сумму', true); return; }
            if (savedMinor < 0) { actions.toast('Накоплено не может быть отрицательным', true); return; }

            try {
                const payload = { title, target_minor: targetMinor, saved_minor: savedMinor, currency: curCode, deadline, color };
                const res = isEdit
                    ? await actions.updateGoal({ id: g!.id, ...payload })
                    : await actions.createGoal(payload);

                if (!res || !res.ok) throw new Error(formatError(res && res.error));
                actions.toast(isEdit ? 'Цель обновлена ✅' : 'Цель создана ✅');
                closeModal();
                await actions.reload();
            } catch (err) {
                actions.toast('Ошибка: ' + String(err), true);
            }
        }, { signal });

        return;
    }

    if (kind === 'debt') {
        const d = item as FinanceDebt | undefined;
        const currency = d?.currency || st.settings?.base_currency || 'RUB';
        const cur = actions.currencyByCode(currency);
        const decimals = cur?.decimals ?? 2;
        const symbol = cur?.symbol || currency;

        ov.innerHTML = `
            <div class="fin-modal">
                <div class="fin-modal-head">
                    <h3>${isEdit ? 'Редактировать долг' : 'Новый долг'}</h3>
                    <button type="button" class="fin-modal-x" data-close>✕</button>
                </div>
                <div class="fin-modal-body">
                    ${fieldHTML('Название', `<input type="text" id="fsTitle" maxlength="120" value="${escapeHtml(d?.title || '')}" placeholder="Например: Кредит банка">`)}
                    ${fieldHTML('Направление', `
                        <select id="fsDirection">
                            <option value="owe" ${(!d || d.direction === 'owe') ? 'selected' : ''}>Я должен</option>
                            <option value="owed" ${d && d.direction === 'owed' ? 'selected' : ''}>Мне должны</option>
                        </select>
                    `)}
                    ${fieldHTML('Валюта', `<select id="fsCurrency">${currencyOptions(st, currency)}</select>`)}
                    ${fieldHTML(`Общая сумма (${escapeHtml(symbol)})`, `<input type="text" id="fsTotal" value="${d ? escapeHtml(amountToInputString(Number(d.total_minor || 0), decimals)) : ''}" placeholder="0,00">`)}
                    ${fieldHTML(`Уже выплачено / возвращено (${escapeHtml(symbol)})`, `<input type="text" id="fsPaid" value="${d ? escapeHtml(amountToInputString(Number(d.paid_minor || 0), decimals)) : '0'}" placeholder="0,00">`)}
                    ${fieldHTML('Дедлайн (необязательно)', `<input type="date" id="fsDue" value="${escapeHtml(d?.due_date || '')}">`)}
                    ${fieldHTML('Контрагент (необязательно)', `<input type="text" id="fsCounterpart" maxlength="120" value="${escapeHtml(d?.counterpart || '')}" placeholder="Банк, друг, компания">`)}
                </div>
                <div class="fin-modal-foot">
                    <button type="button" class="btn-secondary" data-close>Отмена</button>
                    <button type="button" class="btn-primary" id="fsSave">${isEdit ? 'Сохранить' : 'Создать'}</button>
                </div>
            </div>
        `;

        ov.addEventListener('click', async (e) => {
            const target = e.target as HTMLElement;
            if (target.closest('[data-close]')) { closeModal(); return; }
            if (!target.closest('#fsSave')) return;

            const title = (ov.querySelector('#fsTitle') as HTMLInputElement).value.trim();
            const direction = (ov.querySelector('#fsDirection') as HTMLSelectElement).value as 'owe' | 'owed';
            const curCode = (ov.querySelector('#fsCurrency') as HTMLSelectElement).value;
            const c = actions.currencyByCode(curCode);
            const dec = c?.decimals ?? 2;

            const totalMinor = parseAmountToMinor((ov.querySelector('#fsTotal') as HTMLInputElement).value, dec);
            const paidMinor = parseAmountToMinor((ov.querySelector('#fsPaid') as HTMLInputElement).value || '0', dec) ?? 0;
            const dueDate = (ov.querySelector('#fsDue') as HTMLInputElement).value || null;
            const counterpart = (ov.querySelector('#fsCounterpart') as HTMLInputElement).value.trim();

            if (!title) { actions.toast('Введите название долга', true); return; }
            if (totalMinor == null || totalMinor <= 0) { actions.toast('Введите корректную сумму долга', true); return; }
            if (paidMinor < 0) { actions.toast('Выплаченная сумма не может быть отрицательной', true); return; }

            try {
                const payload = { title, direction, total_minor: totalMinor, paid_minor: paidMinor, currency: curCode, due_date: dueDate, counterpart };
                const res = isEdit
                    ? await actions.updateDebt({ id: d!.id, ...payload })
                    : await actions.createDebt(payload);

                if (!res || !res.ok) throw new Error(formatError(res && res.error));
                actions.toast(isEdit ? 'Долг обновлён ✅' : 'Долг создан ✅');
                closeModal();
                await actions.reload();
            } catch (err) {
                actions.toast('Ошибка: ' + String(err), true);
            }
        }, { signal });

        return;
    }

    // recurring
    const r = item as FinanceRecurring | undefined;
    const type = r?.type || 'expense';
    const accountId = r?.account_id || st.accounts.find(a => !a.archived)?.id || '';
    const account = st.accounts.find(a => a.id === accountId);
    const cur = actions.currencyByCode(account?.currency || st.settings?.base_currency);
    const decimals = cur?.decimals ?? 2;
    const symbol = cur?.symbol || account?.currency || st.settings?.base_currency || 'RUB';

    ov.innerHTML = `
        <div class="fin-modal">
            <div class="fin-modal-head">
                <h3>${isEdit ? 'Редактировать регулярный платёж' : 'Новый регулярный платёж'}</h3>
                <button type="button" class="fin-modal-x" data-close>✕</button>
            </div>
            <div class="fin-modal-body">
                ${fieldHTML('Название', `<input type="text" id="fsTitle" maxlength="120" value="${escapeHtml(r?.title || '')}" placeholder="Например: Подписка на сервис">`)}
                ${fieldHTML('Тип', `
                    <select id="fsType">
                        <option value="expense" ${type === 'expense' ? 'selected' : ''}>Расход</option>
                        <option value="income" ${type === 'income' ? 'selected' : ''}>Доход</option>
                    </select>
                `)}
                ${fieldHTML('Счёт', `<select id="fsAccount">${accountOptions(st, accountId)}</select>`)}
                ${fieldHTML('Категория', `<select id="fsCategory">${categoryOptions(st, type as 'income' | 'expense', r?.category_id || null)}</select>`)}
                ${fieldHTML(`Сумма (${escapeHtml(symbol)})`, `<input type="text" id="fsAmount" value="${r ? escapeHtml(amountToInputString(Number(r.amount_minor || 0), decimals)) : ''}" placeholder="0,00">`)}
                ${fieldHTML('Периодичность', `
                    <select id="fsPeriod">
                        <option value="monthly" ${(!r || r.period_type === 'monthly') ? 'selected' : ''}>Ежемесячно</option>
                        <option value="weekly" ${r && r.period_type === 'weekly' ? 'selected' : ''}>Еженедельно</option>
                    </select>
                `)}
                <div id="fsMonthlyWrap">
                    ${fieldHTML('День месяца (1–31)', `<input type="number" id="fsDayOfMonth" min="1" max="31" value="${r?.day_of_month || 1}">`)}
                </div>
                <div id="fsWeeklyWrap" style="display:none;">
                    ${fieldHTML('День недели', `
                        <select id="fsDayOfWeek">
                            ${['Пн','Вт','Ср','Чт','Пт','Сб','Вс'].map((lbl, idx) => `
                                <option value="${idx}" ${r?.day_of_week === idx ? 'selected' : ''}>${lbl}</option>
                            `).join('')}
                        </select>
                    `)}
                </div>
                ${fieldHTML('Ближайшая дата (необязательно)', `<input type="date" id="fsNextDue" value="${escapeHtml(r?.next_due_date || '')}">`)}
                <label class="fin-check inline"><input type="checkbox" id="fsActive" ${(!r || r.active) ? 'checked' : ''}> Активен</label>
            </div>
            <div class="fin-modal-foot">
                <button type="button" class="btn-secondary" data-close>Отмена</button>
                <button type="button" class="btn-primary" id="fsSave">${isEdit ? 'Сохранить' : 'Создать'}</button>
            </div>
        </div>
    `;

    const typeSel = ov.querySelector('#fsType') as HTMLSelectElement;
    const accountSel = ov.querySelector('#fsAccount') as HTMLSelectElement;
    const categorySel = ov.querySelector('#fsCategory') as HTMLSelectElement;
    const periodSel = ov.querySelector('#fsPeriod') as HTMLSelectElement;
    const monthlyWrap = ov.querySelector('#fsMonthlyWrap') as HTMLElement;
    const weeklyWrap = ov.querySelector('#fsWeeklyWrap') as HTMLElement;

    const syncPeriod = () => {
        const isMonthly = periodSel.value === 'monthly';
        monthlyWrap.style.display = isMonthly ? '' : 'none';
        weeklyWrap.style.display = isMonthly ? 'none' : '';
    };

    const refillCategories = () => {
        const t = typeSel.value as 'income' | 'expense';
        categorySel.innerHTML = categoryOptions(st, t, categorySel.value || null);
    };

    const refreshAmountSymbol = () => {
        const acc = st.accounts.find(a => a.id === accountSel.value);
        const c = actions.currencyByCode(acc?.currency);
        const amountInput = ov.querySelector('#fsAmount') as HTMLInputElement;
        const label = amountInput.closest('.fin-field')?.querySelector('label');
        if (label) label.textContent = `Сумма (${c?.symbol || acc?.currency || symbol})`;
    };

    syncPeriod();
    typeSel.addEventListener('change', refillCategories, { signal });
    periodSel.addEventListener('change', syncPeriod, { signal });
    accountSel.addEventListener('change', refreshAmountSymbol, { signal });

    ov.addEventListener('click', async (e) => {
        const target = e.target as HTMLElement;
        if (target.closest('[data-close]')) { closeModal(); return; }
        if (!target.closest('#fsSave')) return;

        const title = (ov.querySelector('#fsTitle') as HTMLInputElement).value.trim();
        const t = (ov.querySelector('#fsType') as HTMLSelectElement).value as 'income' | 'expense';
        const accId = (ov.querySelector('#fsAccount') as HTMLSelectElement).value;
        const catId = (ov.querySelector('#fsCategory') as HTMLSelectElement).value;
        const periodType = (ov.querySelector('#fsPeriod') as HTMLSelectElement).value as 'monthly' | 'weekly';
        const active = (ov.querySelector('#fsActive') as HTMLInputElement).checked;
        const nextDue = (ov.querySelector('#fsNextDue') as HTMLInputElement).value || null;

        const acc = st.accounts.find(a => a.id === accId);
        const c = actions.currencyByCode(acc?.currency);
        const dec = c?.decimals ?? 2;

        const amountMinor = parseAmountToMinor((ov.querySelector('#fsAmount') as HTMLInputElement).value, dec);
        const dayOfMonth = periodType === 'monthly' ? Number((ov.querySelector('#fsDayOfMonth') as HTMLInputElement).value) : null;
        const dayOfWeek = periodType === 'weekly' ? Number((ov.querySelector('#fsDayOfWeek') as HTMLSelectElement).value) : null;

        if (!title) { actions.toast('Введите название платежа', true); return; }
        if (!accId) { actions.toast('Выберите счёт', true); return; }
        if (!catId) { actions.toast('Выберите категорию', true); return; }
        if (amountMinor == null || amountMinor <= 0) { actions.toast('Введите корректную сумму', true); return; }

        try {
            const payload = {
                title,
                type: t,
                account_id: accId,
                category_id: catId,
                amount_minor: amountMinor,
                period_type: periodType,
                day_of_month: dayOfMonth,
                day_of_week: dayOfWeek,
                next_due_date: nextDue,
                active
            };

            const res = isEdit
                ? await actions.updateRecurring({ id: r!.id, ...payload })
                : await actions.createRecurring(payload);

            if (!res || !res.ok) throw new Error(formatError(res && res.error));
            actions.toast(isEdit ? 'Платёж обновлён ✅' : 'Платёж создан ✅');
            closeModal();
            await actions.reload();
        } catch (err) {
            actions.toast('Ошибка: ' + String(err), true);
        }
    }, { signal });
}