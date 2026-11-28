import type { FinanceBootstrap, FinanceOverview } from '../types';

const api = (): any => (window as any).electronAPI;

async function invoke<T>(channel: string, ...args: any[]): Promise<T> {
    const a = api();
    if (!a || typeof a[channel] !== 'function') {
        throw new Error('FINANCE_API_UNAVAILABLE:' + channel);
    }
    return (await a[channel](...args)) as T;
}

export const FinanceApi = {
    getBootstrap: () => invoke<FinanceBootstrap>('financeGetBootstrap'),
    getOverview: (params?: any) => invoke<FinanceOverview>('financeGetOverview', params || {}),

    setBaseCurrency: (code: string) => invoke<any>('financeSetBaseCurrency', code),
    setCurrencyRate: (data: { code: string; rate: number | null }) => invoke<any>('financeSetCurrencyRate', data),

    createAccount: (data: any) => invoke<any>('financeCreateAccount', data),
    updateAccount: (data: any) => invoke<any>('financeUpdateAccount', data),
    deleteAccount: (id: string) => invoke<any>('financeDeleteAccount', id),
    createCategory: (data: any) => invoke<any>('financeCreateCategory', data),
    updateCategory: (data: any) => invoke<any>('financeUpdateCategory', data),
    deleteCategory: (id: string) => invoke<any>('financeDeleteCategory', id),
    listTransactions: (params: any) => invoke<any>('financeListTransactions', params),
    listBudgets: (params: any) => invoke<any>('financeListBudgets', params),
    createBudget: (data: any) => invoke<any>('financeCreateBudget', data),
    updateBudget: (data: any) => invoke<any>('financeUpdateBudget', data),
    deleteBudget: (id: string) => invoke<any>('financeDeleteBudget', id),
    copyBudget: (id: string) => invoke<any>('financeCopyBudget', id),
    exportCsv: () => invoke<any>('financeExportCsv'),
    buildReport: (params: any) => invoke<any>('financeBuildReport', params),
    saveReportHtml: (payload: any) => invoke<any>('financeSaveReportHtml', payload),
    exportReportPdf: (payload: any) => invoke<any>('financeExportReportPdf', payload),
    getChartData: () => invoke<any>('financeGetChartData'),
    getSpecial: () => invoke<any>('financeGetSpecial'),
    getForecast: (params?: any) => invoke<any>('financeGetForecast', params || {}),

    createGoal: (data: any) => invoke<any>('financeCreateGoal', data),
    updateGoal: (data: any) => invoke<any>('financeUpdateGoal', data),
    deleteGoal: (id: string) => invoke<any>('financeDeleteGoal', id),

    createDebt: (data: any) => invoke<any>('financeCreateDebt', data),
    updateDebt: (data: any) => invoke<any>('financeUpdateDebt', data),
    deleteDebt: (id: string) => invoke<any>('financeDeleteDebt', id),

    createRecurring: (data: any) => invoke<any>('financeCreateRecurring', data),
    updateRecurring: (data: any) => invoke<any>('financeUpdateRecurring', data),
    deleteRecurring: (id: string) => invoke<any>('financeDeleteRecurring', id),

    createTransaction: (data: any) => invoke<any>('financeCreateTransaction', data),
    updateTransaction: (data: any) => invoke<any>('financeUpdateTransaction', data),
    deleteTransaction: (id: string) => invoke<any>('financeDeleteTransaction', id),

    addWidget: (data: { widget_id: string; col_span: number; row_span: number }) => invoke<any>('financeAddWidget', data),
    updateWidget: (data: { id: string; col_span?: number; row_span?: number; order_index?: number }) => invoke<any>('financeUpdateWidget', data),
    removeWidget: (id: string) => invoke<any>('financeRemoveWidget', id),
    reorderWidgets: (ids: string[]) => invoke<any>('financeReorderWidgets', ids),

    demoFill: () => invoke<any>('financeDemoFill'),
    demoClear: () => invoke<any>('financeDemoClear')
};