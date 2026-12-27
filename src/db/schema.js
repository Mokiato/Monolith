'use strict';

// Схема основной БД Monolith и версионируемые миграции (PRAGMA user_version).
// Модуль не зависит от Electron: принимает адаптер БД (all/get/run/exec/transaction),
// поэтому миграции и ссылочная целостность проверяются на временной БД в тестах.

const SCHEMA_VERSION = 2;

class SchemaError extends Error {
    constructor(code, message, cause) {
        super(message || code);
        this.name = 'SchemaError';
        this.code = code;
        if (cause !== undefined) this.cause = cause;
    }
}

function quoteIdent(value) {
    return `"${String(value).replace(/"/g, '""')}"`;
}

function boardItemsDdl(name) {
    return `CREATE TABLE IF NOT EXISTS ${name} (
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
        ord INTEGER NOT NULL DEFAULT 0,
        points TEXT,
        frame_id TEXT,
        rot REAL,
        sw REAL,
        from_id TEXT,
        to_id TEXT,
        align TEXT,
        note_id TEXT,
        meta TEXT,
        FOREIGN KEY(board_id) REFERENCES boards(id) ON DELETE CASCADE
    )`;
}

const CORE_TABLES = {
    categories: (name) => `CREATE TABLE IF NOT EXISTS ${name} (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        icon TEXT NOT NULL DEFAULT '📁',
        parent_id TEXT,
        is_system INTEGER NOT NULL DEFAULT 0,
        color TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    )`,
    notes: (name) => `CREATE TABLE IF NOT EXISTS ${name} (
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
        updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
        note_desc TEXT
    )`,
    tasks: (name) => `CREATE TABLE IF NOT EXISTS ${name} (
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
    )`,
    boards: (name) => `CREATE TABLE IF NOT EXISTS ${name} (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        icon TEXT NOT NULL DEFAULT '📋',
        color TEXT NOT NULL DEFAULT '#3b82f6',
        view_x REAL NOT NULL DEFAULT 0,
        view_y REAL NOT NULL DEFAULT 0,
        zoom REAL NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
        kind TEXT
    )`,
    board_items: boardItemsDdl,
};

// Финансовые FK намеренно с ON DELETE RESTRICT: удаление счёта/категории,
// на которые есть ссылки, запрещено на уровне БД (история операций сохраняется).
// Приложение при наличии ссылок переводит счёт/категорию в archived.
const FINANCE_TABLES = {
    fin_settings: (name) => `CREATE TABLE IF NOT EXISTS ${name} (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        base_currency TEXT NOT NULL DEFAULT 'RUB',
        created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    )`,
    fin_currencies: (name) => `CREATE TABLE IF NOT EXISTS ${name} (
        code TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        symbol TEXT NOT NULL,
        decimals INTEGER NOT NULL DEFAULT 2,
        rate_to_base REAL,
        is_active INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    )`,
    fin_accounts: (name) => `CREATE TABLE IF NOT EXISTS ${name} (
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
    )`,
    fin_categories: (name) => `CREATE TABLE IF NOT EXISTS ${name} (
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
    )`,
    fin_transactions: (name) => `CREATE TABLE IF NOT EXISTS ${name} (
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
        FOREIGN KEY(account_id) REFERENCES fin_accounts(id) ON DELETE RESTRICT,
        FOREIGN KEY(to_account_id) REFERENCES fin_accounts(id) ON DELETE RESTRICT,
        FOREIGN KEY(category_id) REFERENCES fin_categories(id) ON DELETE RESTRICT
    )`,
    fin_budgets: (name) => `CREATE TABLE IF NOT EXISTS ${name} (
        id TEXT PRIMARY KEY,
        category_id TEXT NOT NULL,
        period_type TEXT NOT NULL,
        period_start TEXT NOT NULL,
        period_end TEXT NOT NULL,
        limit_minor INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
        UNIQUE(category_id, period_start, period_end),
        FOREIGN KEY(category_id) REFERENCES fin_categories(id) ON DELETE RESTRICT
    )`,
    fin_goals: (name) => `CREATE TABLE IF NOT EXISTS ${name} (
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
    )`,
    fin_debts: (name) => `CREATE TABLE IF NOT EXISTS ${name} (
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
    )`,
    fin_recurring: (name) => `CREATE TABLE IF NOT EXISTS ${name} (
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
        FOREIGN KEY(account_id) REFERENCES fin_accounts(id) ON DELETE RESTRICT,
        FOREIGN KEY(category_id) REFERENCES fin_categories(id) ON DELETE RESTRICT
    )`,
};

const FINANCE_INDEX_SQL = [
    'CREATE INDEX IF NOT EXISTS idx_fin_tx_date ON fin_transactions(date)',
    'CREATE INDEX IF NOT EXISTS idx_fin_tx_type ON fin_transactions(type)',
    'CREATE INDEX IF NOT EXISTS idx_fin_tx_account ON fin_transactions(account_id)',
    'CREATE INDEX IF NOT EXISTS idx_fin_tx_to_account ON fin_transactions(to_account_id)',
    'CREATE INDEX IF NOT EXISTS idx_fin_tx_category ON fin_transactions(category_id)',
    'CREATE INDEX IF NOT EXISTS idx_fin_tx_base_amount ON fin_transactions(base_amount_minor)',
    'CREATE INDEX IF NOT EXISTS idx_fin_tx_created ON fin_transactions(created_at)',
    'CREATE INDEX IF NOT EXISTS idx_fin_cat_parent ON fin_categories(parent_id)',
    'CREATE INDEX IF NOT EXISTS idx_fin_cat_kind ON fin_categories(kind)',
    'CREATE INDEX IF NOT EXISTS idx_fin_budget_period ON fin_budgets(period_start, period_end)',
];

const LEGACY_COLUMN_MIGRATIONS = [
    { table: 'board_items', column: 'points', definition: 'TEXT' },
    { table: 'board_items', column: 'frame_id', definition: 'TEXT' },
    { table: 'notes', column: 'note_desc', definition: 'TEXT' },
    { table: 'board_items', column: 'rot', definition: 'REAL' },
    { table: 'board_items', column: 'sw', definition: 'REAL' },
    { table: 'board_items', column: 'from_id', definition: 'TEXT' },
    { table: 'board_items', column: 'to_id', definition: 'TEXT' },
    { table: 'board_items', column: 'align', definition: 'TEXT' },
    { table: 'board_items', column: 'note_id', definition: 'TEXT' },
    { table: 'boards', column: 'kind', definition: 'TEXT' },
    { table: 'board_items', column: 'meta', definition: 'TEXT' },
];

// Ожидаемые FK для таблиц, которые в старых БД были созданы без ON DELETE-действий
// (или board_items вообще без FK). Используется для безопасного rebuild.
const EXPECTED_FOREIGN_KEYS = {
    board_items: [
        { from: 'board_id', table: 'boards', to: 'id', on_delete: 'CASCADE' },
    ],
    fin_transactions: [
        { from: 'account_id', table: 'fin_accounts', to: 'id', on_delete: 'RESTRICT' },
        { from: 'to_account_id', table: 'fin_accounts', to: 'id', on_delete: 'RESTRICT' },
        { from: 'category_id', table: 'fin_categories', to: 'id', on_delete: 'RESTRICT' },
    ],
    fin_budgets: [
        { from: 'category_id', table: 'fin_categories', to: 'id', on_delete: 'RESTRICT' },
    ],
    fin_recurring: [
        { from: 'account_id', table: 'fin_accounts', to: 'id', on_delete: 'RESTRICT' },
        { from: 'category_id', table: 'fin_categories', to: 'id', on_delete: 'RESTRICT' },
    ],
};

const REBUILD_DDL = {
    board_items: boardItemsDdl,
    fin_transactions: FINANCE_TABLES.fin_transactions,
    fin_budgets: FINANCE_TABLES.fin_budgets,
    fin_recurring: FINANCE_TABLES.fin_recurring,
};

const REQUIRED_COLUMNS = {
    categories: ['id', 'name', 'icon', 'parent_id', 'is_system', 'color', 'created_at'],
    notes: [
        'id', 'title', 'content', 'category_id', 'icon', 'color', 'pinned', 'cover',
        'cover_x', 'cover_y', 'deleted', 'trash_from', 'created_at', 'updated_at', 'note_desc',
    ],
    tasks: ['id', 'title', 'date', 'start', 'end', 'desc', 'color', 'remind', 'done', 'created_at'],
    boards: ['id', 'name', 'icon', 'color', 'view_x', 'view_y', 'zoom', 'created_at', 'kind'],
    board_items: [
        'id', 'board_id', 'type', 'x', 'y', 'w', 'h', 'color', 'text', 'src', 'font_size', 'ord',
        'points', 'frame_id', 'rot', 'sw', 'from_id', 'to_id', 'align', 'note_id', 'meta',
    ],
    fin_settings: ['id', 'base_currency', 'created_at', 'updated_at'],
    fin_currencies: ['code', 'name', 'symbol', 'decimals', 'rate_to_base', 'is_active', 'updated_at'],
    fin_accounts: [
        'id', 'name', 'type', 'currency', 'starting_balance_minor', 'icon', 'color',
        'archived', 'sort_order', 'created_at', 'updated_at',
    ],
    fin_categories: [
        'id', 'parent_id', 'name', 'icon', 'kind', 'is_group', 'color', 'archived',
        'sort_order', 'created_at', 'updated_at',
    ],
    fin_transactions: [
        'id', 'date', 'type', 'amount_minor', 'currency', 'base_amount_minor', 'account_id',
        'to_account_id', 'category_id', 'comment', 'created_at', 'updated_at',
    ],
    fin_budgets: [
        'id', 'category_id', 'period_type', 'period_start', 'period_end', 'limit_minor',
        'created_at', 'updated_at',
    ],
    fin_goals: [
        'id', 'title', 'target_minor', 'currency', 'saved_minor', 'deadline', 'color',
        'archived', 'created_at', 'updated_at',
    ],
    fin_debts: [
        'id', 'title', 'total_minor', 'currency', 'paid_minor', 'direction', 'due_date',
        'counterpart', 'archived', 'created_at', 'updated_at',
    ],
    fin_recurring: [
        'id', 'title', 'amount_minor', 'currency', 'type', 'category_id', 'account_id',
        'period_type', 'day_of_month', 'day_of_week', 'next_due_date', 'active',
        'last_manual_date', 'created_at', 'updated_at',
    ],
};

function getTableColumns(db, table) {
    return db.all(`PRAGMA table_info(${table})`).map((row) => String(row.name));
}

function tableExists(db, table) {
    return db.all(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
        [table]
    ).length > 0;
}

function ensureFinanceIndexes(db) {
    for (const sql of FINANCE_INDEX_SQL) db.run(sql);
}

// CORE_TABLES/FINANCE_TABLES хранят фабрики DDL: для CREATE TABLE нужно имя,
// а для rebuild — временное имя. Поэтому ниже используется явный вызов с именем.
function ensureCoreTables(db) {
    for (const [name, factory] of Object.entries(CORE_TABLES)) {
        db.run(factory(name));
    }
}

function ensureFinanceTables(db) {
    for (const [name, factory] of Object.entries(FINANCE_TABLES)) {
        db.run(factory(name));
    }
    ensureFinanceIndexes(db);
}

function getUserVersion(db) {
    const row = db.all('PRAGMA user_version')[0];
    return Number(row && row.user_version ? row.user_version : 0);
}

function setUserVersion(db, version) {
    const numeric = Number(version);
    if (!Number.isInteger(numeric) || numeric < 0) {
        throw new SchemaError('invalid_schema_version', `Некорректная версия схемы: ${version}`);
    }
    db.exec(`PRAGMA user_version = ${numeric}`);
}

function hasExpectedForeignKeys(db, table, expected) {
    const actual = db.all(`PRAGMA foreign_key_list(${table})`).map((row) => ({
        from: String(row.from),
        table: String(row.table),
        to: String(row.to),
        on_delete: String(row.on_delete || '').toUpperCase(),
    }));
    return expected.every((exp) =>
        actual.some((act) =>
            act.from === exp.from &&
            act.table === exp.table &&
            act.to === exp.to &&
            act.on_delete === exp.on_delete
        )
    );
}

function rebuildTableWithForeignKeys(db, table) {
    const factory = REBUILD_DDL[table];
    if (!factory) {
        throw new SchemaError('migration_failed', `Нет DDL для пересборки таблицы ${table}`);
    }

    const tmp = `${table}__schema_tmp`;
    db.run(`DROP TABLE IF EXISTS ${tmp}`);
    db.run(factory(tmp));

    const oldColumns = getTableColumns(db, table);
    const targetColumns = getTableColumns(db, tmp);
    const unknownColumns = oldColumns.filter((col) => !targetColumns.includes(col));
    if (unknownColumns.length > 0) {
        throw new SchemaError(
            'incompatible_schema',
            `Таблица ${table} содержит неизвестные колонки: ${unknownColumns.join(', ')}`
        );
    }
    if (oldColumns.length === 0) {
        throw new SchemaError('migration_failed', `Таблица ${table} не найдена для пересборки`);
    }

    const copyColumns = targetColumns.filter((col) => oldColumns.includes(col));
    const columnList = copyColumns.map(quoteIdent).join(', ');
    db.run(`INSERT INTO ${quoteIdent(tmp)} (${columnList}) SELECT ${columnList} FROM ${quoteIdent(table)}`);
    db.run(`DROP TABLE ${quoteIdent(table)}`);
    db.run(`ALTER TABLE ${quoteIdent(tmp)} RENAME TO ${quoteIdent(table)}`);
}

function migrateLegacyColumns(db) {
    for (const spec of LEGACY_COLUMN_MIGRATIONS) {
        if (!tableExists(db, spec.table)) {
            throw new SchemaError(
                'migration_failed',
                `Таблица ${spec.table} отсутствует при добавлении колонки ${spec.column}`
            );
        }
        const columns = getTableColumns(db, spec.table);
        if (columns.includes(spec.column)) continue;
        try {
            db.run(`ALTER TABLE ${spec.table} ADD COLUMN ${spec.column} ${spec.definition}`);
        } catch (err) {
            throw new SchemaError(
                'migration_failed',
                `Не удалось добавить колонку ${spec.table}.${spec.column}: ${err && err.message ? err.message : err}`,
                err
            );
        }
        const after = getTableColumns(db, spec.table);
        if (!after.includes(spec.column)) {
            throw new SchemaError(
                'migration_failed',
                `После ALTER TABLE отсутствует колонка ${spec.table}.${spec.column}`
            );
        }
    }
}

function migrateForeignKeys(db) {
    ensureCoreTables(db);
    ensureFinanceTables(db);

    for (const [table, expected] of Object.entries(EXPECTED_FOREIGN_KEYS)) {
        if (!tableExists(db, table)) {
            throw new SchemaError('migration_failed', `Таблица ${table} отсутствует при миграции FK`);
        }
        if (!hasExpectedForeignKeys(db, table, expected)) {
            rebuildTableWithForeignKeys(db, table);
        }
    }
    ensureFinanceIndexes(db);
}

const MIGRATIONS = [
    { version: 1, name: 'core_columns', up: migrateLegacyColumns },
    { version: 2, name: 'foreign_keys', up: migrateForeignKeys },
];

function verifyRequiredColumns(db) {
    for (const [table, required] of Object.entries(REQUIRED_COLUMNS)) {
        if (!tableExists(db, table)) {
            throw new SchemaError('incompatible_schema', `Отсутствует обязательная таблица схемы: ${table}`);
        }
        const columns = getTableColumns(db, table);
        const missing = required.filter((col) => !columns.includes(col));
        if (missing.length > 0) {
            throw new SchemaError(
                'incompatible_schema',
                `Критическая несовместимость схемы: в таблице ${table} отсутствуют колонки ${missing.join(', ')}`
            );
        }
    }
}

function defaultLogError(err) {
    console.error(err);
}

function runSchemaMigrations(db, options) {
    const opts = options || {};
    const logError = typeof opts.logError === 'function' ? opts.logError : defaultLogError;

    let currentVersion;
    try {
        currentVersion = getUserVersion(db);
    } catch (err) {
        const wrapped = new SchemaError(
            'schema_version_read_failed',
            `Не удалось прочитать версию схемы: ${err && err.message ? err.message : err}`,
            err
        );
        logError(wrapped);
        throw wrapped;
    }

    if (currentVersion > SCHEMA_VERSION) {
        const err = new SchemaError(
            'schema_too_new',
            `Версия схемы БД (${currentVersion}) новее поддерживаемой приложением (${SCHEMA_VERSION})`
        );
        logError(err);
        throw err;
    }

    // Для пересборки таблиц с новыми FK внешние ключи должны быть выключены;
    // после миграций enableForeignKeys() включает их и фиксирует старые нарушения.
    db.exec('PRAGMA foreign_keys = OFF');

    const applied = [];
    for (const migration of MIGRATIONS) {
        if (migration.version <= currentVersion) continue;
        try {
            db.transaction(() => {
                migration.up(db);
                setUserVersion(db, migration.version);
            });
            applied.push(migration.version);
        } catch (err) {
            const wrapped = err instanceof SchemaError && err.code === 'migration_failed'
                ? err
                : new SchemaError(
                    'migration_failed',
                    `Миграция схемы v${migration.version} (${migration.name}) не выполнена: ` +
                    `${err && err.message ? err.message : err}`,
                    err
                );
            logError(wrapped);
            throw wrapped;
        }
    }

    try {
        verifyRequiredColumns(db);
    } catch (err) {
        const wrapped = err instanceof SchemaError
            ? err
            : new SchemaError('incompatible_schema', String(err && err.message ? err.message : err), err);
        logError(wrapped);
        throw wrapped;
    }

    return { ok: true, version: getUserVersion(db), applied };
}

function enableForeignKeys(db, options) {
    const opts = options || {};
    const logError = typeof opts.logError === 'function' ? opts.logError : defaultLogError;

    db.exec('PRAGMA foreign_keys = ON');
    const state = db.all('PRAGMA foreign_keys')[0];
    if (!state || Number(state.foreign_keys) !== 1) {
        const err = new SchemaError(
            'foreign_keys_unavailable',
            'Не удалось включить PRAGMA foreign_keys: ссылочная целостность не гарантирована'
        );
        logError(err);
        throw err;
    }

    // Уже существующие нарушения не удаляем автоматически: фиксируем их в логе.
    // Новые недопустимые записи отклоняются SQLite, т.к. FK включены.
    const violations = db.all('PRAGMA foreign_key_check') || [];
    if (violations.length > 0) {
        const sample = violations.slice(0, 20).map((v) => ({
            table: v.table,
            rowid: v.rowid,
            parent: v.parent,
        }));
        logError(new Error(
            `[DB] foreign_key_check: найдено ${violations.length} существующих нарушений FK ` +
            `(записи сохранены, автоудаление не выполняется): ${JSON.stringify(sample)}`
        ));
    }

    return { ok: true, foreignKeys: true, violationCount: violations.length };
}

module.exports = {
    SCHEMA_VERSION,
    SchemaError,
    CORE_TABLES,
    FINANCE_TABLES,
    LEGACY_COLUMN_MIGRATIONS,
    EXPECTED_FOREIGN_KEYS,
    REQUIRED_COLUMNS,
    ensureCoreTables,
    ensureFinanceIndexes,
    ensureFinanceTables,
    getUserVersion,
    setUserVersion,
    runSchemaMigrations,
    verifyRequiredColumns,
    enableForeignKeys,
};
