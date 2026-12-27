'use strict';

// Полный JSON-backup Monolith (экспорт/импорт) + безопасная очистка данных.
//
// Формат v4 (текущий):
//   app: 'Monolith', version: 4, exportedAt
//   manifest: {
//     format: 'monolith-json-backup', version: 4, createdAt,
//     checksum — sha256 канонического JSON всего содержимого без manifest,
//     tables: { [table]: { count, sha256 } } — перечень данных и checksum,
//     files:  { [relativePath]: { size, sha256 } } — перечень файлов uploads
//   }
//   weather: содержимое weather.json или null
//   categories, notes, tasks, boards, board_items — строки таблиц
//   finance: { fin_settings, fin_currencies, fin_accounts, fin_categories,
//              fin_transactions, fin_budgets, fin_goals, fin_debts, fin_recurring }
//   learning: { learning_meta, learning_nodes, learning_chapters,
//               learning_links, learning_entity_links }
//   attachments, attachment_refs — строки таблиц вложений
//   images: { [relativePath]: base64 } — ВСЕ файлы каталога uploads,
//           включая legacy-файлы и content-addressed вложения attachments/**.
//   Большие файлы не пропускаются: они либо включаются полностью, либо экспорт
//   завершается структурированной ошибкой.
//
// Формат v3 (legacy, только импорт): без manifest/learning/attachments;
// weather/boards/board_items/images на верхнем уровне. Перед импортом он так же
// валидируется по схеме; отсутствующие новые секции считаются пустыми.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const BACKUP_FORMAT = 'monolith-json-backup';
const BACKUP_VERSION = 4;
const MAX_BACKUP_BYTES = 512 * 1024 * 1024; // 512 МБ JSON
const MAX_BACKUP_FILES = 10000;
const MAX_TABLE_ROWS = 1000000;

const FINANCE_TABLES = [
    'fin_settings',
    'fin_currencies',
    'fin_accounts',
    'fin_categories',
    'fin_transactions',
    'fin_budgets',
    'fin_goals',
    'fin_debts',
    'fin_recurring',
];
const FINANCE_DELETE_ORDER = FINANCE_TABLES.slice().reverse();

const LEARNING_TABLES = [
    'learning_meta',
    'learning_nodes',
    'learning_chapters',
    'learning_links',
    'learning_entity_links',
];

// Порядок вставки: родители раньше зависимых таблиц.
const TABLE_INSERT_ORDER = [
    'categories',
    'notes',
    'tasks',
    'boards',
    'board_items',
    ...FINANCE_TABLES,
    ...LEARNING_TABLES,
    'attachments',
    'attachment_refs',
];
const TABLE_DELETE_ORDER = TABLE_INSERT_ORDER.slice().reverse();

function isValidBase64(value) {
    if (typeof value !== 'string' || value.length % 4 !== 0) return false;
    let padding = 0;
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code === 61 /* '=' */) {
            padding += 1;
            if (padding > 2 || i < value.length - 2) return false;
            continue;
        }
        if (padding > 0) return false;
        const ok =
            (code >= 65 && code <= 90) ||
            (code >= 97 && code <= 122) ||
            (code >= 48 && code <= 57) ||
            code === 43 ||
            code === 47;
        if (!ok) return false;
    }
    return true;
}

class BackupError extends Error {
    constructor(code, message) {
        super(message || code);
        this.name = 'BackupError';
        this.code = code;
    }
}

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function canonicalize(value) {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (isPlainObject(value)) {
        const out = {};
        for (const key of Object.keys(value).sort()) {
            if (value[key] === undefined) continue;
            out[key] = canonicalize(value[key]);
        }
        return out;
    }
    return value;
}

function canonicalJson(value) {
    return JSON.stringify(canonicalize(value));
}

function sha256Buffer(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

function sha256String(value) {
    return sha256Buffer(Buffer.from(String(value), 'utf8'));
}

function canonicalHash(value) {
    return sha256String(canonicalJson(value));
}

function isSafeRelativePath(value) {
    if (typeof value !== 'string' || !value || value.length > 1024) return false;
    if (value.includes('\\') || value.includes('\u0000') || value.includes(':')) return false;
    if (value.startsWith('/') || value.endsWith('/')) return false;
    const parts = value.split('/');
    if (!parts.length) return false;
    for (const part of parts) {
        if (!part || part === '.' || part === '..') return false;
        for (let i = 0; i < part.length; i += 1) {
            const code = part.charCodeAt(i);
            if (code < 32 || code === 127) return false;
        }
    }
    return true;
}

function resolveUnder(rootDir, relativePath) {
    if (!isSafeRelativePath(relativePath)) return null;
    const root = path.resolve(rootDir);
    const absolute = path.resolve(root, ...relativePath.split('/'));
    if (absolute === root || !absolute.startsWith(root + path.sep)) return null;
    return absolute;
}

function isPrimitiveValue(value) {
    if (value === null) return true;
    if (typeof value === 'string') return true;
    if (typeof value === 'number') return Number.isFinite(value);
    return false;
}

function getExistingTables(db) {
    const rows = db.all("SELECT name FROM sqlite_master WHERE type = 'table'");
    return new Set(rows.map((row) => String(row.name)));
}

function getTableColumns(db, table) {
    const rows = db.all(`PRAGMA table_info(${table})`);
    return rows.map((row) => String(row.name));
}

function getAllowedColumnsMap(db, tables) {
    const map = new Map();
    const existing = getExistingTables(db);
    for (const table of tables) {
        if (!existing.has(table)) {
            map.set(table, new Set());
        } else {
            map.set(table, new Set(getTableColumns(db, table)));
        }
    }
    return { existing, columns: map };
}

function validateTableRows(table, rows, allowedColumns) {
    if (!Array.isArray(rows)) {
        throw new BackupError('invalid_backup', `Секция ${table} должна быть массивом`);
    }
    if (rows.length > MAX_TABLE_ROWS) {
        throw new BackupError('backup_too_large', `Слишком много строк в ${table}`);
    }
    if (rows.length && (!allowedColumns || allowedColumns.size === 0)) {
        throw new BackupError('table_missing', `В текущей БД отсутствует таблица ${table}`);
    }
    for (const row of rows) {
        if (!isPlainObject(row)) {
            throw new BackupError('invalid_backup', `Строка ${table} должна быть объектом`);
        }
        for (const key of Object.keys(row)) {
            if (!allowedColumns || !allowedColumns.has(key)) {
                throw new BackupError('invalid_column', `Недопустимая колонка ${table}.${key}`);
            }
            if (!isPrimitiveValue(row[key])) {
                throw new BackupError('invalid_backup', `Недопустимое значение ${table}.${key}`);
            }
        }
    }
}

function extractTables(raw) {
    function readArray(container, property, table) {
        const value = container ? container[property] : undefined;
        if (value === undefined) return [];
        if (!Array.isArray(value)) {
            throw new BackupError('invalid_backup', `Секция ${table} должна быть массивом`);
        }
        return value;
    }

    const finance = raw.finance === undefined ? {} : raw.finance;
    if (!isPlainObject(finance)) throw new BackupError('invalid_backup', 'finance должен быть объектом');
    const learning = raw.learning === undefined ? {} : raw.learning;
    if (!isPlainObject(learning)) throw new BackupError('invalid_backup', 'learning должен быть объектом');

    const tables = {
        categories: readArray(raw, 'categories', 'categories'),
        notes: readArray(raw, 'notes', 'notes'),
        tasks: readArray(raw, 'tasks', 'tasks'),
        boards: readArray(raw, 'boards', 'boards'),
        board_items: readArray(raw, 'board_items', 'board_items'),
        attachments: readArray(raw, 'attachments', 'attachments'),
        attachment_refs: readArray(raw, 'attachment_refs', 'attachment_refs'),
    };
    for (const table of FINANCE_TABLES) tables[table] = readArray(finance, table, table);
    for (const table of LEARNING_TABLES) tables[table] = readArray(learning, table, table);
    return tables;
}

function readTableRows(db, existing, table) {
    if (!existing.has(table)) return [];
    const rows = db.all(`SELECT * FROM ${table}`);
    return rows.map((row) => Object.assign({}, row));
}

function collectUploadFiles(uploadsDir, fsImpl) {
    const f = fsImpl || fs;
    const root = path.resolve(String(uploadsDir || ''));
    const files = new Map();
    let totalBytes = 0;

    if (!uploadsDir || !f.existsSync(root)) return files;

    function walk(dir, relParts) {
        const entries = f.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
            if (entry.isSymbolicLink()) continue;
            const nextParts = relParts.concat(entry.name);
            const rel = nextParts.join('/');
            if (entry.isDirectory()) {
                walk(path.join(dir, entry.name), nextParts);
                continue;
            }
            if (!entry.isFile()) continue;
            if (!isSafeRelativePath(rel)) {
                throw new BackupError('export_failed', `Недопустимый путь файла в uploads: ${rel}`);
            }
            const abs = path.join(dir, entry.name);
            let buffer;
            try {
                buffer = f.readFileSync(abs);
            } catch (_) {
                throw new BackupError('export_failed', `Не удалось прочитать файл uploads: ${rel}`);
            }
            totalBytes += buffer.length;
            if (totalBytes > MAX_BACKUP_BYTES) {
                throw new BackupError('backup_too_large', 'Размер файлов uploads превышает допустимый лимит backup');
            }
            files.set(rel, buffer);
        }
    }

    walk(root, []);
    return files;
}

function buildBackupPayload(options) {
    const opts = options || {};
    const db = opts.db;
    const fsImpl = opts.fsImpl || fs;
    if (!db) throw new BackupError('no_db', 'База данных недоступна');
    const exportedAt = opts.now || new Date().toISOString();

    const existing = getExistingTables(db);
    const tableRows = {};
    const manifestTables = {};
    for (const table of TABLE_INSERT_ORDER) {
        const rows = readTableRows(db, existing, table);
        tableRows[table] = rows;
        manifestTables[table] = { count: rows.length, sha256: canonicalHash(rows) };
    }

    const collected = collectUploadFiles(opts.uploadsDir, fsImpl);
    const images = {};
    const manifestFiles = {};
    for (const rel of Array.from(collected.keys()).sort()) {
        const buffer = collected.get(rel);
        images[rel] = buffer.toString('base64');
        manifestFiles[rel] = { size: buffer.length, sha256: sha256Buffer(buffer) };
    }

    const finance = {};
    for (const table of FINANCE_TABLES) finance[table] = tableRows[table];
    const learning = {};
    for (const table of LEARNING_TABLES) learning[table] = tableRows[table];

    const weather = opts.weather === undefined ? null : opts.weather;
    const content = {
        app: 'Monolith',
        version: BACKUP_VERSION,
        exportedAt,
        weather,
        categories: tableRows.categories,
        notes: tableRows.notes,
        tasks: tableRows.tasks,
        boards: tableRows.boards,
        board_items: tableRows.board_items,
        finance,
        learning,
        attachments: tableRows.attachments,
        attachment_refs: tableRows.attachment_refs,
        images,
    };
    const manifest = {
        format: BACKUP_FORMAT,
        version: BACKUP_VERSION,
        createdAt: exportedAt,
        checksum: canonicalHash(content),
        tables: manifestTables,
        files: manifestFiles,
    };
    return Object.assign({}, content, { manifest });
}

function decodeImages(rawImages, fsCheck) {
    if (!isPlainObject(rawImages)) {
        throw new BackupError('invalid_backup', 'images должен быть объектом');
    }
    const keys = Object.keys(rawImages);
    if (keys.length > MAX_BACKUP_FILES) {
        throw new BackupError('backup_too_large', 'Слишком много файлов в backup');
    }
    const decoded = new Map();
    let totalBytes = 0;
    for (const rel of keys) {
        if (!isSafeRelativePath(rel)) {
            throw new BackupError('invalid_path', `Недопустимый путь файла в backup: ${rel}`);
        }
        const value = rawImages[rel];
        if (!isValidBase64(value)) {
            throw new BackupError('invalid_file', `Файл ${rel} не является корректным base64`);
        }
        const buffer = Buffer.from(value, 'base64');
        totalBytes += buffer.length;
        if (totalBytes > MAX_BACKUP_BYTES) {
            throw new BackupError('backup_too_large', 'Распакованные файлы backup превышают лимит');
        }
        decoded.set(rel, {
            buffer,
            size: buffer.length,
            sha256: sha256Buffer(buffer),
        });
    }
    if (typeof fsCheck === 'function') fsCheck(decoded);
    return decoded;
}

function validateBackupPayload(raw, options) {
    const opts = options || {};
    const db = opts.db;
    if (!db) throw new BackupError('no_db', 'База данных недоступна');
    if (!isPlainObject(raw)) throw new BackupError('not-monolith', 'Файл не является backup Monolith');
    if (raw.app !== 'Monolith') throw new BackupError('not-monolith', 'Файл не является backup Monolith');

    const version = Number(raw.version);
    if (version !== 3 && version !== 4) {
        throw new BackupError('unsupported_version', 'Неподдерживаемая версия backup');
    }

    const manifest = raw.manifest;
    if (version === 4) {
        if (!isPlainObject(manifest) || manifest.format !== BACKUP_FORMAT || Number(manifest.version) !== BACKUP_VERSION) {
            throw new BackupError('invalid_manifest', 'Отсутствует или повреждён manifest backup');
        }
        if (typeof manifest.checksum !== 'string' || !manifest.checksum) {
            throw new BackupError('invalid_manifest', 'В manifest отсутствует checksum');
        }
        const contentForHash = Object.assign({}, raw);
        delete contentForHash.manifest;
        if (canonicalHash(contentForHash) !== manifest.checksum) {
            throw new BackupError('checksum_mismatch', 'Checksum backup не совпадает с содержимым');
        }
    }

    const tables = extractTables(raw);
    const { existing, columns } = getAllowedColumnsMap(db, TABLE_INSERT_ORDER);
    for (const table of TABLE_INSERT_ORDER) {
        validateTableRows(table, tables[table], columns.get(table));
    }

    const files = decodeImages(raw.images);

    if (version === 4) {
        if (!isPlainObject(manifest.files)) {
            throw new BackupError('invalid_manifest', 'В manifest отсутствует список files');
        }
        const manifestFileKeys = Object.keys(manifest.files).sort();
        const imageKeys = Array.from(files.keys()).sort();
        if (manifestFileKeys.length !== imageKeys.length) {
            throw new BackupError('invalid_file', 'Список файлов backup не совпадает с manifest');
        }
        for (let i = 0; i < imageKeys.length; i += 1) {
            const rel = imageKeys[i];
            if (manifestFileKeys[i] !== rel) {
                throw new BackupError('invalid_file', 'Список файлов backup не совпадает с manifest');
            }
            const entry = manifest.files[rel];
            const decoded = files.get(rel);
            if (
                !isPlainObject(entry) ||
                Number(entry.size) !== decoded.size ||
                typeof entry.sha256 !== 'string' ||
                entry.sha256 !== decoded.sha256
            ) {
                throw new BackupError('file_checksum_mismatch', `Checksum файла ${rel} не совпадает`);
            }
        }

        if (!isPlainObject(manifest.tables)) {
            throw new BackupError('invalid_manifest', 'В manifest отсутствует список tables');
        }
        const manifestTableKeys = Object.keys(manifest.tables).sort();
        const expectedTableKeys = TABLE_INSERT_ORDER.slice().sort();
        if (
            manifestTableKeys.length !== expectedTableKeys.length ||
            manifestTableKeys.some((key, index) => key !== expectedTableKeys[index])
        ) {
            throw new BackupError('invalid_manifest', 'Список таблиц backup не совпадает с форматом');
        }
        for (const table of TABLE_INSERT_ORDER) {
            const entry = manifest.tables[table];
            if (
                !isPlainObject(entry) ||
                Number(entry.count) !== tables[table].length ||
                typeof entry.sha256 !== 'string' ||
                entry.sha256 !== canonicalHash(tables[table])
            ) {
                throw new BackupError('table_checksum_mismatch', `Checksum таблицы ${table} не совпадает`);
            }
        }
    }

    if (raw.weather !== undefined && raw.weather !== null && !isPlainObject(raw.weather)) {
        throw new BackupError('invalid_backup', 'weather должен быть объектом или null');
    }

    // Проверка ссылок на вложения: каждая запись attachments указывает на
    // существующий файл из backup с совпадающими размером и sha256.
    const attachmentIds = new Set();
    for (const row of tables.attachments) {
        const id = row.id;
        const storageKey = row.storage_key;
        if (typeof id !== 'string' || !id) {
            throw new BackupError('invalid_backup', 'У вложения отсутствует id');
        }
        if (typeof storageKey !== 'string' || !isSafeRelativePath(storageKey)) {
            throw new BackupError('invalid_path', 'Некорректный путь вложения в backup');
        }
        const file = files.get(storageKey);
        if (!file) {
            throw new BackupError('missing_attachment_file', `В backup отсутствует файл вложения ${storageKey}`);
        }
        if (row.sha256 !== undefined && row.sha256 !== null && String(row.sha256) !== file.sha256) {
            throw new BackupError('attachment_checksum_mismatch', 'Checksum вложения не совпадает с файлом');
        }
        if (row.size !== undefined && row.size !== null && Number(row.size) !== file.size) {
            throw new BackupError('attachment_size_mismatch', 'Размер вложения не совпадает с файлом');
        }
        attachmentIds.add(id);
    }
    for (const row of tables.attachment_refs) {
        if (!attachmentIds.has(String(row.attachment_id))) {
            throw new BackupError('invalid_attachment_ref', 'Ссылка на вложение указывает на отсутствующую запись');
        }
    }

    return {
        ok: true,
        version,
        tables,
        files,
        weather: raw.weather === undefined ? null : raw.weather,
        dbTables: existing,
    };
}

function orderParentsFirst(rows) {
    if (!Array.isArray(rows) || rows.length < 2) return rows;
    const pending = rows.slice();
    const out = [];
    const known = new Set();
    while (pending.length) {
        let progressed = false;
        for (let i = 0; i < pending.length; ) {
            const row = pending[i];
            const parentId = row.parent_id;
            if (parentId === null || parentId === undefined || known.has(String(parentId))) {
                out.push(row);
                known.add(String(row.id));
                pending.splice(i, 1);
                progressed = true;
            } else {
                i += 1;
            }
        }
        if (!progressed) {
            // Циклы/битые ссылки не скрываем: оставшиеся строки вставит SQLite,
            // и при нарушении FK транзакция откатится с ошибкой.
            out.push(...pending);
            break;
        }
    }
    return out;
}

function insertTableRows(db, table, rows) {
    if (!rows || !rows.length) return 0;
    const cols = [];
    const seen = new Set();
    for (const row of rows) {
        for (const key of Object.keys(row)) {
            if (!seen.has(key)) {
                seen.add(key);
                cols.push(key);
            }
        }
    }
    if (!cols.length) {
        throw new BackupError('invalid_backup', `Строки ${table} не содержат колонок`);
    }

    const orderedRows = table === 'fin_categories' ? orderParentsFirst(rows) : rows;
    const quotedCols = cols.map((col) => `"${col.replace(/"/g, '""')}"`).join(',');
    const placeholders = cols.map(() => '?').join(',');
    // Намеренно без INSERT OR IGNORE: конфликт/нарушение ограничения должен
    // прервать всю транзакцию и вернуть ошибку, а не молча потерять строку.
    const sql = `INSERT INTO ${table} (${quotedCols}) VALUES (${placeholders})`;
    const stmt = typeof db.prepare === 'function' ? db.prepare(sql) : null;
    try {
        for (const row of orderedRows) {
            const values = cols.map((col) => (row[col] === undefined ? null : row[col]));
            if (stmt) stmt.run(values);
            else db.run(sql, values);
        }
    } finally {
        if (stmt && typeof stmt.free === 'function') stmt.free();
    }
    return orderedRows.length;
}

function importFinanceTables(db, finance) {
    if (!db) throw new BackupError('no_db', 'База данных недоступна');
    if (!isPlainObject(finance)) {
        throw new BackupError('invalid_backup', 'finance должен быть объектом');
    }
    const { existing, columns } = getAllowedColumnsMap(db, FINANCE_TABLES);
    const normalized = {};
    for (const table of FINANCE_TABLES) {
        const rows = finance[table] === undefined ? [] : finance[table];
        validateTableRows(table, rows, columns.get(table));
        normalized[table] = rows;
    }

    db.transaction(() => {
        for (const table of FINANCE_DELETE_ORDER) {
            if (existing.has(table)) db.run(`DELETE FROM ${table}`);
        }
        for (const table of FINANCE_TABLES) {
            if (existing.has(table)) insertTableRows(db, table, normalized[table]);
        }
    });
    return { ok: true };
}

function importBackup(options) {
    const opts = options || {};
    const db = opts.db;
    const f = opts.fsImpl || fs;
    const logError = typeof opts.logError === 'function' ? opts.logError : (err) => console.error('[Backup]', err);

    let normalized;
    try {
        normalized = validateBackupPayload(opts.raw, { db });
    } catch (err) {
        logError(err);
        return { ok: false, error: err instanceof BackupError ? err.code : 'invalid_backup' };
    }

    const uploadsRoot = path.resolve(String(opts.uploadsDir || ''));
    const parent = path.dirname(uploadsRoot);
    const suffix = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const stageDir = path.join(parent, `.monolith-import-stage-${suffix}`);
    const rollbackDir = path.join(parent, `.monolith-import-old-${suffix}`);
    const weatherFile = opts.weatherFile || null;

    let oldMoved = false;
    let newPlaced = false;
    let weatherChanged = false;
    let weatherExisted = false;
    let weatherPrevious = null;
    let weatherTmp = null;

    try {
        f.mkdirSync(parent, { recursive: true });
        f.mkdirSync(stageDir, { recursive: true });

        for (const [rel, file] of normalized.files) {
            const dest = resolveUnder(stageDir, rel);
            if (!dest) throw new BackupError('invalid_path', `Недопустимый путь файла: ${rel}`);
            f.mkdirSync(path.dirname(dest), { recursive: true });
            f.writeFileSync(dest, file.buffer);
        }

        if (f.existsSync(uploadsRoot)) {
            f.renameSync(uploadsRoot, rollbackDir);
            oldMoved = true;
        }
        f.renameSync(stageDir, uploadsRoot);
        newPlaced = true;

        if (weatherFile) {
            f.mkdirSync(path.dirname(weatherFile), { recursive: true });
            if (f.existsSync(weatherFile)) {
                weatherExisted = true;
                weatherPrevious = f.readFileSync(weatherFile);
            }
            weatherChanged = true;
            if (normalized.weather === null || normalized.weather === undefined) {
                if (weatherExisted) f.rmSync(weatherFile, { force: true });
            } else {
                weatherTmp = `${weatherFile}.tmp-${process.pid}-${Date.now()}`;
                f.writeFileSync(weatherTmp, JSON.stringify(normalized.weather, null, 2), 'utf8');
                f.renameSync(weatherTmp, weatherFile);
                weatherTmp = null;
            }
        }

        db.transaction(() => {
            for (const table of TABLE_DELETE_ORDER) {
                if (normalized.dbTables.has(table)) db.run(`DELETE FROM ${table}`);
            }
            for (const table of TABLE_INSERT_ORDER) {
                if (normalized.dbTables.has(table)) {
                    insertTableRows(db, table, normalized.tables[table]);
                }
            }
        });

        if (oldMoved) {
            try {
                f.rmSync(rollbackDir, { recursive: true, force: true });
            } catch (cleanupErr) {
                logError(cleanupErr);
            }
        }
        return { ok: true, version: normalized.version };
    } catch (err) {
        logError(err);
        let rollbackFailed = false;

        if (weatherChanged && weatherFile) {
            try {
                if (weatherTmp && f.existsSync(weatherTmp)) f.rmSync(weatherTmp, { force: true });
                if (weatherExisted) {
                    f.writeFileSync(weatherFile, weatherPrevious);
                } else if (f.existsSync(weatherFile)) {
                    f.rmSync(weatherFile, { force: true });
                }
            } catch (weatherRollbackErr) {
                rollbackFailed = true;
                logError(weatherRollbackErr);
            }
        }

        try {
            if (newPlaced && f.existsSync(uploadsRoot)) {
                f.rmSync(uploadsRoot, { recursive: true, force: true });
            }
            if (oldMoved && f.existsSync(rollbackDir)) {
                f.renameSync(rollbackDir, uploadsRoot);
            }
        } catch (filesRollbackErr) {
            rollbackFailed = true;
            logError(filesRollbackErr);
        }

        try {
            if (f.existsSync(stageDir)) f.rmSync(stageDir, { recursive: true, force: true });
        } catch (_) {}

        if (rollbackFailed) return { ok: false, error: 'rollback_failed' };
        return { ok: false, error: err instanceof BackupError ? err.code : 'import_failed' };
    }
}

function readWeatherForExport(weatherFile, fsImpl) {
    if (!weatherFile) return null;
    const f = fsImpl || fs;
    if (!f.existsSync(weatherFile)) return null;
    try {
        return JSON.parse(f.readFileSync(weatherFile, 'utf8'));
    } catch (_) {
        throw new BackupError('weather_read_failed', 'Не удалось прочитать weather.json для backup');
    }
}

function exportDataToFile(options) {
    const opts = options || {};
    const f = opts.fsImpl || fs;
    const logError = typeof opts.logError === 'function' ? opts.logError : (err) => console.error('[Export]', err);
    let tmpPath = null;
    try {
        if (!opts.filePath) throw new BackupError('export_failed', 'Не указан путь для backup');
        const weather = readWeatherForExport(opts.weatherFile, f);
        const payload = buildBackupPayload({
            db: opts.db,
            uploadsDir: opts.uploadsDir,
            weather,
            now: opts.now,
            fsImpl: f,
        });
        const serialized = JSON.stringify(payload, null, 2);
        tmpPath = `${opts.filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
        f.writeFileSync(tmpPath, serialized, 'utf8');
        f.renameSync(tmpPath, opts.filePath);
        tmpPath = null;
        return { ok: true, path: opts.filePath };
    } catch (err) {
        logError(err);
        if (tmpPath) {
            try {
                if (f.existsSync(tmpPath)) f.rmSync(tmpPath, { force: true });
            } catch (_) {}
        }
        return { ok: false, error: err instanceof BackupError ? err.code : 'export_failed' };
    }
}

function importDataFromFile(options) {
    const opts = options || {};
    const f = opts.fsImpl || fs;
    const logError = typeof opts.logError === 'function' ? opts.logError : (err) => console.error('[Import]', err);
    const maxBytes = Number.isFinite(Number(opts.maxBytes)) ? Number(opts.maxBytes) : MAX_BACKUP_BYTES;
    try {
        if (!opts.filePath) return { ok: false, error: 'read_failed' };
        let stat;
        try {
            stat = f.statSync(opts.filePath);
        } catch (err) {
            logError(err);
            return { ok: false, error: 'read_failed' };
        }
        if (!stat.isFile()) return { ok: false, error: 'not-monolith' };
        if (stat.size > maxBytes) return { ok: false, error: 'backup_too_large' };

        let text;
        try {
            text = f.readFileSync(opts.filePath, 'utf8');
        } catch (err) {
            logError(err);
            return { ok: false, error: 'read_failed' };
        }
        let raw;
        try {
            raw = JSON.parse(text);
        } catch (_) {
            return { ok: false, error: 'not-monolith' };
        }
        return importBackup({
            db: opts.db,
            uploadsDir: opts.uploadsDir,
            weatherFile: opts.weatherFile,
            raw,
            fsImpl: f,
            logError,
        });
    } catch (err) {
        logError(err);
        return { ok: false, error: 'import_failed' };
    }
}

function isWipeConfirmed(payload) {
    return !!(payload && payload.confirm === true);
}

function removeUserDataFiles(options) {
    const f = options.fsImpl || fs;
    const errors = [];
    const targets = [
        ['db', options.dbPath, { force: true }],
        ['db_wal', options.dbPath ? `${options.dbPath}-wal` : null, { force: true }],
        ['db_shm', options.dbPath ? `${options.dbPath}-shm` : null, { force: true }],
        ['weather', options.weatherFile || null, { force: true }],
    ];
    for (const [kind, target, rmOptions] of targets) {
        if (!target) continue;
        try {
            if (f.existsSync(target)) f.rmSync(target, rmOptions);
        } catch (err) {
            errors.push({ kind, message: err && err.message ? err.message : String(err) });
        }
    }
    if (options.uploadsDir) {
        try {
            if (f.existsSync(options.uploadsDir)) {
                f.rmSync(options.uploadsDir, { recursive: true, force: true });
            }
        } catch (err) {
            errors.push({ kind: 'uploads', message: err && err.message ? err.message : String(err) });
        }
        try {
            f.mkdirSync(options.uploadsDir, { recursive: true });
        } catch (err) {
            errors.push({ kind: 'uploads_dir', message: err && err.message ? err.message : String(err) });
        }
    }
    return { ok: errors.length === 0, errors };
}

function performWipe(options) {
    const opts = options || {};
    const f = opts.fsImpl || fs;
    const logError = typeof opts.logError === 'function' ? opts.logError : (err) => console.error('[Wipe]', err);

    try {
        if (typeof opts.resetCaches === 'function') opts.resetCaches();
    } catch (err) {
        logError(err);
    }
    if (typeof opts.closeDb === 'function') {
        try {
            opts.closeDb();
        } catch (err) {
            logError(err);
        }
    }

    const removal = removeUserDataFiles({
        dbPath: opts.dbPath,
        uploadsDir: opts.uploadsDir,
        weatherFile: opts.weatherFile,
        fsImpl: f,
    });
    if (!removal.ok) {
        for (const item of removal.errors) {
            logError(new Error(`wipe-all: не удалось очистить ${item.kind}: ${item.message}`));
        }
    }

    let reinitFailed = false;
    if (typeof opts.initDb === 'function') {
        try {
            opts.initDb();
        } catch (err) {
            reinitFailed = true;
            logError(err);
        }
    }

    if (!removal.ok) return { ok: false, error: 'wipe_failed' };
    if (reinitFailed) return { ok: false, error: 'reinit_failed' };
    return { ok: true };
}

module.exports = {
    BACKUP_FORMAT,
    BACKUP_VERSION,
    MAX_BACKUP_BYTES,
    FINANCE_TABLES,
    FINANCE_DELETE_ORDER,
    LEARNING_TABLES,
    TABLE_INSERT_ORDER,
    TABLE_DELETE_ORDER,
    BackupError,
    buildBackupPayload,
    validateBackupPayload,
    importBackup,
    importFinanceTables,
    exportDataToFile,
    importDataFromFile,
    isWipeConfirmed,
    removeUserDataFiles,
    performWipe,
    // для тестов/повторного использования
    canonicalHash,
    isSafeRelativePath,
};
