import { FinanceApi } from './finance-api';
import {
    amountToInputString,
    clamp,
    escapeHtml,
    formatDateRu,
    formatMinor,
    parseAmountToMinor,
    todayISO
} from './finance-utils';
import { WIDGETS, WIDGET_LIST, type WidgetCtx, type WidgetDef } from './finance-widgets';
import type {
    FinanceAccount,
    FinanceCategory,
    FinanceCurrency,
    FinanceOverview,
    FinanceSettings,
    FinanceTransaction,
    FinanceWidgetInstance
} from '../types';
import { confirmDialog, showToast } from '../ui';
import { renderFinanceSettings, type SettingsActions } from './finance-settings';
import { renderFinanceTables, type TableActions } from './finance-tables';
import { renderFinanceBudget, type BudgetActions } from './finance-budget';
import { openSpecialModal, type SpecialActions, type SpecialKind, type SpecialState } from './finance-special';
import { openReportModal } from './finance-report';
import type { FinanceChartData, FinanceDebt, FinanceGoal, FinanceRecurring } from '../types';

export interface FinanceDeps {
    isElectron: boolean;
    track: (event: string, payload?: string) => void;
}

export interface FinanceModuleApi {
    onTabFinance: () => void;
    refresh: () => Promise<void>;
}

interface UiState {
    settings: FinanceSettings | null;
    currencies: FinanceCurrency[];
    accounts: FinanceAccount[];
    categories: FinanceCategory[];
    widgets: FinanceWidgetInstance[];
    overview: FinanceOverview | null;
    chart: FinanceChartData | null;
    goals: FinanceGoal[];
    debts: FinanceDebt[];
    recurring: FinanceRecurring[];
    forecast: any;
    loaded: boolean;
}

type FinanceTab = 'dashboard' | 'income' | 'expenses' | 'budget' | 'settings';

export function initFinance(deps: FinanceDeps): FinanceModuleApi {
    const view = document.getElementById('work-finance');

    if (!view) {
        return {
            onTabFinance() {},
            async refresh() {}
        };
    }

    const grid = view.querySelector('#financeWidgetsGrid') as HTMLElement | null;

    const addWidgetBtn = view.querySelector('#addFinanceWidgetBtn') as HTMLButtonElement | null;
    const addTxBtn = view.querySelector('#addFinanceTxBtn') as HTMLButtonElement | null;
    const exportCsvBtn = view.querySelector('#finExportCsvBtn') as HTMLButtonElement | null;
    const reportBtn = view.querySelector('#finReportBtn') as HTMLButtonElement | null;

    const quickAddWrap = view.querySelector('#finQuickAdd') as HTMLElement | null;
    const quickDate = view.querySelector('#finQuickDate') as HTMLInputElement | null;
    const quickAmount = view.querySelector('#finQuickAmount') as HTMLInputElement | null;
    const quickAccount = view.querySelector('#finQuickAccount') as HTMLSelectElement | null;
    const quickParentCategory = view.querySelector('#finQuickParentCategory') as HTMLSelectElement | null;
    const quickCategory = view.querySelector('#finQuickCategory') as HTMLSelectElement | null;
    const quickSubCategory = view.querySelector('#finQuickSubCategory') as HTMLSelectElement | null;
    const quickExpenseBtn = view.querySelector('#finQuickExpenseBtn') as HTMLButtonElement | null;

    const widgetModal = document.getElementById('addWidgetModal');
    const widgetClose = document.querySelector('.close-add-widget-modal') as HTMLElement | null;
    const widgetList = document.getElementById('addWidgetList');

    const txModal = document.getElementById('financeTxModal');
    const txClose = document.querySelector('.close-finance-tx-modal') as HTMLElement | null;
    const txForm = document.getElementById('financeTxForm') as HTMLFormElement | null;
    const txModalTitle = document.getElementById('financeTxModalTitle');

    const txId = document.getElementById('finTxId') as HTMLInputElement | null;
    const txDate = document.getElementById('finTxDate') as HTMLInputElement | null;
    const txType = document.getElementById('finTxType') as HTMLSelectElement | null;
    const txAmount = document.getElementById('finTxAmount') as HTMLInputElement | null;
    const txAccount = document.getElementById('finTxAccount') as HTMLSelectElement | null;
    const txToWrap = document.getElementById('finTxToAccountWrap');
    const txToAccount = document.getElementById('finTxToAccount') as HTMLSelectElement | null;
    const txCategoryWrap = document.getElementById('finTxCategoryWrap');
    const txCategory = document.getElementById('finTxCategory') as HTMLSelectElement | null;
    const txComment = document.getElementById('finTxComment') as HTMLInputElement | null;

    const state: UiState = {
        settings: null,
        currencies: [],
        accounts: [],
        categories: [],
        widgets: [],
        overview: null,
        chart: null,
        goals: [],
        debts: [],
        recurring: [],
        forecast: null,
        loaded: false
    };

    let activeTab: FinanceTab = 'dashboard';
    let draggingWidgetId: string | null = null;

    function currencyByCode(code?: string | null): FinanceCurrency | undefined {
        if (!code) return undefined;
        return state.currencies.find(c => c.code === code);
    }

    function decimalsFor(code?: string | null): number {
        return currencyByCode(code)?.decimals ?? 2;
    }

    function formatMoney(minor: number, code?: string | null): string {
        const cur = currencyByCode(code || state.settings?.base_currency);
        return formatMinor(minor, cur?.symbol || code || '₽', cur?.decimals ?? 2);
    }

    function formatDate(iso?: string | null): string {
        return formatDateRu(iso);
    }
    function updateQuickAdd(): void {
        if (!quickAmount || !quickAccount || !quickCategory || !quickExpenseBtn || !quickAddWrap) return;

        const accounts = state.accounts.filter(a => !a.archived);
        const expenseGroups = state.categories.filter(c => c.kind === 'expense' && c.is_group && !c.archived);
        const expenseLeaves = state.categories.filter(c => c.kind === 'expense' && !c.is_group && !c.archived);

        quickAccount.innerHTML = accounts.map(a => {
            const cur = currencyByCode(a.currency);
            return `<option value="${escapeHtml(a.id)}">${escapeHtml(a.icon || '💳')} ${escapeHtml(a.name)} (${escapeHtml(cur?.symbol || a.currency)})</option>`;
        }).join('');

        // Заполняем родительские категории (группы)
        if (quickParentCategory) {
            const currentParentId = quickParentCategory.value;
            quickParentCategory.innerHTML = expenseGroups.map(g => {
                return `<option value="${escapeHtml(g.id)}">${escapeHtml(g.icon || '📁')} ${escapeHtml(g.name)}</option>`;
            }).join('');
            
            // Восстанавливаем предыдущий выбор, если он ещё существует
            if (currentParentId && expenseGroups.some(g => g.id === currentParentId)) {
                quickParentCategory.value = currentParentId;
            }
        }

        // Заполняем подкатегории в зависимости от выбранной родительской
        updateQuickSubCategories();

        const disabled = accounts.length === 0 || expenseLeaves.length === 0;

        quickAddWrap.classList.toggle('hidden', disabled);
        quickAmount.disabled = disabled;
        quickAccount.disabled = disabled;
        quickCategory.disabled = disabled;
        if (quickDate) quickDate.disabled = disabled;
        if (quickParentCategory) quickParentCategory.disabled = disabled;
        if (quickSubCategory) quickSubCategory.disabled = disabled;
        quickExpenseBtn.disabled = disabled;
    }

    function updateQuickSubCategories(): void {
        if (!quickCategory || !quickParentCategory) return;

        const parentId = quickParentCategory.value;
        // Уровень 2: элементы с parent_id == parentId (могут быть группами или листьями)
        const level2Items = state.categories.filter(c => 
            c.kind === 'expense' && !c.archived && c.parent_id === parentId
        );

        const currentLevel2Id = quickCategory.value;
        quickCategory.innerHTML = level2Items.map(l => {
            return `<option value="${escapeHtml(l.id)}">${escapeHtml(l.icon || '📌')} ${escapeHtml(l.name)}</option>`;
        }).join('');
        
        // Восстанавливаем предыдущий выбор, если он ещё существует
        if (currentLevel2Id && level2Items.some(l => l.id === currentLevel2Id)) {
            quickCategory.value = currentLevel2Id;
        }

        // Обновляем под-подкатегории (уровень 3)
        updateQuickSubSubCategories();
    }

    function updateQuickSubSubCategories(): void {
        if (!quickCategory || !quickSubCategory) return;

        const level2Id = quickCategory.value;
        if (!level2Id) {
            quickSubCategory.innerHTML = '';
            quickSubCategory.style.display = 'none';
            return;
        }

        const level2Item = state.categories.find(c => c.id === level2Id);
        // Показываем уровень 3 только если уровень 2 — группа
        if (!level2Item || !level2Item.is_group) {
            quickSubCategory.innerHTML = '';
            quickSubCategory.style.display = 'none';
            return;
        }

        // Уровень 3: элементы с parent_id == level2Id (только листья)
        const level3Items = state.categories.filter(c => 
            c.kind === 'expense' && !c.is_group && !c.archived && c.parent_id === level2Id
        );

        if (level3Items.length === 0) {
            quickSubCategory.innerHTML = '';
            quickSubCategory.style.display = 'none';
            return;
        }

        const currentLevel3Id = quickSubCategory.value;
        quickSubCategory.innerHTML = level3Items.map(l => {
            return `<option value="${escapeHtml(l.id)}">${escapeHtml(l.icon || '📎')} ${escapeHtml(l.name)}</option>`;
        }).join('');
        
        if (currentLevel3Id && level3Items.some(l => l.id === currentLevel3Id)) {
            quickSubCategory.value = currentLevel3Id;
        }

        quickSubCategory.style.display = '';
    }
    function makeCtx(): WidgetCtx {
        return {
            overview: state.overview,
            settings: state.settings,
            currencies: state.currencies,
            accounts: state.accounts,
            categories: state.categories,
            chart: state.chart,
            goals: state.goals,
            debts: state.debts,
            recurring: state.recurring,
            forecast: state.forecast,
            formatMoney,
            formatDate,
            convertToBase
        };
    }

    function setTab(tab: FinanceTab): void {
        activeTab = tab;

        view!.querySelectorAll<HTMLElement>('.finance-subtab').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.ftab === tab);
        });

        const paneMap: Record<FinanceTab, string> = {
            dashboard: 'financeDashboard',
            income: 'financeIncome',
            expenses: 'financeExpenses',
            budget: 'financeBudget',
            settings: 'financeSettings'
        };

        view!.querySelectorAll<HTMLElement>('.finance-pane').forEach(pane => {
            pane.classList.toggle('hidden', pane.id !== paneMap[tab]);
        });

        renderCurrent();
    }

    function renderPlaceholder(id: string, text: string): void {
        const el = document.getElementById(id);
        if (el) el.innerHTML = `<div class="finance-placeholder">${escapeHtml(text)}</div>`;
    }

    function renderCurrent(): void {
        if (activeTab === 'dashboard') {
            renderWidgets();
        } else if (activeTab === 'income') {
            renderTables('income');
        } else if (activeTab === 'expenses') {
            renderTables('expense');
        } else if (activeTab === 'budget') {
            renderBudget();
        } else if (activeTab === 'settings') {
            renderSettings();
        }
    }

    async function loadBootstrap(): Promise<boolean> {
        if (!deps.isElectron) {
            state.loaded = false;
            return false;
        }

        try {
            const b = await FinanceApi.getBootstrap();
            if (!b || !b.ok) throw new Error((b && b.error) || 'bootstrap');

            state.settings = b.settings;
            state.currencies = b.currencies || [];
            state.accounts = b.accounts || [];
            state.categories = b.categories || [];
            state.widgets = b.widgets || [];
            state.loaded = true;
            return true;
        } catch (err) {
            showToast('Финансы: ошибка загрузки данных — ' + String(err), true);
            return false;
        }
    }

    async function loadOverview(): Promise<void> {
        if (!deps.isElectron) return;

        if (!state.loaded) {
            const ok = await loadBootstrap();
            if (!ok) return;
        }

        try {
            const o = await FinanceApi.getOverview({ recentLimit: 10 });
            if (o && o.ok) state.overview = o;
            else throw new Error((o && o.error) || 'overview');
        } catch (err) {
            showToast('Финансы: нет данных для виджетов — ' + String(err), true);
        }
    }

    async function loadChartData(): Promise<void> {
        if (!deps.isElectron) return;

        try {
            const res = await FinanceApi.getChartData();
            if (res && res.ok) state.chart = res;
        } catch (err) {
            console.error('Finance chart data error:', err);
        }
    }
    async function loadForecast(): Promise<void> {
        if (!deps.isElectron) return;
        try {
            const res = await FinanceApi.getForecast({ horizonDays: 90 });
            if (res && res.ok) state.forecast = res;
        } catch (err) {
            console.error('Finance forecast error:', err);
        }
    }

    async function loadSpecial(): Promise<void> {
        if (!deps.isElectron) return;

        try {
            const res = await FinanceApi.getSpecial();
            if (res && res.ok) {
                state.goals = res.goals || [];
                state.debts = res.debts || [];
                state.recurring = res.recurring || [];
            }
        } catch (err) {
            console.error('Finance special data error:', err);
        }
    }

    function convertToBase(minor: number, code?: string | null): number | null {
        const base = state.settings?.base_currency;
        if (!base) return null;

        const value = Number(minor || 0);
        if (!Number.isFinite(value)) return null;

        if (!code || code === base) return Math.round(value);

        const cur = currencyByCode(code);
        if (!cur || cur.rate_to_base == null || !Number.isFinite(Number(cur.rate_to_base)) || Number(cur.rate_to_base) <= 0) {
            return null;
        }

        return Math.round(value * Number(cur.rate_to_base));
    }

    function getSpecialState(): SpecialState {
        return {
            settings: state.settings,
            currencies: state.currencies,
            accounts: state.accounts,
            categories: state.categories,
            goals: state.goals,
            debts: state.debts,
            recurring: state.recurring
        };
    }

    function specialActions(): SpecialActions {
        return {
            createGoal: (d) => FinanceApi.createGoal(d),
            updateGoal: (d) => FinanceApi.updateGoal(d),
            deleteGoal: (id) => FinanceApi.deleteGoal(id),

            createDebt: (d) => FinanceApi.createDebt(d),
            updateDebt: (d) => FinanceApi.updateDebt(d),
            deleteDebt: (id) => FinanceApi.deleteDebt(id),

            createRecurring: (d) => FinanceApi.createRecurring(d),
            updateRecurring: (d) => FinanceApi.updateRecurring(d),
            deleteRecurring: (id) => FinanceApi.deleteRecurring(id),

            toast: (m, e) => showToast(m, e),
            confirm: (m) => confirmDialog(m),
            formatMoney,
            currencyByCode,
            reload: refresh
        };
    }

    async function refresh(): Promise<void> {
        if (!deps.isElectron) {
            renderCurrent();
            return;
        }

        if (!state.loaded) {
            const ok = await loadBootstrap();
            if (!ok) return;
        }

        await Promise.all([
            loadOverview(),
            loadChartData(),
            loadSpecial(),
            loadForecast()
        ]);

        updateQuickAdd();
        renderCurrent();
    }

    function clearDropTargets(): void {
        grid?.querySelectorAll('.drop-target').forEach(el => el.classList.remove('drop-target'));
    }

    function clearDragging(): void {
        grid?.querySelectorAll('.dragging').forEach(el => el.classList.remove('dragging'));
    }
    function renderSettings(): void {
        const body = document.getElementById('financeSettingsBody');
        if (!body) return;

        const getState = () => ({
            settings: state.settings,
            currencies: state.currencies,
            accounts: state.accounts,
            categories: state.categories
        });

        const actions: SettingsActions = {
            createAccount: (d) => FinanceApi.createAccount(d),
            updateAccount: (d) => FinanceApi.updateAccount(d),
            deleteAccount: (id) => FinanceApi.deleteAccount(id),
            createCategory: (d) => FinanceApi.createCategory(d),
            updateCategory: (d) => FinanceApi.updateCategory(d),
            deleteCategory: (id) => FinanceApi.deleteCategory(id),
            setBaseCurrency: (code) => FinanceApi.setBaseCurrency(code),
            setCurrencyRate: (code, rate) => FinanceApi.setCurrencyRate({ code, rate }),
            onChanged: async () => { await loadBootstrap(); await loadOverview(); renderCurrent(); },
            toast: (m, e) => showToast(m, e),
            confirm: (m) => confirmDialog(m),
            formatMoney,
            currencyByCode
        };

        renderFinanceSettings(body, getState, actions);
    }
    function renderTables(kind: 'income' | 'expense'): void {
        const bodyId = kind === 'income' ? 'financeIncomeBody' : 'financeExpensesBody';
        const body = document.getElementById(bodyId);
        if (!body) return;

        const getState = () => ({
            settings: state.settings,
            currencies: state.currencies,
            accounts: state.accounts,
            categories: state.categories
        });

        const actions: TableActions = {
            listTransactions: (params) => FinanceApi.listTransactions(params),
            deleteTransaction: (id) => FinanceApi.deleteTransaction(id),
            openEdit: (tx) => openTxModal(tx as FinanceTransaction),
            toast: (m, e) => showToast(m, e),
            confirm: (m) => confirmDialog(m),
            formatMoney,
            formatDate,
            currencyByCode
        };

        renderFinanceTables(body, kind, getState, actions);
    }
        function renderBudget(): void {
        const body = document.getElementById('financeBudgetBody');
        if (!body) return;

        if (!deps.isElectron) {
            body.innerHTML = `<div class="finance-placeholder">Финансы доступны только в Electron-версии.</div>`;
            return;
        }

        const paint = () => {
            const getState = () => ({
                settings: state.settings,
                currencies: state.currencies,
                categories: state.categories
            });

            const actions: BudgetActions = {
                listBudgets: (params) => FinanceApi.listBudgets(params),
                createBudget: (data) => FinanceApi.createBudget(data),
                updateBudget: (data) => FinanceApi.updateBudget(data),
                deleteBudget: (id) => FinanceApi.deleteBudget(id),
                copyBudget: (id) => FinanceApi.copyBudget(id),
                toast: (m, e) => showToast(m, e),
                confirm: (m) => confirmDialog(m),
                formatMoney,
                currencyByCode
            };

            renderFinanceBudget(body, getState, actions);
        };

        if (!state.loaded) {
            body.innerHTML = `<div class="finance-loading">Загрузка справочников…</div>`;
            void loadBootstrap().then(paint);
            return;
        }

        paint();
    }
    function renderWidgets(): void {
        if (!grid) return;

        if (!deps.isElectron) {
            grid.innerHTML = `<div class="finance-placeholder">Финансы доступны только в Electron-версии.</div>`;
            return;
        }

        if (!state.overview) {
            grid.innerHTML = `<div class="finance-loading">Загрузка финансовых данных…</div>`;
            return;
        }

        grid.innerHTML = '';
        const ctx = makeCtx();
        const sorted = [...state.widgets].sort((a, b) => a.order_index - b.order_index);

        for (const inst of sorted) {
            const def: WidgetDef | undefined = WIDGETS[inst.widget_id];
            if (!def) continue;

            const cell = document.createElement('div');
            cell.className = 'finance-widget';
            cell.dataset.instId = inst.id;
            cell.style.gridColumn = `span ${inst.col_span}`;
            cell.style.gridRow = `span ${inst.row_span}`;

            cell.innerHTML = `
                <div class="widget-head">
                    <span class="widget-drag" draggable="true" title="Перетащить виджет">⠿</span>
                    <span class="widget-title">${escapeHtml(def.title)}</span>
                    <div class="widget-actions">
                        <button type="button" class="widget-remove" title="Удалить виджет">✕</button>
                    </div>
                </div>
                <div class="widget-content"></div>
                <div class="widget-resize" title="Потянуть, чтобы изменить размер"></div>
            `;

            const content = cell.querySelector('.widget-content') as HTMLElement | null;
            if (content) {
                content.dataset.cols = String(inst.col_span);
                content.dataset.rows = String(inst.row_span);
                try {
                    def.render(content, ctx);
                } catch (err) {
                    content.innerHTML = `<div class="widget-empty">Ошибка виджета: ${escapeHtml(String(err))}</div>`;
                }
            }

            grid.appendChild(cell);
        }
    }

    function findTransaction(id: string): FinanceTransaction | null {
        const o = state.overview;
        if (!o || !id) return null;

        const all = [
            ...(o.recent_transactions || []),
            ...(o.top_expenses || [])
        ];

        return all.find(t => t.id === id) || null;
    }

    function fillAccountSelect(selected?: string): void {
        if (!txAccount) return;

        const list = state.accounts.filter(a => !a.archived);
        txAccount.innerHTML = list.map(a => {
            const cur = currencyByCode(a.currency);
            return `<option value="${escapeHtml(a.id)}">${escapeHtml(a.icon || '💳')} ${escapeHtml(a.name)} (${escapeHtml(cur?.symbol || a.currency)})</option>`;
        }).join('');

        if (selected) txAccount.value = selected;
        updateTransferFields();
    }

    function updateTransferFields(): void {
        const type = txType?.value || 'expense';
        const isTransfer = type === 'transfer';

        if (txToWrap) txToWrap.style.display = isTransfer ? '' : 'none';
        if (txCategoryWrap) txCategoryWrap.style.display = isTransfer ? 'none' : '';

        if (isTransfer && txAccount && txToAccount) {
            const acc = state.accounts.find(a => a.id === txAccount.value);
            const same = acc
                ? state.accounts.filter(a => !a.archived && a.currency === acc.currency && a.id !== acc.id)
                : [];

            txToAccount.innerHTML = same.map(a => {
                const cur = currencyByCode(a.currency);
                return `<option value="${escapeHtml(a.id)}">${escapeHtml(a.icon || '💳')} ${escapeHtml(a.name)} (${escapeHtml(cur?.symbol || a.currency)})</option>`;
            }).join('');

            txToAccount.disabled = same.length === 0;
        }
    }

    function fillCategorySelect(type: string, selected?: string | null): void {
        if (!txCategory) return;

        const leaves = state.categories.filter(c => !c.archived && !c.is_group && c.kind === type);
        const groups = state.categories.filter(c => !c.archived && c.is_group && c.kind === type);

        txCategory.innerHTML = leaves.map(l => {
            const g = groups.find(gr => gr.id === l.parent_id);
            const prefix = g ? `${g.icon} ${g.name} › ` : '';
            return `<option value="${escapeHtml(l.id)}">${escapeHtml(prefix + l.icon + ' ' + l.name)}</option>`;
        }).join('');

        if (selected) txCategory.value = selected;
    }

    function openTxModal(tx?: FinanceTransaction | null): void {
        if (!txModal || !txDate || !txType || !txAmount || !txAccount || !txComment) return;

        if (txId) txId.value = tx?.id || '';
        if (txModalTitle) txModalTitle.textContent = tx ? 'Редактировать операцию' : 'Добавить операцию';

        txDate.value = tx?.date || todayISO();
        txType.value = tx?.type || 'expense';

        fillAccountSelect(tx?.account_id);
        fillCategorySelect(tx?.type || 'expense', tx?.category_id);

        if (tx?.to_account_id && txToAccount) txToAccount.value = tx.to_account_id;

        const acc = state.accounts.find(a => a.id === (tx?.account_id || txAccount.value));
        const decimals = decimalsFor(acc?.currency || state.settings?.base_currency);

        txAmount.value = tx ? amountToInputString(Number(tx.amount_minor || 0), decimals) : '';
        txComment.value = tx?.comment || '';

        txModal.classList.remove('hidden');
        setTimeout(() => txAmount.focus(), 50);
    }

    function closeTxModal(): void {
        txModal?.classList.add('hidden');
    }

    async function submitTx(e: Event): Promise<void> {
        e.preventDefault();

        if (!txDate || !txType || !txAmount || !txAccount || !txComment) return;

        const type = txType.value as 'income' | 'expense' | 'transfer';
        const accountId = txAccount.value;
        const acc = state.accounts.find(a => a.id === accountId);

        if (!acc) {
            showToast('Выберите счёт', true);
            return;
        }

        const decimals = decimalsFor(acc.currency);
        const amountMinor = parseAmountToMinor(txAmount.value, decimals);

        if (!amountMinor || amountMinor <= 0) {
            showToast('Введите корректную положительную сумму', true);
            return;
        }

        const payload: any = {
            date: txDate.value || todayISO(),
            type,
            amount_minor: amountMinor,
            account_id: accountId,
            comment: txComment.value.trim()
        };

        if (type === 'transfer') {
            const to = txToAccount?.value || '';
            if (!to) {
                showToast('Выберите счёт назначения', true);
                return;
            }
            payload.to_account_id = to;
        } else {
            const cat = txCategory?.value || '';
            if (!cat) {
                showToast('Выберите категорию', true);
                return;
            }
            payload.category_id = cat;
        }

        const id = txId?.value || '';

        try {
            const res = id
                ? await FinanceApi.updateTransaction({ id, ...payload })
                : await FinanceApi.createTransaction(payload);

            if (!res || !res.ok) throw new Error((res && res.error) || 'save');

            showToast(id ? 'Операция обновлена ✅' : 'Операция добавлена ✅');
            closeTxModal();
            deps.track('finance_tx_' + (id ? 'updated' : 'created'), type);
            await refresh();
        } catch (err) {
            showToast('Не удалось сохранить операцию: ' + String(err), true);
        }
    }

    function openAddWidgetModal(): void {
        if (!widgetModal || !widgetList) return;

        widgetList.innerHTML = WIDGET_LIST.map(w => `
            <div class="widget-pick-item">
                <div class="widget-pick-info">
                    <b>${escapeHtml(w.title)}</b>
                    <div class="muted">По умолчанию ${w.defaultCols}×${w.defaultRows}</div>
                </div>
                <button type="button" class="btn-secondary" data-add-widget="${escapeHtml(w.id)}">Добавить</button>
            </div>
        `).join('');

        widgetModal.classList.remove('hidden');
    }

    function closeAddWidgetModal(): void {
        widgetModal?.classList.add('hidden');
    }

    async function addWidget(widgetId: string): Promise<void> {
        const def = WIDGETS[widgetId];
        if (!def) return;

        try {
            const res = await FinanceApi.addWidget({
                widget_id: widgetId,
                col_span: def.defaultCols,
                row_span: def.defaultRows
            });

            if (!res || !res.ok) throw new Error((res && res.error) || 'add_widget');

            state.widgets.push({
                id: res.id,
                widget_id: widgetId,
                col_span: def.defaultCols,
                row_span: def.defaultRows,
                order_index: state.widgets.length,
                config: '{}'
            });

            renderWidgets();
            closeAddWidgetModal();
            deps.track('finance_widget_added', widgetId);
        } catch (err) {
            showToast('Не удалось добавить виджет: ' + String(err), true);
        }
    }

    function startResize(e: MouseEvent): void {
        const handle = e.target as HTMLElement;
        const cell = handle.closest('.finance-widget') as HTMLElement | null;
        if (!cell || !grid) return;

        const instId = cell.dataset.instId || '';
        const inst = state.widgets.find(w => w.id === instId);
        if (!inst) return;

        const def = WIDGETS[inst.widget_id];
        if (!def) return;

        e.preventDefault();

        const gridStyle = getComputedStyle(grid);
        const gapX = parseFloat(gridStyle.columnGap) || 12;
        const gapY = parseFloat(gridStyle.rowGap) || 12;
        const cols = 6;
        const colWidth = (grid.clientWidth - gapX * (cols - 1)) / cols;
        const rowHeight = parseFloat(gridStyle.gridAutoRows) || 92;

        const startW = cell.offsetWidth;
        const startH = cell.offsetHeight;
        const startX = e.clientX;
        const startY = e.clientY;

        let curCols = inst.col_span;
        let curRows = inst.row_span;

        const onMove = (me: MouseEvent) => {
            const dw = me.clientX - startX;
            const dh = me.clientY - startY;

            const newCols = clamp(
                Math.round((startW + dw + gapX) / (colWidth + gapX)),
                def.minCols,
                Math.min(def.maxCols, 6)
            );

            const newRows = clamp(
                Math.round((startH + dh + gapY) / (rowHeight + gapY)),
                def.minRows,
                Math.min(def.maxRows, 12)
            );

            if (newCols !== curCols || newRows !== curRows) {
                curCols = newCols;
                curRows = newRows;
                cell.style.gridColumn = `span ${curCols}`;
                cell.style.gridRow = `span ${curRows}`;
            }
        };

        const onUp = async () => {
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);

            if (curCols !== inst.col_span || curRows !== inst.row_span) {
                inst.col_span = curCols;
                inst.row_span = curRows;

                try {
                    await FinanceApi.updateWidget({
                        id: inst.id,
                        col_span: curCols,
                        row_span: curRows
                    });
                } catch (err) {
                    showToast('Не удалось сохранить размер виджета: ' + String(err), true);
                }

                renderWidgets();
            }
        };

        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
    }

    function bindGridEvents(): void {
        if (!grid) return;

        grid.addEventListener('mousedown', (e) => {
            const target = e.target as HTMLElement;
            if (target.closest('.widget-resize')) {
                startResize(e);
            }
        });

        grid.addEventListener('dragstart', (e) => {
            const target = e.target as HTMLElement;
            const handle = target.closest('.widget-drag') as HTMLElement | null;
            if (!handle) return;

            const cell = handle.closest('.finance-widget') as HTMLElement | null;
            if (!cell) return;

            draggingWidgetId = cell.dataset.instId || null;

            if (e.dataTransfer) {
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', draggingWidgetId || '');
            }

            cell.classList.add('dragging');
        });

        grid.addEventListener('dragover', (e) => {
            if (!draggingWidgetId) return;

            e.preventDefault();
            if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';

            const target = e.target as HTMLElement;
            const cell = target.closest('.finance-widget') as HTMLElement | null;

            clearDropTargets();

            if (cell && cell.dataset.instId !== draggingWidgetId) {
                cell.classList.add('drop-target');
            }
        });

        grid.addEventListener('dragleave', (e) => {
            const target = e.target as HTMLElement;
            const cell = target.closest('.finance-widget') as HTMLElement | null;
            if (cell) cell.classList.remove('drop-target');
        });

        grid.addEventListener('drop', async (e) => {
            e.preventDefault();

            const target = e.target as HTMLElement;
            const cell = target.closest('.finance-widget') as HTMLElement | null;

            clearDropTargets();

            if (!cell || !draggingWidgetId) {
                draggingWidgetId = null;
                return;
            }

            const targetId = cell.dataset.instId || '';
            if (targetId && targetId !== draggingWidgetId) {
                const from = state.widgets.findIndex(w => w.id === draggingWidgetId);
                const to = state.widgets.findIndex(w => w.id === targetId);

                if (from >= 0 && to >= 0) {
                    const moved = state.widgets.splice(from, 1)[0];
                    state.widgets.splice(to, 0, moved);

                    try {
                        await FinanceApi.reorderWidgets(state.widgets.map(w => w.id));
                    } catch (err) {
                        showToast('Не удалось сохранить порядок виджетов: ' + String(err), true);
                    }

                    renderWidgets();
                }
            }

            draggingWidgetId = null;
        });

        grid.addEventListener('dragend', () => {
            draggingWidgetId = null;
            clearDragging();
            clearDropTargets();
        });

        grid.addEventListener('click', async (e) => {
            const target = e.target as HTMLElement;
            const cell = target.closest('.finance-widget') as HTMLElement | null;
            if (!cell) return;

            const instId = cell.dataset.instId || '';

            if (target.closest('.widget-remove')) {
                try {
                    await FinanceApi.removeWidget(instId);
                    state.widgets = state.widgets.filter(w => w.id !== instId);
                    renderWidgets();
                    deps.track('finance_widget_removed', instId);
                } catch (err) {
                    showToast('Не удалось удалить виджет: ' + String(err), true);
                }
                return;
            }
                        const specialAdd = target.closest('[data-special-add]') as HTMLElement | null;
            if (specialAdd) {
                e.preventDefault();
                e.stopPropagation();

                const kind = specialAdd.dataset.specialAdd as SpecialKind | undefined;
                if (kind) openSpecialModal(kind, getSpecialState, specialActions());
                return;
            }

            const specialEdit = target.closest('[data-special-edit]') as HTMLElement | null;
            if (specialEdit) {
                e.preventDefault();
                e.stopPropagation();

                const raw = specialEdit.dataset.specialEdit || '';
                const sep = raw.indexOf(':');
                if (sep > 0) {
                    const kind = raw.slice(0, sep) as SpecialKind;
                    const id = raw.slice(sep + 1);

                    const st = getSpecialState();
                    const item = kind === 'goal'
                        ? st.goals.find(x => x.id === id)
                        : kind === 'debt'
                            ? st.debts.find(x => x.id === id)
                            : st.recurring.find(x => x.id === id);

                    if (item) openSpecialModal(kind, getSpecialState, specialActions(), item as any);
                    else showToast('Элемент не найден', true);
                }

                return;
            }

            const specialDel = target.closest('[data-special-del]') as HTMLElement | null;
            if (specialDel) {
                e.preventDefault();
                e.stopPropagation();

                const raw = specialDel.dataset.specialDel || '';
                const sep = raw.indexOf(':');
                if (sep <= 0) return;

                const kind = raw.slice(0, sep) as SpecialKind;
                const id = raw.slice(sep + 1);

                void (async () => {
                    const label = kind === 'goal' ? 'цель' : kind === 'debt' ? 'долг' : 'регулярный платёж';
                    if (!(await confirmDialog(`Удалить ${label}?`))) return;

                    try {
                        const res = kind === 'goal'
                            ? await FinanceApi.deleteGoal(id)
                            : kind === 'debt'
                                ? await FinanceApi.deleteDebt(id)
                                : await FinanceApi.deleteRecurring(id);

                        if (!res || !res.ok) throw new Error((res && res.error) || 'delete');
                        showToast('Удалено ✅');
                        await refresh();
                    } catch (err) {
                        showToast('Не удалось удалить: ' + String(err), true);
                    }
                })();

                return;
            }

            const delBtn = target.closest('[data-tx-del]') as HTMLElement | null;
            if (delBtn) {
                e.preventDefault();
                e.stopPropagation();

                const txIdForDelete = delBtn.dataset.txDel || '';
                if (!txIdForDelete) return;

                if (!(await confirmDialog('Удалить эту операцию?'))) return;

                try {
                    const res = await FinanceApi.deleteTransaction(txIdForDelete);
                    if (!res || !res.ok) throw new Error((res && res.error) || 'delete');
                    showToast('Операция удалена ✅');
                    deps.track('finance_tx_deleted');
                    await refresh();
                } catch (err) {
                    showToast('Не удалось удалить операцию: ' + String(err), true);
                }
                return;
            }

            const txRow = target.closest('[data-tx-id]') as HTMLElement | null;
            if (txRow) {
                const id = txRow.dataset.txId || '';
                const tx = findTransaction(id);
                if (tx) openTxModal(tx);
                else showToast('Эту операцию нельзя открыть для редактирования из текущего набора данных', true);
            }
        });
    }

    function bindModalEvents(): void {
        addWidgetBtn?.addEventListener('click', openAddWidgetModal);
        widgetClose?.addEventListener('click', closeAddWidgetModal);

        widgetList?.addEventListener('click', (e) => {
            const target = e.target as HTMLElement;
            const btn = target.closest('[data-add-widget]') as HTMLButtonElement | null;
            if (!btn) return;

            const widgetId = btn.dataset.addWidget || '';
            if (widgetId) void addWidget(widgetId);
        });

        addTxBtn?.addEventListener('click', () => openTxModal(null));
        txClose?.addEventListener('click', closeTxModal);
        txForm?.addEventListener('submit', submitTx);

        txType?.addEventListener('change', () => {
            const type = txType.value || 'expense';
            fillCategorySelect(type, undefined);
            updateTransferFields();
        });

        txAccount?.addEventListener('change', () => {
            updateTransferFields();
        });

        reportBtn?.addEventListener('click', () => openReportModal((m, e) => showToast(m, e)));
        exportCsvBtn?.addEventListener('click', async () => {
            try {
                const res = await FinanceApi.exportCsv();

                if (!res) return;
                if (res.canceled) return;

                if (!res.ok) throw new Error(res.error || 'export');

                showToast(`CSV экспортирован: ${res.count || 0} операций ✅`);
            } catch (err) {
                showToast('Не удалось экспортировать CSV: ' + String(err), true);
            }
        });

        // Инициализируем поле даты текущей датой
        if (quickDate) {
            quickDate.value = todayISO();
        }

        // При смене родительской категории обновляем подкатегории
        quickParentCategory?.addEventListener('change', () => {
            updateQuickSubCategories();
        });

        // При смене подкатегории обновляем под-подкатегории (уровень 3)
        quickCategory?.addEventListener('change', () => {
            updateQuickSubSubCategories();
        });

        quickExpenseBtn?.addEventListener('click', async () => {
            if (!quickAmount || !quickAccount || !quickCategory) return;

            const accId = quickAccount.value;
            // Определяем финальную категорию: если выбрана под-подкатегория (уровень 3), используем её,
            // иначе используем уровень 2 (если он лист) или проверяем, есть ли уровень 2 с is_group=1
            let catId = quickCategory.value;
            if (quickSubCategory && quickSubCategory.style.display !== 'none' && quickSubCategory.value) {
                catId = quickSubCategory.value;
            }
            const acc = state.accounts.find(a => a.id === accId);

            if (!acc) {
                showToast('Выберите счёт', true);
                return;
            }

            if (!catId) {
                showToast('Выберите категорию расхода', true);
                return;
            }

            // Если выбранный уровень 2 — группа, а уровень 3 не выбран, нужно выбрать лист
            const selectedCat = state.categories.find(c => c.id === catId);
            if (selectedCat && selectedCat.is_group) {
                showToast('Выберите конкретную подкатегорию (лист)', true);
                return;
            }

            const decimals = decimalsFor(acc.currency);
            const amountMinor = parseAmountToMinor(quickAmount.value, decimals);

            if (!amountMinor || amountMinor <= 0) {
                showToast('Введите корректную сумму', true);
                return;
            }

            // Используем выбранную дату или текущую
            const txDate = quickDate?.value || todayISO();

            try {
                const res = await FinanceApi.createTransaction({
                    date: txDate,
                    type: 'expense',
                    amount_minor: amountMinor,
                    account_id: accId,
                    category_id: catId,
                    comment: ''
                });

                if (!res || !res.ok) throw new Error(res && res.error ? String(res.error) : 'save');

                quickAmount.value = '';
                showToast('Быстрая трата добавлена ✅');
                deps.track('finance_quick_expense', catId);
                await refresh();
            } catch (err) {
                showToast('Не удалось добавить операцию: ' + String(err), true);
            }
        });

        quickAmount?.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                quickExpenseBtn?.click();
            }
        });
    }

    function bindTabEvents(): void {
        view!.querySelectorAll<HTMLElement>('.finance-subtab').forEach(btn => {
            btn.addEventListener('click', () => {
                const tab = btn.dataset.ftab as FinanceTab | undefined;
                if (tab) setTab(tab);
            });
        });
    }

    bindGridEvents();
    bindModalEvents();
    bindTabEvents();

    return {
        onTabFinance() {
            view.classList.remove('hidden');
            setTab(activeTab);
            void refresh();
        },
        async refresh() {
            await refresh();
        }
    };
}