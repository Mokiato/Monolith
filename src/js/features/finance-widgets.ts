import type {
    FinanceAccount,
    FinanceCategory,
    FinanceChartData,
    FinanceCurrency,
    FinanceDebt,
    FinanceGoal,
    FinanceOverview,
    FinanceRecurring,
    FinanceSettings,
    FinanceTransaction
} from '../types';

import { compactMoney, escapeHtml, percentGrowth } from './finance-utils';
import { barsSVG, donutSVG, heatGrid, lineSVG, miniCalendarHTML, progressBar } from './finance-charts';
import { renderSpecialList } from './finance-special';

export interface WidgetCtx {
    overview: FinanceOverview | null;
    settings: FinanceSettings | null;
    currencies: FinanceCurrency[];
    accounts: FinanceAccount[];
    categories: FinanceCategory[];
    chart: FinanceChartData | null;
    goals: FinanceGoal[];
    debts: FinanceDebt[];
    recurring: FinanceRecurring[];
    forecast: any;
    formatMoney: (minor: number, code?: string | null) => string;
    formatDate: (iso?: string | null) => string;
    convertToBase: (minor: number, code?: string | null) => number | null;
}

export interface WidgetDef {
    id: string;
    title: string;
    defaultCols: number;
    defaultRows: number;
    minCols: number;
    maxCols: number;
    minRows: number;
    maxRows: number;
    render: (host: HTMLElement, ctx: WidgetCtx) => void;
}

const PALETTE = ['#3b82f6', '#2ecc71', '#f1c40f', '#9b59b6', '#e67e22', '#1abc9c', '#e74c3c', '#34495e'];

function colorForIndex(i: number): string {
    return PALETTE[i % PALETTE.length];
}

function emptyHost(host: HTMLElement, text: string): void {
    host.innerHTML = `<div class="widget-empty">${escapeHtml(text)}</div>`;
}

function accountTypeLabel(type: string): string {
    const map: Record<string, string> = {
        cash: 'Наличные',
        card: 'Карта',
        savings: 'Вклад',
        broker: 'Брокерский',
        crypto: 'Крипто',
        other: 'Другое'
    };
    return map[type] || type;
}

function metricHTML(value: string, sub: string, tone: 'pos' | 'neg' | 'neutral' | 'warn' = 'neutral', icon = ''): string {
    return `
        <div class="fin-metric ${tone}">
            <div class="fin-metric-row">
                ${icon ? `<span class="fin-metric-icon">${icon}</span>` : ''}
                <span class="fin-metric-value">${escapeHtml(value)}</span>
            </div>
            <div class="fin-metric-sub">${escapeHtml(sub)}</div>
        </div>
    `;
}

// Компактное число для узких (1 колонка) плиток, полное — для остальных.
function statValue(host: HTMLElement, ctx: WidgetCtx, minor: number, baseCode: string): string {
    const narrow = Number(host.dataset.cols || 2) <= 1;
    if (narrow) {
        const cur = ctx.currencies.find(c => c.code === baseCode);
        return compactMoney(minor, cur?.symbol || baseCode || '₽', cur?.decimals ?? 2, 1_000);
    }
    return ctx.formatMoney(minor, baseCode);
}

function txTitle(tx: FinanceTransaction): string {
    if (tx.comment && String(tx.comment).trim()) return String(tx.comment).trim();

    if (tx.type === 'transfer') {
        return `${tx.account_name || 'Счёт'} → ${tx.to_account_name || 'Счёт'}`;
    }

    if (tx.category_name) {
        return `${tx.category_icon || ''} ${tx.category_name}`.trim();
    }

    return tx.type === 'income' ? 'Доход' : tx.type === 'expense' ? 'Расход' : 'Перевод';
}

function txIcon(tx: FinanceTransaction): string {
    if (tx.type === 'transfer') return '🔁';
    if (tx.category_icon) return tx.category_icon;
    return tx.type === 'income' ? '⬆️' : '⬇️';
}

function txTone(tx: FinanceTransaction): 'pos' | 'neg' | 'neutral' {
    if (tx.type === 'income') return 'pos';
    if (tx.type === 'expense') return 'neg';
    return 'neutral';
}

function txAmountText(tx: FinanceTransaction, ctx: WidgetCtx): string {
    const money = ctx.formatMoney(Number(tx.amount_minor || 0), tx.currency);
    if (tx.type === 'income') return `+${money}`;
    if (tx.type === 'expense') return `−${money}`;
    return `↔ ${money}`;
}

function txRowHTML(tx: FinanceTransaction, ctx: WidgetCtx): string {
    const id = escapeHtml(tx.id);
    const title = escapeHtml(txTitle(tx));
    const sub = escapeHtml(`${ctx.formatDate(tx.date)} · ${tx.account_name || ''}`);
    const amount = escapeHtml(txAmountText(tx, ctx));
    const tone = txTone(tx);

    return `
        <div class="fin-tx-row ${tone}" data-tx-id="${id}" title="Нажмите, чтобы редактировать">
            <span class="fin-tx-icon">${txIcon(tx)}</span>
            <span class="fin-tx-main">
                <span class="fin-tx-title">${title}</span>
                <span class="fin-tx-sub">${sub}</span>
            </span>
            <span class="fin-tx-amount">${amount}</span>
            <button type="button" class="fin-tx-del" data-tx-del="${id}" title="Удалить операцию">✕</button>
        </div>
    `;
}

function listHTML(txs: FinanceTransaction[] | undefined, ctx: WidgetCtx, emptyText: string): string {
    const arr = Array.isArray(txs) ? txs : [];
    if (!arr.length) return `<div class="widget-empty">${escapeHtml(emptyText)}</div>`;
    return `<div class="fin-list">${arr.map(tx => txRowHTML(tx, ctx)).join('')}</div>`;
}

export const WIDGETS: Record<string, WidgetDef> = {
    total_balance: {
        id: 'total_balance',
        title: 'Общий баланс',
        defaultCols: 3,
        defaultRows: 3,
        minCols: 2,
        maxCols: 6,
        minRows: 2,
        maxRows: 6,
        render(host, ctx) {
            const o = ctx.overview;
            if (!o) return emptyHost(host, 'Нет данных');

            const accounts = Array.isArray(o.accounts) ? o.accounts : [];
            const byType = new Map<string, number>();

            accounts.forEach(a => {
                const val = a.base_balance_minor;
                if (val == null) return;
                const numeric = Math.max(0, Number(val) || 0);
                byType.set(a.type, (byType.get(a.type) || 0) + numeric);
            });

            const segments = [...byType.entries()].map(([type, value], i) => ({
                id: type,
                label: accountTypeLabel(type),
                value,
                color: colorForIndex(i)
            }));

            const baseCur = ctx.currencies.find(c => c.code === o.base_currency);
            const center = compactMoney(
                Number(o.total_balance_minor || 0),
                baseCur?.symbol || o.base_currency || '₽',
                baseCur?.decimals ?? 2
            );
            const sub = `${accounts.length} сч.`;

            let body = segments.length
                ? donutSVG(segments, center, sub)
                : `<div class="widget-empty">Нет активов</div>`;

            if (o.has_missing_rates) {
                body += `<div class="widget-warning">⚠ Не заданы курсы некоторых валют</div>`;
            }

            host.innerHTML = body;
        }
    },

    month_income: {
        id: 'month_income',
        title: 'Доходы за месяц',
        defaultCols: 2,
        defaultRows: 1,
        minCols: 1,
        maxCols: 3,
        minRows: 1,
        maxRows: 3,
        render(host, ctx) {
            const o = ctx.overview;
            if (!o) return emptyHost(host, 'Нет данных');

            const curr = Number(o.month_income_minor || 0);
            const prev = Number(o.prev_month_income_minor || 0);
            const pct = percentGrowth(curr, prev);

            host.innerHTML = metricHTML(
                statValue(host, ctx, curr, o.base_currency),
                `${pct >= 0 ? '▲' : '▼'} ${Math.abs(pct)}% к прошлому месяцу`,
                'pos',
                '💵'
            );
        }
    },

    month_expense: {
        id: 'month_expense',
        title: 'Расходы за месяц',
        defaultCols: 2,
        defaultRows: 1,
        minCols: 1,
        maxCols: 3,
        minRows: 1,
        maxRows: 3,
        render(host, ctx) {
            const o = ctx.overview;
            if (!o) return emptyHost(host, 'Нет данных');

            const curr = Number(o.month_expense_minor || 0);
            const prev = Number(o.prev_month_expense_minor || 0);
            const pct = percentGrowth(curr, prev);

            host.innerHTML = metricHTML(
                statValue(host, ctx, curr, o.base_currency),
                `${pct >= 0 ? '▲' : '▼'} ${Math.abs(pct)}% к прошлому месяцу`,
                'neg',
                '💸'
            );
        }
    },

    month_diff: {
        id: 'month_diff',
        title: 'Остаток за месяц',
        defaultCols: 2,
        defaultRows: 1,
        minCols: 1,
        maxCols: 3,
        minRows: 1,
        maxRows: 3,        render(host, ctx) {
            const o = ctx.overview;
            if (!o) return emptyHost(host, 'Нет данных');

            const diff = Number(o.month_diff_minor || 0);
            host.innerHTML = metricHTML(
                statValue(host, ctx, diff, o.base_currency),
                diff >= 0 ? 'В плюсе' : 'Перерасход',
                diff >= 0 ? 'pos' : 'neg',
                diff >= 0 ? '✅' : '⚠️'
            );
        }
    },

    avg_day_expense: {
        id: 'avg_day_expense',
        title: 'Средние траты в день',
        defaultCols: 2,
        defaultRows: 1,
        minCols: 1,
        maxCols: 3,
        minRows: 1,
        maxRows: 3,
        render(host, ctx) {
            const o = ctx.overview;
            if (!o) return emptyHost(host, 'Нет данных');

            const avg = Number(o.avg_day_expense_minor || 0);
            const days = Number(o.days_elapsed || 1);

            host.innerHTML = metricHTML(
                statValue(host, ctx, avg, o.base_currency),
                `за ${days} дн. месяца`,
                'neutral',
                '📆'
            );
        }
    },

    last_transactions: {
        id: 'last_transactions',
        title: 'Последние операции',
        defaultCols: 3,
        defaultRows: 3,
        minCols: 2,
        maxCols: 6,
        minRows: 2,
        maxRows: 5,
        render(host, ctx) {
            const o = ctx.overview;
            if (!o) return emptyHost(host, 'Нет данных');
            host.innerHTML = listHTML(o.recent_transactions, ctx, 'Пока нет операций');
        }
    },

    top_expenses: {
        id: 'top_expenses',
        title: 'Топ расходов',
        defaultCols: 3,
        defaultRows: 3,
        minCols: 2,
        maxCols: 6,
        minRows: 2,
        maxRows: 5,
        render(host, ctx) {
            const o = ctx.overview;
            if (!o) return emptyHost(host, 'Нет данных');
            host.innerHTML = listHTML(o.top_expenses, ctx, 'Нет трат за месяц');
        }
    },

    top_categories: {
        id: 'top_categories',
        title: 'Топ категорий',
        defaultCols: 3,
        defaultRows: 3,
        minCols: 2,
        maxCols: 6,
        minRows: 2,
        maxRows: 5,
        render(host, ctx) {
            const o = ctx.overview;
            if (!o) return emptyHost(host, 'Нет данных');

            const rows = Array.isArray(o.top_categories) ? o.top_categories : [];
            if (!rows.length) return emptyHost(host, 'Нет трат за месяц');

            const max = Number(rows[0]?.sum_minor || 1) || 1;

            host.innerHTML = rows.map((r, i) => {
                const cat = ctx.categories.find(c => c.id === r.category_id);
                const label = cat ? `${cat.icon} ${cat.name}` : 'Без категории';
                const sum = Number(r.sum_minor || 0);
                return progressBar(
                    (sum / max) * 100,
                    `${label} • ${ctx.formatMoney(sum, o.base_currency)}`,
                    colorForIndex(i)
                );
            }).join('');
        }
    },

    accounts_list: {
        id: 'accounts_list',
        title: 'Мои счета',
        defaultCols: 3,
        defaultRows: 3,
        minCols: 2,
        maxCols: 6,
        minRows: 2,
        maxRows: 5,
        render(host, ctx) {
            const o = ctx.overview;
            if (!o) return emptyHost(host, 'Нет данных');

            const accounts = Array.isArray(o.accounts) ? o.accounts : [];
            if (!accounts.length) return emptyHost(host, 'Нет счетов');

            const rows = accounts.map(a => {
                const balance = Number(a.balance_minor || 0);
                const amount = ctx.formatMoney(balance, a.currency);
                const baseText = a.currency !== o.base_currency && a.base_balance_minor != null
                    ? ` ≈ ${ctx.formatMoney(Number(a.base_balance_minor), o.base_currency)}`
                    : '';

                return `
                    <div class="fin-tx-row neutral">
                        <span class="fin-tx-icon">${escapeHtml(a.icon || '💳')}</span>
                        <span class="fin-tx-main">
                            <span class="fin-tx-title">${escapeHtml(a.name)}</span>
                            <span class="fin-tx-sub">${escapeHtml(accountTypeLabel(a.type))} · ${escapeHtml(a.currency)}${escapeHtml(baseText)}</span>
                        </span>
                        <span class="fin-tx-amount">${escapeHtml(amount)}</span>
                    </div>
                `;
            }).join('');

            host.innerHTML = `<div class="fin-list">${rows}</div>`;
        }
    },

    line_chart: {
        id: 'line_chart',
        title: 'График баланса',
        defaultCols: 4,
        defaultRows: 3,
        minCols: 3,
        maxCols: 6,
        minRows: 2,
        maxRows: 4,
        render(host, ctx) {
            const chart = ctx.chart;
            if (!chart) return emptyHost(host, 'Нет данных');

            const values = chart.line?.values || [];
            const labels = chart.line?.labels || [];
            if (values.length < 2) return emptyHost(host, 'Недостаточно данных');

            const base = chart.base_currency || ctx.settings?.base_currency || 'RUB';
            const fmt = (minor: number) => ctx.formatMoney(minor, base);

            let html = lineSVG(values, labels, fmt);
            if (chart.has_missing_rates) {
                html += `<div class="widget-warning">⚠ Не заданы курсы некоторых валют</div>`;
            }

            host.innerHTML = html;
        }
    },

    bar_chart_monthly: {
        id: 'bar_chart_monthly',
        title: 'Доходы / расходы по месяцам',
        defaultCols: 4,
        defaultRows: 3,
        minCols: 3,
        maxCols: 6,
        minRows: 2,
        maxRows: 4,
        render(host, ctx) {
            const chart = ctx.chart;
            if (!chart) return emptyHost(host, 'Нет данных');

            const bars = chart.bars;
            if (!bars?.labels?.length) return emptyHost(host, 'Недостаточно данных');

            const base = chart.base_currency || ctx.settings?.base_currency || 'RUB';
            const fmt = (minor: number) => ctx.formatMoney(minor, base);

            let html = barsSVG(bars.labels, bars.income || [], bars.expense || [], fmt);
            if (chart.has_missing_rates) {
                html += `<div class="widget-warning">⚠ Не заданы курсы некоторых валют</div>`;
            }

            host.innerHTML = html;
        }
    },

    heatmap: {
        id: 'heatmap',
        title: 'Тепловая карта трат',
        defaultCols: 4,
        defaultRows: 3,
        minCols: 3,
        maxCols: 6,
        minRows: 2,
        maxRows: 4,
        render(host, ctx) {
            const chart = ctx.chart;
            if (!chart) return emptyHost(host, 'Нет данных');

            const days = chart.heatmap || [];
            if (!days.length) return emptyHost(host, 'Нет данных');

            const base = chart.base_currency || ctx.settings?.base_currency || 'RUB';
            const fmt = (minor: number) => ctx.formatMoney(minor, base);

            let html = heatGrid(days, fmt);
            if (chart.has_missing_rates) {
                html += `<div class="widget-warning">⚠ Не заданы курсы некоторых валют</div>`;
            }

            host.innerHTML = html;
        }
    },

    calendar_finance: {
        id: 'calendar_finance',
        title: 'Финансовый календарь',
        defaultCols: 3,
        defaultRows: 4,
        minCols: 3,
        maxCols: 4,
        minRows: 3,
        maxRows: 5,
        render(host, ctx) {
            const chart = ctx.chart;
            if (!chart) return emptyHost(host, 'Нет данных');

            const cal = chart.calendar;
            if (!cal) return emptyHost(host, 'Нет данных');

            const base = chart.base_currency || ctx.settings?.base_currency || 'RUB';
            const fmt = (minor: number) => ctx.formatMoney(minor, base);

            host.innerHTML = miniCalendarHTML(cal, fmt);
        }
    },

    goals: {
        id: 'goals',
        title: 'Финансовые цели',
        defaultCols: 3,
        defaultRows: 3,
        minCols: 2,
        maxCols: 6,
        minRows: 2,
        maxRows: 5,
        render(host, ctx) {
            host.innerHTML = renderSpecialList('goal', ctx, ctx.formatMoney);
        }
    },

    debts: {
        id: 'debts',
        title: 'Долги и кредиты',
        defaultCols: 3,
        defaultRows: 3,
        minCols: 2,
        maxCols: 6,
        minRows: 2,
        maxRows: 5,
        render(host, ctx) {
            host.innerHTML = renderSpecialList('debt', ctx, ctx.formatMoney);
        }
    },

    recurring: {
        id: 'recurring',
        title: 'Регулярные платежи',
        defaultCols: 3,
        defaultRows: 3,
        minCols: 2,
        maxCols: 6,
        minRows: 2,
        maxRows: 5,
        render(host, ctx) {
            host.innerHTML = renderSpecialList('recurring', ctx, ctx.formatMoney);
        }
    },

    savings_goal: {
        id: 'savings_goal',
        title: 'Цель накоплений',
        defaultCols: 2,
        defaultRows: 2,
        minCols: 2,
        maxCols: 3,
        minRows: 2,
        maxRows: 3,
        render(host, ctx) {
            const goals = ctx.goals || [];
            if (!goals.length) return emptyHost(host, 'Целей пока нет');

            const base = ctx.settings?.base_currency || 'RUB';
            let saved = 0;
            let target = 0;
            let missing = false;

            goals.forEach(g => {
                const s = ctx.convertToBase(Number(g.saved_minor || 0), g.currency);
                const t = ctx.convertToBase(Number(g.target_minor || 0), g.currency);

                if (s == null || t == null) {
                    missing = true;
                    return;
                }

                saved += s;
                target += t;
            });

            const percent = target > 0 ? Math.round((saved / target) * 100) : 0;

            let html = progressBar(
                percent,
                `${ctx.formatMoney(saved, base)} / ${ctx.formatMoney(target, base)}`,
                'var(--accent-color)'
            );

            if (missing) {
                html += `<div class="widget-warning">⚠ Часть целей в валютах без курса</div>`;
            }

            host.innerHTML = html;
        }
    },

    forecast: {
        id: 'forecast',
        title: 'Прогноз подписок',
        defaultCols: 3,
        defaultRows: 3,
        minCols: 2,
        maxCols: 6,
        minRows: 2,
        maxRows: 5,
        render(host, ctx) {
            const f = ctx.forecast;
            if (!f || !f.ok) return emptyHost(host, 'Нет данных прогноза');

            const base = f.base_currency || ctx.settings?.base_currency || 'RUB';
            const days = Number(f.horizon_days || 90);
            const exp = Number(f.forecast_expense_minor || 0);
            const inc = Number(f.forecast_income_minor || 0);
            const proj = Number(f.projected_balance_minor || 0);
            const upcoming = Array.isArray(f.upcoming) ? f.upcoming : [];

            let html = `
                <div class="fin-forecast-head">
                    <div class="fin-forecast-metric neg">
                        <span class="ff-label">Расходов за ${days} дн.</span>
                        <span class="ff-value">${escapeHtml(ctx.formatMoney(exp, base))}</span>
                    </div>
                    <div class="fin-forecast-metric pos">
                        <span class="ff-label">Доходов за ${days} дн.</span>
                        <span class="ff-value">${escapeHtml(ctx.formatMoney(inc, base))}</span>
                    </div>
                </div>
                <div class="fin-forecast-balance ${proj < 0 ? 'neg' : 'pos'}">
                    <span class="ff-label">Прогноз баланса через ${days} дн.</span>
                    <span class="ff-value">${escapeHtml(ctx.formatMoney(proj, base))}</span>
                </div>
            `;

            if (upcoming.length) {
                html += `<div class="fin-forecast-list">` + upcoming.map((e: any) => {
                    const tone = e.type === 'income' ? 'pos' : 'neg';
                    const sign = e.type === 'income' ? '+' : '−';
                    const amt = e.base_amount_minor != null ? ctx.formatMoney(Number(e.base_amount_minor), base) : ctx.formatMoney(Number(e.amount_minor || 0), e.currency);
                    return `
                        <div class="fin-forecast-row ${tone}">
                            <span class="ff-date">${escapeHtml(ctx.formatDate(e.date))}</span>
                            <span class="ff-title">${escapeHtml((e.category_icon || '') + ' ' + (e.title || ''))}</span>
                            <span class="ff-amt">${sign}${escapeHtml(amt)}</span>
                        </div>`;
                }).join('') + `</div>`;
            } else {
                html += `<div class="widget-empty">Нет активных регулярных платежей в горизонте</div>`;
            }

            if (f.has_missing_rates) {
                html += `<div class="widget-warning">⚠ Часть сумм в валютах без курса</div>`;
            }

            host.innerHTML = html;
        }
    }
};

export const WIDGET_LIST: WidgetDef[] = Object.values(WIDGETS);