import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import schema from './schema';
import { createTestDb, type TestDb } from './test-db';

// Схема «до Этапа 5»: без note_desc/kind/доп. колонок board_items и без ON DELETE у финансовых FK.
const LEGACY_SCHEMA_SQL = `
CREATE TABLE categories (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    icon TEXT NOT NULL DEFAULT '📁',
    parent_id TEXT,
    is_system INTEGER NOT NULL DEFAULT 0,
    color TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE notes (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    category_id TEXT,
    icon TEXT NOT NULL DEFAULT '📄',
    color TEXT NOT NULL DEFAULT '#3498db',
    pinned INTEGER NOT NULL DEFAULT 0,
    cover TEXT,
    cover_x INTEGER NOT NULL DEFAULT 50,
    cover_y INTEGER NOT NULL DEFAULT 50,
    deleted INTEGER NOT NULL DEFAULT 0,
    trash_from TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    date TEXT NOT NULL,
    "start" TEXT NOT NULL,
    "end" TEXT,
    "desc" TEXT,
    color TEXT NOT NULL DEFAULT '#e74c3c',
    remind INTEGER NOT NULL DEFAULT 10,
    done INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE boards (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    icon TEXT NOT NULL DEFAULT '📋',
    color TEXT NOT NULL DEFAULT '#3b82f6',
    view_x REAL NOT NULL DEFAULT 0,
    view_y REAL NOT NULL DEFAULT 0,
    zoom REAL NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE board_items (
    id TEXT PRIMARY KEY,
    board_id TEXT NOT NULL,
    type TEXT NOT NULL,
    x REAL NOT NULL,
    y REAL NOT NULL,
    w REAL NOT NULL,
    h REAL NOT NULL,
    color TEXT NOT NULL DEFAULT '#fbbf24',
    text TEXT NOT NULL DEFAULT '',
    src TEXT,
    font_size INTEGER NOT NULL DEFAULT 16,
    ord INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE fin_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    base_currency TEXT NOT NULL DEFAULT 'RUB',
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE fin_currencies (
    code TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    symbol TEXT NOT NULL,
    decimals INTEGER NOT NULL DEFAULT 2,
    rate_to_base REAL,
    is_active INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE fin_accounts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    currency TEXT NOT NULL,
    starting_balance_minor INTEGER NOT NULL DEFAULT 0,
    icon TEXT,
    color TEXT,
    archived INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE fin_categories (
    id TEXT PRIMARY KEY,
    parent_id TEXT,
    name TEXT NOT NULL,
    icon TEXT NOT NULL DEFAULT '📁',
    kind TEXT NOT NULL,
    is_group INTEGER NOT NULL DEFAULT 0,
    color TEXT,
    archived INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    FOREIGN KEY(parent_id) REFERENCES fin_categories(id) ON DELETE SET NULL
);
CREATE TABLE fin_transactions (
    id TEXT PRIMARY KEY,
    date TEXT NOT NULL,
    type TEXT NOT NULL,
    amount_minor INTEGER NOT NULL,
    currency TEXT NOT NULL,
    base_amount_minor INTEGER,
    account_id TEXT NOT NULL,
    to_account_id TEXT,
    category_id TEXT,
    comment TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    FOREIGN KEY(account_id) REFERENCES fin_accounts(id),
    FOREIGN KEY(to_account_id) REFERENCES fin_accounts(id),
    FOREIGN KEY(category_id) REFERENCES fin_categories(id)
);
CREATE TABLE fin_budgets (
    id TEXT PRIMARY KEY,
    category_id TEXT NOT NULL,
    period_type TEXT NOT NULL,
    period_start TEXT NOT NULL,
    period_end TEXT NOT NULL,
    limit_minor INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    UNIQUE(category_id, period_start, period_end),
    FOREIGN KEY(category_id) REFERENCES fin_categories(id)
);
CREATE TABLE fin_goals (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    target_minor INTEGER NOT NULL,
    currency TEXT NOT NULL,
    saved_minor INTEGER NOT NULL DEFAULT 0,
    deadline TEXT,
    color TEXT,
    archived INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE fin_debts (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    total_minor INTEGER NOT NULL,
    currency TEXT NOT NULL,
    paid_minor INTEGER NOT NULL DEFAULT 0,
    direction TEXT NOT NULL,
    due_date TEXT,
    counterpart TEXT,
    archived INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE fin_recurring (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    amount_minor INTEGER NOT NULL,
    currency TEXT NOT NULL,
    type TEXT NOT NULL,
    category_id TEXT,
    account_id TEXT NOT NULL,
    period_type TEXT NOT NULL,
    day_of_month INTEGER,
    day_of_week INTEGER,
    next_due_date TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    last_manual_date TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    FOREIGN KEY(account_id) REFERENCES fin_accounts(id),
    FOREIGN KEY(category_id) REFERENCES fin_categories(id)
);
`;

function columns(db: TestDb, table: string): string[] {
    return db.all(`PRAGMA table_info(${table})`).map((row: any) => String(row.name));
}

function fkList(db: TestDb, table: string): any[] {
    return db.all(`PRAGMA foreign_key_list(${table})`).map((row: any) => ({
        from: String(row.from),
        table: String(row.table),
        on_delete: String(row.on_delete || '').toUpperCase(),
    }));
}

function createLegacyDb(): TestDb {
    const db = createTestDb();
    db.exec(LEGACY_SCHEMA_SQL);
    return db;
}

function seedLegacyData(db: TestDb): void {
    db.run('INSERT INTO categories (id, name) VALUES (?, ?)', ['cat1', 'Папка']);
    db.run(
        'INSERT INTO notes (id, title, content, category_id) VALUES (?, ?, ?, ?)',
        ['n1', 'Заметка', 'Текст', 'cat1']
    );
    db.run('INSERT INTO boards (id, name) VALUES (?, ?)', ['b1', 'Доска']);
    db.run(
        'INSERT INTO board_items (id, board_id, type, x, y, w, h, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ['bi1', 'b1', 'note', 10, 20, 100, 50, 'Карточка']
    );
    db.run('INSERT INTO fin_accounts (id, name, type, currency) VALUES (?, ?, ?, ?)', ['acc1', 'Счёт', 'cash', 'RUB']);
    db.run('INSERT INTO fin_categories (id, name, kind) VALUES (?, ?, ?)', ['fc1', 'Категория', 'expense']);
    db.run(
        'INSERT INTO fin_transactions (id, date, type, amount_minor, currency, account_id, category_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ['tx1', '2026-01-10', 'expense', 1500, 'RUB', 'acc1', 'fc1']
    );
    db.run(
        'INSERT INTO fin_budgets (id, category_id, period_type, period_start, period_end, limit_minor) VALUES (?, ?, ?, ?, ?, ?)',
        ['bud1', 'fc1', 'month', '2026-01-01', '2026-01-31', 10000]
    );
    db.run(
        'INSERT INTO fin_recurring (id, title, amount_minor, currency, type, category_id, account_id, period_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ['rec1', 'Платёж', 500, 'RUB', 'expense', 'fc1', 'acc1', 'month']
    );
}

function createCurrentSchema(db: TestDb): void {
    schema.ensureCoreTables(db);
    schema.ensureFinanceTables(db);
    schema.runSchemaMigrations(db, { logError: () => {} });
    schema.enableForeignKeys(db, { logError: () => {} });
}

let db: TestDb;

beforeEach(() => {
    db = createTestDb();
});

afterEach(() => {
    try {
        db.close();
    } catch (_) {
        // уже закрыта
    }
});

describe('схема БД и версионируемые миграции', () => {
    it('создаёт свежую схему и проставляет user_version', () => {
        const errors: unknown[] = [];
        schema.ensureCoreTables(db);
        schema.ensureFinanceTables(db);

        const result = schema.runSchemaMigrations(db, { logError: (err: unknown) => errors.push(err) });
        expect(result).toEqual({ ok: true, version: schema.SCHEMA_VERSION, applied: [1, 2] });
        expect(schema.getUserVersion(db)).toBe(schema.SCHEMA_VERSION);
        expect(errors).toHaveLength(0);

        const fk = schema.enableForeignKeys(db, { logError: (err: unknown) => errors.push(err) });
        expect(fk).toEqual({ ok: true, foreignKeys: true, violationCount: 0 });
        expect(errors).toHaveLength(0);
        expect(Number(db.get('PRAGMA foreign_keys')?.foreign_keys)).toBe(1);

        expect(() => schema.verifyRequiredColumns(db)).not.toThrow();
        expect(db.all("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_fin_tx_account'")).toHaveLength(1);

        // Повторный запуск миграций не применяет их заново.
        const second = schema.runSchemaMigrations(db, { logError: (err: unknown) => errors.push(err) });
        expect(second).toEqual({ ok: true, version: schema.SCHEMA_VERSION, applied: [] });
        expect(errors).toHaveLength(0);
    });

    it('мигрирует старую БД: добавляет колонки, сохраняет данные и заменяет FK на RESTRICT/CASCADE', () => {
        db.close();
        db = createLegacyDb();
        seedLegacyData(db);

        const errors: unknown[] = [];
        schema.ensureCoreTables(db);
        schema.ensureFinanceTables(db);
        const result = schema.runSchemaMigrations(db, { logError: (err: unknown) => errors.push(err) });
        expect(result).toEqual({ ok: true, version: schema.SCHEMA_VERSION, applied: [1, 2] });
        expect(schema.getUserVersion(db)).toBe(schema.SCHEMA_VERSION);

        const fk = schema.enableForeignKeys(db, { logError: (err: unknown) => errors.push(err) });
        expect(fk.violationCount).toBe(0);
        expect(errors).toHaveLength(0);

        // Добавленные legacy-колонки.
        expect(columns(db, 'notes')).toContain('note_desc');
        expect(columns(db, 'boards')).toContain('kind');
        expect(columns(db, 'board_items')).toEqual(expect.arrayContaining([
            'points', 'frame_id', 'rot', 'sw', 'from_id', 'to_id', 'align', 'note_id', 'meta',
        ]));

        // Данные сохранены после пересборки таблиц.
        expect(db.get('SELECT title, content FROM notes WHERE id = ?', ['n1'])).toEqual({ title: 'Заметка', content: 'Текст' });
        expect(db.get('SELECT name FROM boards WHERE id = ?', ['b1'])).toEqual({ name: 'Доска' });
        expect(db.get('SELECT text FROM board_items WHERE id = ?', ['bi1'])).toEqual({ text: 'Карточка' });
        expect(db.get('SELECT amount_minor FROM fin_transactions WHERE id = ?', ['tx1'])).toEqual({ amount_minor: 1500 });
        expect(db.get('SELECT limit_minor FROM fin_budgets WHERE id = ?', ['bud1'])).toEqual({ limit_minor: 10000 });
        expect(db.get('SELECT title FROM fin_recurring WHERE id = ?', ['rec1'])).toEqual({ title: 'Платёж' });

        // Временных таблиц после rebuild не осталось.
        expect(db.all("SELECT name FROM sqlite_master WHERE name LIKE '%__schema_tmp'")).toHaveLength(0);

        // Новые FK-действия.
        expect(fkList(db, 'board_items')).toEqual(expect.arrayContaining([
            expect.objectContaining({ from: 'board_id', table: 'boards', on_delete: 'CASCADE' }),
        ]));
        const txFks = fkList(db, 'fin_transactions');
        expect(txFks).toEqual(expect.arrayContaining([
            expect.objectContaining({ from: 'account_id', table: 'fin_accounts', on_delete: 'RESTRICT' }),
            expect.objectContaining({ from: 'to_account_id', table: 'fin_accounts', on_delete: 'RESTRICT' }),
            expect.objectContaining({ from: 'category_id', table: 'fin_categories', on_delete: 'RESTRICT' }),
        ]));
        expect(fkList(db, 'fin_budgets')).toEqual(expect.arrayContaining([
            expect.objectContaining({ from: 'category_id', table: 'fin_categories', on_delete: 'RESTRICT' }),
        ]));
        expect(fkList(db, 'fin_recurring')).toEqual(expect.arrayContaining([
            expect.objectContaining({ from: 'account_id', table: 'fin_accounts', on_delete: 'RESTRICT' }),
            expect.objectContaining({ from: 'category_id', table: 'fin_categories', on_delete: 'RESTRICT' }),
        ]));

        // Ссылочные ограничения реально работают: счёт с историей операций не удаляется.
        expect(() => db.run('DELETE FROM fin_accounts WHERE id = ?', ['acc1'])).toThrow(/FOREIGN KEY/i);

        // Удаление доски каскадно удаляет её элементы.
        db.run('DELETE FROM boards WHERE id = ?', ['b1']);
        expect(db.all('SELECT id FROM board_items WHERE board_id = ?', ['b1'])).toHaveLength(0);
    });

    it('логирует ошибку ALTER TABLE, откатывает миграцию и не повышает user_version', () => {
        db.close();
        db = createLegacyDb();
        seedLegacyData(db);

        const originalRun = db.run;
        (db as any).run = (sql: string, params?: unknown) => {
            if (sql.includes('ALTER TABLE notes ADD COLUMN note_desc')) {
                throw new Error('simulated ALTER failure');
            }
            return originalRun(sql, params);
        };

        const errors: unknown[] = [];
        let caught: any = null;
        try {
            schema.runSchemaMigrations(db, { logError: (err: unknown) => errors.push(err) });
        } catch (err) {
            caught = err;
        }

        expect(caught).toBeInstanceOf(schema.SchemaError);
        expect(caught.code).toBe('migration_failed');
        expect(caught.message).toContain('notes.note_desc');
        expect(errors).toHaveLength(1);
        expect(errors[0]).toBe(caught);

        // Транзакция v1 откатила и уже добавленные колонки, и user_version.
        expect(schema.getUserVersion(db)).toBe(0);
        expect(columns(db, 'notes')).not.toContain('note_desc');
        expect(columns(db, 'board_items')).not.toContain('points');
        expect(db.get('SELECT title FROM notes WHERE id = ?', ['n1'])).toEqual({ title: 'Заметка' });
    });

    it('отказывается открывать БД с более новой версией схемы', () => {
        schema.setUserVersion(db, schema.SCHEMA_VERSION + 10);
        const errors: unknown[] = [];
        let caught: any = null;
        try {
            schema.runSchemaMigrations(db, { logError: (err: unknown) => errors.push(err) });
        } catch (err) {
            caught = err;
        }

        expect(caught).toBeInstanceOf(schema.SchemaError);
        expect(caught.code).toBe('schema_too_new');
        expect(errors).toHaveLength(1);
        expect(schema.getUserVersion(db)).toBe(schema.SCHEMA_VERSION + 10);
    });

    it('включает FK при существующих нарушениях, логирует их и отклоняет новые недопустимые записи', () => {
        schema.ensureCoreTables(db);
        schema.ensureFinanceTables(db);

        // FK выключены: создаём старые orphan-записи.
        db.run(
            `INSERT INTO fin_transactions (id, date, type, amount_minor, currency, account_id, category_id)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            ['tx_orphan', '2026-01-10', 'expense', 100, 'RUB', 'missing_acc', 'missing_cat']
        );
        db.run(
            `INSERT INTO board_items (id, board_id, type, x, y, w, h)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            ['bi_orphan', 'missing_board', 'note', 0, 0, 10, 10]
        );

        const errors: unknown[] = [];
        const result = schema.enableForeignKeys(db, { logError: (err: unknown) => errors.push(err) });

        expect(result.ok).toBe(true);
        expect(result.foreignKeys).toBe(true);
        expect(result.violationCount).toBeGreaterThanOrEqual(2);
        expect(Number(db.get('PRAGMA foreign_keys')?.foreign_keys)).toBe(1);

        expect(errors).toHaveLength(1);
        const message = String((errors[0] as Error).message);
        expect(message).toContain('foreign_key_check');
        expect(message).toContain('записи сохранены');
        expect(message).toContain('fin_transactions');
        expect(message).toContain('board_items');

        // Старые orphan-записи не удаляются автоматически.
        expect(db.get('SELECT id FROM fin_transactions WHERE id = ?', ['tx_orphan'])).toEqual({ id: 'tx_orphan' });
        expect(db.get('SELECT id FROM board_items WHERE id = ?', ['bi_orphan'])).toEqual({ id: 'bi_orphan' });

        // Новые недопустимые записи отклоняются SQLite.
        expect(() =>
            db.run(
                `INSERT INTO fin_transactions (id, date, type, amount_minor, currency, account_id)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                ['tx_new_bad', '2026-01-10', 'expense', 100, 'RUB', 'missing_acc']
            )
        ).toThrow(/FOREIGN KEY/i);
        expect(() =>
            db.run(
                `INSERT INTO board_items (id, board_id, type, x, y, w, h)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                ['bi_new_bad', 'missing_board', 'note', 0, 0, 10, 10]
            )
        ).toThrow(/FOREIGN KEY/i);

        // Корректная запись с существующим родителем проходит.
        db.run('INSERT INTO boards (id, name) VALUES (?, ?)', ['b_valid', 'Доска']);
        db.run(
            `INSERT INTO board_items (id, board_id, type, x, y, w, h)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            ['bi_valid', 'b_valid', 'note', 0, 0, 10, 10]
        );
        expect(db.get('SELECT id FROM board_items WHERE id = ?', ['bi_valid'])).toEqual({ id: 'bi_valid' });
    });

    it('main.js применяет миграции до включения FK и останавливает запуск при ошибке схемы', () => {
        const mainSource = fs.readFileSync(path.resolve(__dirname, '..', 'main.js'), 'utf8');
        expect(mainSource).toContain('schema.runSchemaMigrations(db, { logError: logCrash })');
        expect(mainSource).toContain('schema.enableForeignKeys(db, { logError: logCrash })');
        expect(mainSource.indexOf('schema.runSchemaMigrations')).toBeLessThan(mainSource.indexOf('schema.enableForeignKeys'));
        expect(mainSource).toContain('dialog.showErrorBox(');
        expect(mainSource).toContain('Запуск остановлен');
        expect(mainSource).toMatch(/app\.quit\(\);\s*return;/);
        // Пустых catch вокруг ALTER TABLE больше нет.
        expect(mainSource).not.toMatch(/ALTER TABLE[\s\S]{0,160}catch\s*\([^)]*\)\s*\{\s*\}/);
    });
});
