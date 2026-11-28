export interface Category {
    id: string;
    name: string;
    icon?: string;
    parentId?: string | null;
    isSystem?: boolean;
}

export interface Note {
    id: number | string;
    title: string;
    content: string;
    categoryId: string;
    icon?: string;
    color?: string;
    pinned?: boolean;
    deleted?: boolean;
    trashFrom?: string | null;
    cover?: string | null;
    coverX?: number;
    coverY?: number;
    updatedAt?: string;
}

export interface Task {
    id: number | string;
    date: string;
    title: string;
    start?: string;
    end?: string;
    desc?: string;
    color: string;
    remind?: number;
    done?: boolean;
}

export interface AppData {
    categories: Category[];
    notes: Note[];
}

export interface Board {
    id: string;
    name: string;
    icon: string;
    color: string;
    viewX?: number;
    viewY?: number;
    zoom?: number;
}

export type BoardItemType = 'sticky' | 'text' | 'rect' | 'ellipse' | 'diamond' | 'triangle' | 'frame' | 'image' | 'draw' | 'arrow' | 'line' | 'connector' | 'table' | 'notecard' | 'kcol' | 'kcard';

export interface BoardItem {
    id: string;
    type: BoardItemType;
    x: number;
    y: number;
    w: number;
    h: number;
    color: string;
    text: string;
    src?: string;
    fontSize?: number;
    points?: number[];
    fromId?: string;
    toId?: string;
    frameId?: string;
}
// =============================
// FINANCE TYPES
// =============================

export type FinanceTxType = 'income' | 'expense' | 'transfer';

export interface FinanceCurrency {
    code: string;
    name: string;
    symbol: string;
    decimals: number;
    rate_to_base: number | null;
    is_active: number;
    updated_at?: string;
}

export interface FinanceSettings {
    id: number;
    base_currency: string;
    created_at?: string;
    updated_at?: string;
}

export interface FinanceAccount {
    id: string;
    name: string;
    type: string;
    currency: string;
    starting_balance_minor: number;
    balance_minor?: number;
    base_balance_minor?: number | null;
    icon?: string | null;
    color?: string | null;
    archived: number;
    sort_order: number;
    created_at?: string;
    updated_at?: string;
}

export interface FinanceCategory {
    id: string;
    parent_id: string | null;
    name: string;
    icon: string;
    kind: FinanceTxType;
    is_group: number;
    color?: string | null;
    archived: number;
    sort_order: number;
    created_at?: string;
    updated_at?: string;
}

export interface FinanceTransaction {
    id: string;
    date: string;
    type: FinanceTxType;
    amount_minor: number;
    currency: string;
    base_amount_minor: number | null;
    account_id: string;
    to_account_id?: string | null;
    category_id?: string | null;
    comment?: string | null;
    created_at?: string;
    updated_at?: string;

    // joined fields for UI
    account_name?: string;
    to_account_name?: string;
    category_name?: string;
    category_icon?: string;
    group_name?: string | null;
    group_icon?: string | null;
}

export interface FinanceWidgetInstance {
    id: string;
    widget_id: string;
    col_span: number;
    row_span: number;
    order_index: number;
    config: string;
    created_at?: string;
    updated_at?: string;
}

export interface FinanceBootstrap {
    ok: boolean;
    error?: string;
    settings: FinanceSettings;
    currencies: FinanceCurrency[];
    accounts: FinanceAccount[];
    categories: FinanceCategory[];
    widgets: FinanceWidgetInstance[];
}

export interface FinanceOverview {
    ok: boolean;
    error?: string;
    base_currency: string;
    base_symbol: string;
    has_missing_rates: boolean;

    total_balance_minor: number;
    month_income_minor: number;
    month_expense_minor: number;
    month_diff_minor: number;
    avg_day_expense_minor: number;
    days_elapsed: number;

    prev_month_income_minor: number;
    prev_month_expense_minor: number;

    accounts: FinanceAccount[];
    recent_transactions: FinanceTransaction[];
    top_expenses: FinanceTransaction[];
    top_categories: Array<{ category_id: string; sum_minor: number }>;
}
export interface FinanceBudget {
    id: string;
    category_id: string;
    period_type: string;
    period_start: string;
    period_end: string;
    limit_minor: number;
    created_at?: string;
    updated_at?: string;

    // joined / computed fields for UI
    category_name?: string;
    category_icon?: string;
    category_is_group?: number;
    category_kind?: string;
    parent_id?: string | null;
    spent_minor?: number;
    remaining_minor?: number;
    percent?: number;
}
export interface FinanceGoal {
    id: string;
    title: string;
    target_minor: number;
    currency: string;
    saved_minor: number;
    deadline?: string | null;
    color?: string | null;
    archived: number;
    created_at?: string;
    updated_at?: string;
}

export interface FinanceDebt {
    id: string;
    title: string;
    total_minor: number;
    currency: string;
    paid_minor: number;
    direction: 'owe' | 'owed';
    due_date?: string | null;
    counterpart?: string | null;
    archived: number;
    created_at?: string;
    updated_at?: string;
}

export interface FinanceRecurring {
    id: string;
    title: string;
    amount_minor: number;
    currency: string;
    type: 'income' | 'expense';
    category_id?: string | null;
    account_id: string;
    period_type: 'monthly' | 'weekly';
    day_of_month?: number | null;
    day_of_week?: number | null;
    next_due_date?: string | null;
    active: number;
    last_manual_date?: string | null;
    created_at?: string;
    updated_at?: string;

    account_name?: string;
    account_icon?: string;
    category_name?: string;
    category_icon?: string;
}

export interface FinanceChartData {
    ok: boolean;
    error?: string;
    base_currency: string;
    base_symbol: string;
    has_missing_rates: boolean;

    line: {
        labels: string[];
        values: number[];
    };

    bars: {
        labels: string[];
        income: number[];
        expense: number[];
    };

    heatmap: Array<{
        date: string;
        value: number;
    }>;

    calendar: {
        month_label: string;
        first_day: number;
        days_in_month: number;
        cells: Array<{
            day: number;
            value: number;
        }>;
    };
}