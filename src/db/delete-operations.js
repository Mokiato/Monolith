'use strict';

// Безопасные удаления для финансов и досок.
// - проверяют число реально изменённых строк (отсутствующая запись => not_found);
// - переводят ошибки БД в структурированный результат и логируют их;
// - финансовые сущности со ссылками не удаляются физически (архивируются/запрещаются);
// - доска удаляется вместе с элементами в одной транзакции.

function logError(log, err) {
    try {
        if (typeof log === 'function') log(err);
        else console.error(err);
    } catch (_) {
        // логирование не должно ломать возврат ошибки
    }
}

function normalizeId(id) {
    if (id === null || id === undefined) return '';
    return String(id);
}

function changedRows(result) {
    if (!result) return 0;
    const changes = Number(result.changes);
    return Number.isFinite(changes) ? changes : 0;
}

function deleteSimple(db, table, id, log) {
    if (!db) return { ok: false, error: 'no_db' };
    const rowId = normalizeId(id);
    try {
        const result = db.run(`DELETE FROM ${table} WHERE id = ?`, [rowId]);
        if (changedRows(result) === 0) {
            return { ok: false, error: 'not_found' };
        }
        return { ok: true };
    } catch (err) {
        logError(log, err);
        return { ok: false, error: 'db' };
    }
}

function deleteGoal(db, id, log) {
    return deleteSimple(db, 'fin_goals', id, log);
}

function deleteDebt(db, id, log) {
    return deleteSimple(db, 'fin_debts', id, log);
}

function deleteRecurring(db, id, log) {
    return deleteSimple(db, 'fin_recurring', id, log);
}

function deleteBudget(db, id, log) {
    return deleteSimple(db, 'fin_budgets', id, log);
}

function deleteTransaction(db, id, log) {
    return deleteSimple(db, 'fin_transactions', id, log);
}

function countRows(db, sql, params) {
    const row = db.all(sql, params)[0];
    const count = Number(row && row.c);
    return Number.isFinite(count) ? count : 0;
}

function deleteFinanceAccount(db, id, log) {
    if (!db) return { ok: false, error: 'no_db' };
    const accountId = normalizeId(id);
    try {
        const account = db.all('SELECT id FROM fin_accounts WHERE id = ?', [accountId])[0];
        if (!account) return { ok: false, error: 'not_found' };

        const txCount = countRows(
            db,
            'SELECT COUNT(*) AS c FROM fin_transactions WHERE account_id = ? OR to_account_id = ?',
            [accountId, accountId]
        );
        const recurringCount = countRows(
            db,
            'SELECT COUNT(*) AS c FROM fin_recurring WHERE account_id = ?',
            [accountId]
        );

        if (txCount > 0 || recurringCount > 0) {
            const result = db.run(
                "UPDATE fin_accounts SET archived = 1, updated_at = datetime('now','localtime') WHERE id = ?",
                [accountId]
            );
            if (changedRows(result) === 0) return { ok: false, error: 'not_found' };
            return { ok: true, archived: true };
        }

        const result = db.run('DELETE FROM fin_accounts WHERE id = ?', [accountId]);
        if (changedRows(result) === 0) return { ok: false, error: 'not_found' };
        return { ok: true, archived: false };
    } catch (err) {
        logError(log, err);
        return { ok: false, error: 'db' };
    }
}

function deleteFinanceCategory(db, id, log) {
    if (!db) return { ok: false, error: 'no_db' };
    const categoryId = normalizeId(id);
    try {
        const category = db.all('SELECT * FROM fin_categories WHERE id = ?', [categoryId])[0];
        if (!category) return { ok: false, error: 'not_found' };

        if (category.is_group) {
            const kids = countRows(
                db,
                'SELECT COUNT(*) AS c FROM fin_categories WHERE parent_id = ? AND archived = 0',
                [categoryId]
            );
            if (kids > 0) return { ok: false, error: 'has_children' };
        }

        const txCount = countRows(
            db,
            'SELECT COUNT(*) AS c FROM fin_transactions WHERE category_id = ?',
            [categoryId]
        );
        const budgetCount = countRows(
            db,
            'SELECT COUNT(*) AS c FROM fin_budgets WHERE category_id = ?',
            [categoryId]
        );
        const recurringCount = countRows(
            db,
            'SELECT COUNT(*) AS c FROM fin_recurring WHERE category_id = ?',
            [categoryId]
        );

        if (txCount > 0 || budgetCount > 0 || recurringCount > 0) {
            const result = db.run(
                "UPDATE fin_categories SET archived = 1, updated_at = datetime('now','localtime') WHERE id = ?",
                [categoryId]
            );
            if (changedRows(result) === 0) return { ok: false, error: 'not_found' };
            return { ok: true, archived: true };
        }

        const result = db.run('DELETE FROM fin_categories WHERE id = ?', [categoryId]);
        if (changedRows(result) === 0) return { ok: false, error: 'not_found' };
        return { ok: true, archived: false };
    } catch (err) {
        logError(log, err);
        return { ok: false, error: 'db' };
    }
}

function deleteBoardWithItems(db, id, log) {
    if (!db) return { ok: false, error: 'no_db' };
    const boardId = normalizeId(id);
    try {
        return db.transaction(() => {
            const board = db.all('SELECT id FROM boards WHERE id = ?', [boardId])[0];
            if (!board) return { ok: false, error: 'not_found' };

            db.run('DELETE FROM board_items WHERE board_id = ?', [boardId]);
            const result = db.run('DELETE FROM boards WHERE id = ?', [boardId]);
            if (changedRows(result) === 0) {
                // Откатываем удаление элементов, если сама доска уже исчезла.
                throw new Error(`DELETE FROM boards affected 0 rows for board ${boardId}`);
            }
            return { ok: true };
        });
    } catch (err) {
        logError(log, err);
        return { ok: false, error: 'db' };
    }
}

module.exports = {
    deleteGoal,
    deleteDebt,
    deleteRecurring,
    deleteBudget,
    deleteTransaction,
    deleteFinanceAccount,
    deleteFinanceCategory,
    deleteBoardWithItems,
    // экспорт для тестов/повторного использования
    deleteSimple,
    changedRows,
};
