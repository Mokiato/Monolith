import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import schema from './schema';
import deleteOps from './delete-operations';
import { createTestDb, type TestDb } from './test-db';

function setupDb(db: TestDb): void {
    schema.ensureCoreTables(db);
    schema.ensureFinanceTables(db);
    schema.runSchemaMigrations(db, { logError: () => {} });
    const fk = schema.enableForeignKeys(db, { logError: () => {} });
    if (!fk.foreignKeys) throw new Error('test setup: foreign_keys not enabled');
}

function insertAccount(db: TestDb, id: string): void {
    db.run('INSERT INTO fin_accounts (id, name, type, currency) VALUES (?, ?, ?, ?)', [id, `Счёт ${id}`, 'cash', 'RUB']);
}

function insertCategory(db: TestDb, id: string, opts: { parentId?: string | null; isGroup?: number } = {}): void {
    db.run(
        'INSERT INTO fin_categories (id, parent_id, name, kind, is_group) VALUES (?, ?, ?, ?, ?)',
        [id, opts.parentId ?? null, `Категория ${id}`, 'expense', opts.isGroup ? 1 : 0]
    );
}

function insertTransaction(db: TestDb, id: string, accountId: string, categoryId: string): void {
    db.run(
        `INSERT INTO fin_transactions (id, date, type, amount_minor, currency, account_id, category_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [id, '2026-01-10', 'expense', 1000, 'RUB', accountId, categoryId]
    );
}

function insertBudget(db: TestDb, id: string, categoryId: string): void {
    db.run(
        `INSERT INTO fin_budgets (id, category_id, period_type, period_start, period_end, limit_minor)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [id, categoryId, 'month', '2026-01-01', '2026-01-31', 5000]
    );
}

function insertRecurring(db: TestDb, id: string, accountId: string, categoryId: string): void {
    db.run(
        `INSERT INTO fin_recurring (id, title, amount_minor, currency, type, category_id, account_id, period_type)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, `Платёж ${id}`, 500, 'RUB', 'expense', categoryId, accountId, 'month']
    );
}

function insertBoard(db: TestDb, id: string): void {
    db.run('INSERT INTO boards (id, name) VALUES (?, ?)', [id, `Доска ${id}`]);
}

function insertBoardItem(db: TestDb, id: string, boardId: string): void {
    db.run(
        `INSERT INTO board_items (id, board_id, type, x, y, w, h)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [id, boardId, 'note', 10, 20, 100, 50]
    );
}

let db: TestDb;

beforeEach(() => {
    db = createTestDb();
    setupDb(db);
});

afterEach(() => {
    try {
        db.close();
    } catch (_) {
        // уже закрыта
    }
});

describe('безопасные удаления', () => {
    it('проверяет changes для простых финансовых удалений и возвращает not_found', () => {
        insertAccount(db, 'acc1');
        insertCategory(db, 'cat1');
        insertTransaction(db, 'tx1', 'acc1', 'cat1');
        insertBudget(db, 'bud1', 'cat1');
        insertRecurring(db, 'rec1', 'acc1', 'cat1');
        db.run('INSERT INTO fin_goals (id, title, target_minor, currency) VALUES (?, ?, ?, ?)', ['goal1', 'Цель', 1000, 'RUB']);
        db.run(
            'INSERT INTO fin_debts (id, title, total_minor, currency, direction) VALUES (?, ?, ?, ?, ?)',
            ['debt1', 'Долг', 1000, 'RUB', 'borrow']
        );

        const log: unknown[] = [];
        const cases: Array<{ id: string; table: string; del: (db: TestDb, id: string, log: (e: unknown) => void) => unknown }> = [
            { id: 'goal1', table: 'fin_goals', del: deleteOps.deleteGoal },
            { id: 'debt1', table: 'fin_debts', del: deleteOps.deleteDebt },
            { id: 'rec1', table: 'fin_recurring', del: deleteOps.deleteRecurring },
            { id: 'bud1', table: 'fin_budgets', del: deleteOps.deleteBudget },
            { id: 'tx1', table: 'fin_transactions', del: deleteOps.deleteTransaction },
        ];

        for (const c of cases) {
            expect(c.del(db, c.id, (err) => log.push(err))).toEqual({ ok: true });
            expect(db.all(`SELECT id FROM ${c.table} WHERE id = ?`, [c.id])).toHaveLength(0);
            expect(c.del(db, c.id, (err) => log.push(err))).toEqual({ ok: false, error: 'not_found' });
        }
        expect(log).toHaveLength(0);
    });

    it('счёт со ссылками архивируется, без ссылок — удаляется, отсутствующий даёт not_found', () => {
        insertAccount(db, 'acc_tx');
        insertAccount(db, 'acc_rec');
        insertAccount(db, 'acc_free');
        insertCategory(db, 'cat1');
        insertTransaction(db, 'tx1', 'acc_tx', 'cat1');
        insertRecurring(db, 'rec1', 'acc_rec', 'cat1');

        const log: unknown[] = [];
        expect(deleteOps.deleteFinanceAccount(db, 'acc_tx', (e) => log.push(e))).toEqual({ ok: true, archived: true });
        expect(db.get('SELECT archived FROM fin_accounts WHERE id = ?', ['acc_tx'])).toEqual({ archived: 1 });
        expect(db.get('SELECT id FROM fin_transactions WHERE id = ?', ['tx1'])).toEqual({ id: 'tx1' });

        expect(deleteOps.deleteFinanceAccount(db, 'acc_rec', (e) => log.push(e))).toEqual({ ok: true, archived: true });
        expect(db.get('SELECT archived FROM fin_accounts WHERE id = ?', ['acc_rec'])).toEqual({ archived: 1 });
        expect(db.get('SELECT id FROM fin_recurring WHERE id = ?', ['rec1'])).toEqual({ id: 'rec1' });

        expect(deleteOps.deleteFinanceAccount(db, 'acc_free', (e) => log.push(e))).toEqual({ ok: true, archived: false });
        expect(db.get('SELECT id FROM fin_accounts WHERE id = ?', ['acc_free'])).toBeNull();

        expect(deleteOps.deleteFinanceAccount(db, 'missing', (e) => log.push(e))).toEqual({ ok: false, error: 'not_found' });
        expect(log).toHaveLength(0);
    });

    it('категория со ссылками (операции/бюджеты/регулярные) архивируется, группа с детьми запрещена', () => {
        insertAccount(db, 'acc1');
        insertCategory(db, 'cat_tx');
        insertCategory(db, 'cat_budget');
        insertCategory(db, 'cat_rec');
        insertCategory(db, 'cat_free');
        insertCategory(db, 'group1', { isGroup: 1 });
        insertCategory(db, 'child1', { parentId: 'group1' });
        insertTransaction(db, 'tx1', 'acc1', 'cat_tx');
        insertBudget(db, 'bud1', 'cat_budget');
        insertRecurring(db, 'rec1', 'acc1', 'cat_rec');

        const log: unknown[] = [];
        expect(deleteOps.deleteFinanceCategory(db, 'cat_tx', (e) => log.push(e))).toEqual({ ok: true, archived: true });
        expect(db.get('SELECT archived FROM fin_categories WHERE id = ?', ['cat_tx'])).toEqual({ archived: 1 });
        expect(db.get('SELECT id FROM fin_transactions WHERE id = ?', ['tx1'])).toEqual({ id: 'tx1' });

        expect(deleteOps.deleteFinanceCategory(db, 'cat_budget', (e) => log.push(e))).toEqual({ ok: true, archived: true });
        expect(db.get('SELECT archived FROM fin_categories WHERE id = ?', ['cat_budget'])).toEqual({ archived: 1 });
        expect(db.get('SELECT id FROM fin_budgets WHERE id = ?', ['bud1'])).toEqual({ id: 'bud1' });

        expect(deleteOps.deleteFinanceCategory(db, 'cat_rec', (e) => log.push(e))).toEqual({ ok: true, archived: true });
        expect(db.get('SELECT archived FROM fin_categories WHERE id = ?', ['cat_rec'])).toEqual({ archived: 1 });
        expect(db.get('SELECT id FROM fin_recurring WHERE id = ?', ['rec1'])).toEqual({ id: 'rec1' });

        expect(deleteOps.deleteFinanceCategory(db, 'group1', (e) => log.push(e))).toEqual({ ok: false, error: 'has_children' });
        expect(db.get('SELECT id FROM fin_categories WHERE id = ?', ['group1'])).toEqual({ id: 'group1' });

        expect(deleteOps.deleteFinanceCategory(db, 'cat_free', (e) => log.push(e))).toEqual({ ok: true, archived: false });
        expect(db.get('SELECT id FROM fin_categories WHERE id = ?', ['cat_free'])).toBeNull();

        expect(deleteOps.deleteFinanceCategory(db, 'missing', (e) => log.push(e))).toEqual({ ok: false, error: 'not_found' });
        expect(log).toHaveLength(0);
    });

    it('удаляет доску вместе с элементами в транзакции и откатывает элементы при ошибке', () => {
        insertBoard(db, 'b1');
        insertBoardItem(db, 'i1', 'b1');
        insertBoardItem(db, 'i2', 'b1');

        const log: unknown[] = [];
        expect(deleteOps.deleteBoardWithItems(db, 'b1', (e) => log.push(e))).toEqual({ ok: true });
        expect(db.all('SELECT id FROM boards WHERE id = ?', ['b1'])).toHaveLength(0);
        expect(db.all('SELECT id FROM board_items WHERE board_id = ?', ['b1'])).toHaveLength(0);

        expect(deleteOps.deleteBoardWithItems(db, 'missing', (e) => log.push(e))).toEqual({ ok: false, error: 'not_found' });

        // Ошибка при удалении самой доски откатывает уже выполненное удаление элементов.
        insertBoard(db, 'b2');
        insertBoardItem(db, 'i3', 'b2');
        const originalRun = db.run;
        const failingDeleteBoardDb = {
            ...db,
            run(sql: string, params?: unknown) {
                if (sql.startsWith('DELETE FROM boards')) throw new Error('simulated delete failure');
                return originalRun(sql, params);
            },
        };
        const result = deleteOps.deleteBoardWithItems(failingDeleteBoardDb as any, 'b2', (e) => log.push(e));
        expect(result).toEqual({ ok: false, error: 'db' });
        expect(log).toHaveLength(1);
        expect(db.get('SELECT id FROM boards WHERE id = ?', ['b2'])).toEqual({ id: 'b2' });
        expect(db.get('SELECT id FROM board_items WHERE id = ?', ['i3'])).toEqual({ id: 'i3' });
    });

    it('преобразует ошибки БД во всех финансовых удалениях в { ok:false, error:"db" } и логирует их', () => {
        insertAccount(db, 'acc_err');
        insertCategory(db, 'cat_err');
        insertBoard(db, 'b_err');
        const failingDb = {
            ...db,
            run(): never {
                throw new Error('simulated db error');
            },
        };

        const log: unknown[] = [];
        const expectDbError = (res: unknown) => {
            expect(res).toEqual({ ok: false, error: 'db' });
        };

        expectDbError(deleteOps.deleteGoal(failingDb as any, 'goal1', (e) => log.push(e)));
        expectDbError(deleteOps.deleteDebt(failingDb as any, 'debt1', (e) => log.push(e)));
        expectDbError(deleteOps.deleteRecurring(failingDb as any, 'rec1', (e) => log.push(e)));
        expectDbError(deleteOps.deleteBudget(failingDb as any, 'bud1', (e) => log.push(e)));
        expectDbError(deleteOps.deleteTransaction(failingDb as any, 'tx1', (e) => log.push(e)));
        expectDbError(deleteOps.deleteFinanceAccount(failingDb as any, 'acc_err', (e) => log.push(e)));
        expectDbError(deleteOps.deleteFinanceCategory(failingDb as any, 'cat_err', (e) => log.push(e)));
        expectDbError(deleteOps.deleteBoardWithItems(failingDb as any, 'b_err', (e) => log.push(e)));

        expect(log).toHaveLength(8);
        for (const err of log) {
            expect(String((err as Error).message)).toContain('simulated db error');
        }
    });
});
