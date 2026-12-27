// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import backupIo from './backup-io';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS categories (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, icon TEXT NOT NULL DEFAULT '📁',
  parent_id TEXT, is_system INTEGER NOT NULL DEFAULT 0, color TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL DEFAULT '',
  category_id TEXT, icon TEXT NOT NULL DEFAULT '📄', color TEXT NOT NULL DEFAULT '#3498db',
  pinned INTEGER NOT NULL DEFAULT 0, cover TEXT, cover_x INTEGER NOT NULL DEFAULT 50,
  cover_y INTEGER NOT NULL DEFAULT 50, deleted INTEGER NOT NULL DEFAULT 0,
  trash_from TEXT, note_desc TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, date TEXT NOT NULL, "start" TEXT NOT NULL,
  "end" TEXT, "desc" TEXT, color TEXT NOT NULL DEFAULT '#e74c3c',
  remind INTEGER NOT NULL DEFAULT 10, done INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS boards (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, icon TEXT NOT NULL DEFAULT '📋',
  color TEXT NOT NULL DEFAULT '#3b82f6', view_x REAL NOT NULL DEFAULT 0,
  view_y REAL NOT NULL DEFAULT 0, zoom REAL NOT NULL DEFAULT 1, kind TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS board_items (
  id TEXT PRIMARY KEY, board_id TEXT NOT NULL, type TEXT NOT NULL,
  x REAL NOT NULL, y REAL NOT NULL, w REAL NOT NULL, h REAL NOT NULL,
  color TEXT NOT NULL DEFAULT '#fbbf24', text TEXT NOT NULL DEFAULT '',
  src TEXT, font_size INTEGER NOT NULL DEFAULT 16, ord INTEGER NOT NULL DEFAULT 0,
  points TEXT, frame_id TEXT, rot REAL, sw REAL, from_id TEXT, to_id TEXT,
  align TEXT, note_id TEXT, meta TEXT
);
CREATE TABLE IF NOT EXISTS fin_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1), base_currency TEXT NOT NULL DEFAULT 'RUB',
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS fin_currencies (
  code TEXT PRIMARY KEY, name TEXT NOT NULL, symbol TEXT NOT NULL,
  decimals INTEGER NOT NULL DEFAULT 2, rate_to_base REAL,
  is_active INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS fin_accounts (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, currency TEXT NOT NULL,
  starting_balance_minor INTEGER NOT NULL DEFAULT 0, icon TEXT, color TEXT,
  archived INTEGER NOT NULL DEFAULT 0, sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS fin_categories (
  id TEXT PRIMARY KEY, parent_id TEXT, name TEXT NOT NULL,
  icon TEXT NOT NULL DEFAULT '📁', kind TEXT NOT NULL,
  is_group INTEGER NOT NULL DEFAULT 0, color TEXT,
  archived INTEGER NOT NULL DEFAULT 0, sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  FOREIGN KEY(parent_id) REFERENCES fin_categories(id) ON DELETE SET NULL
);
CREATE TABLE IF NOT EXISTS fin_transactions (
  id TEXT PRIMARY KEY, date TEXT NOT NULL, type TEXT NOT NULL,
  amount_minor INTEGER NOT NULL, currency TEXT NOT NULL, base_amount_minor INTEGER,
  account_id TEXT NOT NULL, to_account_id TEXT, category_id TEXT, comment TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  FOREIGN KEY(account_id) REFERENCES fin_accounts(id),
  FOREIGN KEY(to_account_id) REFERENCES fin_accounts(id),
  FOREIGN KEY(category_id) REFERENCES fin_categories(id)
);
CREATE TABLE IF NOT EXISTS fin_budgets (
  id TEXT PRIMARY KEY, category_id TEXT NOT NULL, period_type TEXT NOT NULL,
  period_start TEXT NOT NULL, period_end TEXT NOT NULL, limit_minor INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE(category_id, period_start, period_end),
  FOREIGN KEY(category_id) REFERENCES fin_categories(id)
);
CREATE TABLE IF NOT EXISTS fin_goals (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, target_minor INTEGER NOT NULL,
  currency TEXT NOT NULL, saved_minor INTEGER NOT NULL DEFAULT 0,
  deadline TEXT, color TEXT, archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS fin_debts (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, total_minor INTEGER NOT NULL,
  currency TEXT NOT NULL, paid_minor INTEGER NOT NULL DEFAULT 0,
  direction TEXT NOT NULL, due_date TEXT, counterpart TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS fin_recurring (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, amount_minor INTEGER NOT NULL,
  currency TEXT NOT NULL, type TEXT NOT NULL, category_id TEXT,
  account_id TEXT NOT NULL, period_type TEXT NOT NULL,
  day_of_month INTEGER, day_of_week INTEGER, next_due_date TEXT,
  active INTEGER NOT NULL DEFAULT 1, last_manual_date TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  FOREIGN KEY(account_id) REFERENCES fin_accounts(id),
  FOREIGN KEY(category_id) REFERENCES fin_categories(id)
);
CREATE TABLE IF NOT EXISTS learning_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1), format_version INTEGER NOT NULL DEFAULT 1,
  source_updated_at TEXT, source_theme TEXT, source_format TEXT NOT NULL DEFAULT 'learnnow',
  imported_at TEXT, extra_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS learning_nodes (
  id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', subtitle TEXT NOT NULL DEFAULT '',
  icon TEXT NOT NULL DEFAULT '', icon_color TEXT NOT NULL DEFAULT '',
  x REAL NOT NULL DEFAULT 0, y REAL NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0, extra_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS learning_links (
  id TEXT PRIMARY KEY, from_node_id TEXT NOT NULL, to_node_id TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0, extra_json TEXT NOT NULL DEFAULT '{}',
  FOREIGN KEY(from_node_id) REFERENCES learning_nodes(id) ON DELETE CASCADE,
  FOREIGN KEY(to_node_id) REFERENCES learning_nodes(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS learning_chapters (
  id TEXT NOT NULL, node_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
  done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
  content TEXT NOT NULL DEFAULT '', sort_order INTEGER NOT NULL DEFAULT 0,
  extra_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (node_id, id),
  FOREIGN KEY(node_id) REFERENCES learning_nodes(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS learning_entity_links (
  id TEXT PRIMARY KEY, node_id TEXT NOT NULL, chapter_id TEXT,
  target_type TEXT NOT NULL CHECK (target_type IN ('note', 'task')),
  target_id TEXT NOT NULL, link_type TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  FOREIGN KEY(node_id) REFERENCES learning_nodes(id) ON DELETE CASCADE,
  FOREIGN KEY(node_id, chapter_id) REFERENCES learning_chapters(node_id, id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY, storage_key TEXT NOT NULL UNIQUE, mime TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size > 0), sha256 TEXT NOT NULL UNIQUE,
  original_name TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS attachment_refs (
  attachment_id TEXT NOT NULL, owner_type TEXT NOT NULL, owner_id TEXT NOT NULL,
  field TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  PRIMARY KEY (attachment_id, owner_type, owner_id, field),
  FOREIGN KEY(attachment_id) REFERENCES attachments(id) ON DELETE CASCADE
);
`;

const tempRoots: string[] = [];

function makeTempRoot(prefix = 'monolith-backup-test-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
}

afterEach(() => {
    for (const dir of tempRoots.splice(0)) {
        try {
            fs.rmSync(dir, { recursive: true, force: true });
        } catch (_) {}
    }
});

function createTestDb(filePath = ':memory:') {
    if (filePath !== ':memory:') fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const raw = new DatabaseSync(filePath);
    raw.exec('PRAGMA foreign_keys = ON');
    raw.exec(SCHEMA_SQL);
    let depth = 0;

    const adapter = {
        raw,
        all(sql: string, params: unknown[] = []) {
            return raw.prepare(sql).all(...params).map((row) => Object.assign({}, row));
        },
        get(sql: string, params: unknown[] = []) {
            const row = raw.prepare(sql).get(...params);
            return row ? Object.assign({}, row) : null;
        },
        run(sql: string, params: unknown[] = []) {
            return raw.prepare(sql).run(...params);
        },
        prepare(sql: string) {
            return {
                run(params: unknown[] = []) {
                    return raw.prepare(sql).run(...params);
                },
                free() {},
            };
        },
        transaction<T>(fn: () => T): T {
            const outer = depth === 0;
            const savepoint = `sp_${depth}`;
            raw.exec(outer ? 'BEGIN' : `SAVEPOINT ${savepoint}`);
            depth += 1;
            try {
                const result = fn();
                raw.exec(outer ? 'COMMIT' : `RELEASE ${savepoint}`);
                return result;
            } catch (err) {
                try {
                    raw.exec(outer ? 'ROLLBACK' : `ROLLBACK TO ${savepoint}`);
                } catch (_) {}
                if (!outer) {
                    try {
                        raw.exec(`RELEASE ${savepoint}`);
                    } catch (_) {}
                }
                throw err;
            } finally {
                depth -= 1;
            }
        },
        close() {
            try {
                raw.close();
            } catch (_) {}
        },
    };
    return adapter;
}

function sha256(buffer: Buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

function seedData(db: ReturnType<typeof createTestDb>, uploadsDir: string) {
    fs.mkdirSync(path.join(uploadsDir, 'attachments', 'ab'), { recursive: true });
    fs.mkdirSync(path.join(uploadsDir, 'legacy'), { recursive: true });

    const legacyText = Buffer.from('legacy image bytes', 'utf8');
    const bigFile = Buffer.alloc(11 * 1024 * 1024, 7); // > старых 10 МБ
    const attachmentFile = Buffer.from('attachment bytes for backup', 'utf8');
    fs.writeFileSync(path.join(uploadsDir, 'legacy', 'note-image.txt'), legacyText);
    fs.writeFileSync(path.join(uploadsDir, 'legacy', 'big.bin'), bigFile);
    fs.writeFileSync(path.join(uploadsDir, 'attachments', 'ab', 'hash.bin'), attachmentFile);

    const attachmentSha = sha256(attachmentFile);
    db.run(
        "INSERT INTO attachments (id,storage_key,mime,size,sha256,original_name) VALUES (?,?,?,?,?,?)",
        ['att-0123456789abcdef0123456789abcdef', 'attachments/ab/hash.bin', 'image/png', attachmentFile.length, attachmentSha, 'pic.png']
    );

    db.run(
        "INSERT INTO categories (id,name,icon,parent_id,is_system,color) VALUES (?,?,?,?,?,?)",
        ['c1', 'Работа', '📁', null, 0, '#ff0000']
    );
    db.run(
        "INSERT INTO notes (id,title,content,category_id,icon,color,pinned,cover,cover_x,cover_y,deleted,trash_from,note_desc) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        ['n1', 'Заметка 1', '<p>Текст</p>', 'c1', '📄', '#3498db', 1, null, 50, 50, 0, null, 'desc']
    );
    db.run(
        'INSERT INTO tasks (id,title,date,"start","end","desc",color,remind,done) VALUES (?,?,?,?,?,?,?,?,?)',
        ['t1', 'Задача', '2026-12-27', '10:00', '11:00', 'описание', '#e74c3c', 10, 0]
    );
    db.run(
        "INSERT INTO boards (id,name,icon,color,view_x,view_y,zoom,kind) VALUES (?,?,?,?,?,?,?,?)",
        ['b1', 'Доска', '📋', '#3b82f6', 10, 20, 1.5, 'canvas']
    );
    db.run(
        "INSERT INTO board_items (id,board_id,type,x,y,w,h,color,text,src,font_size,ord,points,meta) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        ['bi1', 'b1', 'sticky', 1, 2, 100, 80, '#fbbf24', 'Стикер', null, 16, 0, null, null]
    );
    db.run('INSERT INTO fin_settings (id,base_currency) VALUES (1,?)', ['RUB']);
    db.run(
        "INSERT INTO fin_accounts (id,name,type,currency,starting_balance_minor,icon,color,archived,sort_order) VALUES (?,?,?,?,?,?,?,?,?)",
        ['a1', 'Наличные', 'cash', 'RUB', 1000, null, null, 0, 0]
    );
    db.run(
        "INSERT INTO fin_categories (id,parent_id,name,icon,kind,is_group,color,archived,sort_order) VALUES (?,?,?,?,?,?,?,?,?)",
        ['fc1', null, 'Еда', '🍎', 'expense', 0, '#ff9500', 0, 0]
    );
    db.run(
        "INSERT INTO fin_transactions (id,date,type,amount_minor,currency,base_amount_minor,account_id,to_account_id,category_id,comment) VALUES (?,?,?,?,?,?,?,?,?,?)",
        ['ft1', '2026-12-27', 'expense', 500, 'RUB', 500, 'a1', null, 'fc1', 'обед']
    );
    db.run(
        "INSERT INTO learning_nodes (id,title,subtitle,icon,icon_color,x,y,sort_order,extra_json) VALUES (?,?,?,?,?,?,?,?,?)",
        ['ln1', 'Узел', 'Подзаголовок', '📘', '#000000', 10, 20, 0, '{}']
    );
    db.run(
        "INSERT INTO learning_chapters (id,node_id,title,done,content,sort_order,extra_json) VALUES (?,?,?,?,?,?,?)",
        ['lc1', 'ln1', 'Глава', 1, '<p>Контент</p>', 0, '{}']
    );
    db.run(
        "INSERT INTO learning_entity_links (id,node_id,chapter_id,target_type,target_id,link_type) VALUES (?,?,?,?,?,?)",
        ['le1', 'ln1', 'lc1', 'note', 'n1', 'related']
    );
    db.run(
        "INSERT INTO attachment_refs (attachment_id,owner_type,owner_id,field) VALUES (?,?,?,?)",
        ['att-0123456789abcdef0123456789abcdef', 'note', 'n1', 'content']
    );

    return { legacyText, bigFile, attachmentFile };
}

function insertExtraUiRows(db: ReturnType<typeof createTestDb>) {
    db.run(
        "INSERT INTO categories (id,name,icon,parent_id,is_system,color) VALUES (?,?,?,?,?,?)",
        ['stale-cat', 'Старая категория', '📁', null, 0, null]
    );
    db.run(
        "INSERT INTO notes (id,title,content,category_id,icon,color,pinned,cover,cover_x,cover_y,deleted,trash_from,note_desc) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        ['stale-note', 'Старая заметка', 'old', null, '📄', '#3498db', 0, null, 50, 50, 0, null, null]
    );
}

describe('backup-io: полный backup v4, manifest и безопасный импорт', () => {
    it('экспортирует все данные и файлы (включая >10 МБ и вложения) и восстанавливает в чистую БД', () => {
        const root = makeTempRoot();
        const uploads = path.join(root, 'uploads');
        const weatherFile = path.join(root, 'weather.json');
        const backupFile = path.join(root, 'backup.json');
        fs.mkdirSync(root, { recursive: true });
        fs.writeFileSync(weatherFile, JSON.stringify({ city: 'Самара' }), 'utf8');

        const sourceDb = createTestDb(':memory:');
        const seeded = seedData(sourceDb, uploads);

        const exported = backupIo.exportDataToFile({
            db: sourceDb,
            uploadsDir: uploads,
            weatherFile,
            filePath: backupFile,
            now: '2026-12-27T00:00:00.000Z',
            logError: () => {},
        });
        expect(exported).toEqual({ ok: true, path: backupFile });

        const raw = JSON.parse(fs.readFileSync(backupFile, 'utf8'));
        expect(raw.app).toBe('Monolith');
        expect(raw.version).toBe(4);
        expect(raw.manifest.format).toBe('monolith-json-backup');
        expect(raw.manifest.version).toBe(4);
        expect(raw.manifest.checksum).toMatch(/^[a-f0-9]{64}$/);
        expect(raw.manifest.tables.notes.count).toBe(1);
        expect(raw.manifest.tables.boards.count).toBe(1);
        expect(raw.manifest.files['legacy/big.bin'].size).toBe(11 * 1024 * 1024);
        expect(raw.manifest.files['attachments/ab/hash.bin'].size).toBe(seeded.attachmentFile.length);
        expect(raw.images['legacy/big.bin']).toBeTruthy();
        expect(raw.images['attachments/ab/hash.bin']).toBeTruthy();
        expect(raw.images['legacy/note-image.txt']).toBeTruthy();
        expect(raw.weather).toEqual({ city: 'Самара' });

        // Целевая БД с чужими данными и файлами — импорт должен заменить всё.
        const targetDb = createTestDb(':memory:');
        insertExtraUiRows(targetDb);
        const targetUploads = path.join(root, 'target-uploads');
        fs.mkdirSync(targetUploads, { recursive: true });
        fs.writeFileSync(path.join(targetUploads, 'stale.txt'), 'stale');
        const targetWeather = path.join(root, 'target-weather.json');
        fs.writeFileSync(targetWeather, JSON.stringify({ city: 'Москва' }), 'utf8');

        const imported = backupIo.importDataFromFile({
            db: targetDb,
            uploadsDir: targetUploads,
            weatherFile: targetWeather,
            filePath: backupFile,
            logError: () => {},
        });
        expect(imported).toEqual({ ok: true, version: 4 });

        expect(targetDb.all('SELECT id,title FROM notes')).toEqual([
            expect.objectContaining({ id: 'n1', title: 'Заметка 1' }),
        ]);
        expect(targetDb.get("SELECT id FROM notes WHERE id='stale-note'")).toBeNull();
        expect(targetDb.get("SELECT id FROM categories WHERE id='stale-cat'")).toBeNull();
        expect(targetDb.get('SELECT COUNT(*) AS c FROM boards').c).toBe(1);
        expect(targetDb.get('SELECT COUNT(*) AS c FROM board_items').c).toBe(1);
        expect(targetDb.get("SELECT comment FROM fin_transactions WHERE id='ft1'").comment).toBe('обед');
        expect(targetDb.get("SELECT title FROM learning_nodes WHERE id='ln1'").title).toBe('Узел');
        expect(targetDb.get('SELECT COUNT(*) AS c FROM attachments').c).toBe(1);
        expect(targetDb.get('SELECT COUNT(*) AS c FROM attachment_refs').c).toBe(1);
        expect(JSON.parse(fs.readFileSync(targetWeather, 'utf8'))).toEqual({ city: 'Самара' });

        expect(fs.existsSync(path.join(targetUploads, 'stale.txt'))).toBe(false);
        expect(fs.readFileSync(path.join(targetUploads, 'legacy', 'note-image.txt')).equals(seeded.legacyText)).toBe(true);
        expect(fs.readFileSync(path.join(targetUploads, 'legacy', 'big.bin')).equals(seeded.bigFile)).toBe(true);
        expect(fs.readFileSync(path.join(targetUploads, 'attachments', 'ab', 'hash.bin')).equals(seeded.attachmentFile)).toBe(true);

        sourceDb.close();
        targetDb.close();
    });

    it('отклоняет повреждённый backup (checksum) и не меняет исходные данные и файлы', () => {
        const root = makeTempRoot();
        const uploads = path.join(root, 'uploads');
        const weatherFile = path.join(root, 'weather.json');
        const backupFile = path.join(root, 'backup.json');
        fs.writeFileSync(weatherFile, JSON.stringify({ city: 'Самара' }), 'utf8');

        const sourceDb = createTestDb(':memory:');
        seedData(sourceDb, uploads);
        expect(backupIo.exportDataToFile({
            db: sourceDb,
            uploadsDir: uploads,
            weatherFile,
            filePath: backupFile,
            logError: () => {},
        }).ok).toBe(true);

        const raw = JSON.parse(fs.readFileSync(backupFile, 'utf8'));
        raw.notes[0].title = 'Взломано';
        raw.images['legacy/note-image.txt'] = Buffer.from('подменено').toString('base64');
        const tamperedFile = path.join(root, 'tampered.json');
        fs.writeFileSync(tamperedFile, JSON.stringify(raw), 'utf8');

        const targetDb = createTestDb(':memory:');
        insertExtraUiRows(targetDb);
        const targetUploads = path.join(root, 'target-uploads');
        fs.mkdirSync(targetUploads, { recursive: true });
        fs.writeFileSync(path.join(targetUploads, 'keep.txt'), 'keep');
        const targetWeather = path.join(root, 'target-weather.json');
        fs.writeFileSync(targetWeather, JSON.stringify({ city: 'Москва' }), 'utf8');

        const result = backupIo.importDataFromFile({
            db: targetDb,
            uploadsDir: targetUploads,
            weatherFile: targetWeather,
            filePath: tamperedFile,
            logError: () => {},
        });
        expect(result.ok).toBe(false);
        expect(result.error).toBe('checksum_mismatch');
        expect(targetDb.get("SELECT title FROM notes WHERE id='stale-note'").title).toBe('Старая заметка');
        expect(fs.readFileSync(path.join(targetUploads, 'keep.txt'), 'utf8')).toBe('keep');
        expect(JSON.parse(fs.readFileSync(targetWeather, 'utf8'))).toEqual({ city: 'Москва' });

        // Повреждённый JSON возвращает структурированный ответ, не бросает исключение.
        const brokenFile = path.join(root, 'broken.json');
        fs.writeFileSync(brokenFile, '{ not json', 'utf8');
        expect(backupIo.importDataFromFile({
            db: targetDb,
            uploadsDir: targetUploads,
            weatherFile: targetWeather,
            filePath: brokenFile,
            logError: () => {},
        })).toEqual({ ok: false, error: 'not-monolith' });

        // Слишком большой файл отклоняется до чтения.
        expect(backupIo.importDataFromFile({
            db: targetDb,
            uploadsDir: targetUploads,
            weatherFile: targetWeather,
            filePath: backupFile,
            maxBytes: 10,
            logError: () => {},
        })).toEqual({ ok: false, error: 'backup_too_large' });

        expect(targetDb.get('SELECT COUNT(*) AS c FROM notes').c).toBe(1);
        sourceDb.close();
        targetDb.close();
    });

    it('при ошибке записи файла в staging не меняет БД, старые файлы и погоду', () => {
        const root = makeTempRoot();
        const uploads = path.join(root, 'uploads');
        const weatherFile = path.join(root, 'weather.json');
        const backupFile = path.join(root, 'backup.json');
        fs.writeFileSync(weatherFile, JSON.stringify({ city: 'Самара' }), 'utf8');
        const sourceDb = createTestDb(':memory:');
        seedData(sourceDb, uploads);
        expect(backupIo.exportDataToFile({
            db: sourceDb,
            uploadsDir: uploads,
            weatherFile,
            filePath: backupFile,
            logError: () => {},
        }).ok).toBe(true);

        const targetDb = createTestDb(':memory:');
        insertExtraUiRows(targetDb);
        const targetUploads = path.join(root, 'target-uploads');
        fs.mkdirSync(targetUploads, { recursive: true });
        fs.writeFileSync(path.join(targetUploads, 'keep.txt'), 'keep');
        const targetWeather = path.join(root, 'target-weather.json');
        fs.writeFileSync(targetWeather, JSON.stringify({ city: 'Москва' }), 'utf8');

        const failingFs = {
            existsSync: fs.existsSync.bind(fs),
            mkdirSync: fs.mkdirSync.bind(fs),
            rmSync: fs.rmSync.bind(fs),
            renameSync: fs.renameSync.bind(fs),
            readdirSync: fs.readdirSync.bind(fs),
            readFileSync: fs.readFileSync.bind(fs),
            statSync: fs.statSync.bind(fs),
            writeFileSync(target: fs.PathOrFileDescriptor, data: string | Uint8Array, options?: fs.WriteFileOptions) {
                if (String(target).includes('.monolith-import-stage-')) {
                    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
                }
                return fs.writeFileSync(target, data, options);
            },
        };

        const errors: unknown[] = [];
        const result = backupIo.importDataFromFile({
            db: targetDb,
            uploadsDir: targetUploads,
            weatherFile: targetWeather,
            filePath: backupFile,
            fsImpl: failingFs,
            logError: (err: unknown) => errors.push(err),
        });
        expect(result.ok).toBe(false);
        expect(result.error).toBe('import_failed');
        expect(errors.length).toBeGreaterThan(0);
        expect(targetDb.get("SELECT title FROM notes WHERE id='stale-note'").title).toBe('Старая заметка');
        expect(fs.readFileSync(path.join(targetUploads, 'keep.txt'), 'utf8')).toBe('keep');
        expect(JSON.parse(fs.readFileSync(targetWeather, 'utf8'))).toEqual({ city: 'Москва' });
        expect(fs.readdirSync(root).some((name) => name.startsWith('.monolith-import-'))).toBe(false);

        sourceDb.close();
        targetDb.close();
    });

    it('откатывает файлы и погоду, если транзакция БД упала после подмены файлов', () => {
        const root = makeTempRoot();
        const uploads = path.join(root, 'uploads');
        const weatherFile = path.join(root, 'weather.json');
        const backupFile = path.join(root, 'backup.json');
        fs.writeFileSync(weatherFile, JSON.stringify({ city: 'Самара' }), 'utf8');
        const sourceDb = createTestDb(':memory:');
        seedData(sourceDb, uploads);
        expect(backupIo.exportDataToFile({
            db: sourceDb,
            uploadsDir: uploads,
            weatherFile,
            filePath: backupFile,
            logError: () => {},
        }).ok).toBe(true);

        const targetDb = createTestDb(':memory:');
        insertExtraUiRows(targetDb);
        const targetUploads = path.join(root, 'target-uploads');
        fs.mkdirSync(targetUploads, { recursive: true });
        fs.writeFileSync(path.join(targetUploads, 'keep.txt'), 'keep');
        const targetWeather = path.join(root, 'target-weather.json');
        fs.writeFileSync(targetWeather, JSON.stringify({ city: 'Москва' }), 'utf8');

        let insertAttempts = 0;
        const failingDb = Object.create(targetDb);
        failingDb.prepare = (sql: string) => {
            if (sql.startsWith('INSERT INTO notes ')) {
                return {
                    run() {
                        insertAttempts += 1;
                        throw new Error('db insert failed');
                    },
                    free() {},
                };
            }
            return targetDb.prepare(sql);
        };

        const result = backupIo.importDataFromFile({
            db: failingDb,
            uploadsDir: targetUploads,
            weatherFile: targetWeather,
            filePath: backupFile,
            logError: () => {},
        });
        expect(result.ok).toBe(false);
        expect(result.error).toBe('import_failed');
        expect(insertAttempts).toBe(1);
        expect(targetDb.get("SELECT title FROM notes WHERE id='stale-note'").title).toBe('Старая заметка');
        expect(targetDb.get("SELECT id FROM notes WHERE id='n1'")).toBeNull();
        expect(fs.readFileSync(path.join(targetUploads, 'keep.txt'), 'utf8')).toBe('keep');
        expect(fs.existsSync(path.join(targetUploads, 'legacy', 'big.bin'))).toBe(false);
        expect(JSON.parse(fs.readFileSync(targetWeather, 'utf8'))).toEqual({ city: 'Москва' });
        expect(fs.readdirSync(root).some((name) => name.startsWith('.monolith-import-'))).toBe(false);

        sourceDb.close();
        targetDb.close();
    });
});

describe('backup-io: E2-19 импорт финансов', () => {
    it('собирает колонки по всем строкам и не теряет comment из второй строки', () => {
        const db = createTestDb(':memory:');
        db.run(
            "INSERT INTO fin_accounts (id,name,type,currency,starting_balance_minor) VALUES (?,?,?,?,?)",
            ['old', 'Старый', 'cash', 'RUB', 0]
        );

        const result = backupIo.importFinanceTables(db, {
            fin_accounts: [
                { id: 'a1', name: 'Наличные', type: 'cash', currency: 'RUB', starting_balance_minor: 100 },
            ],
            fin_transactions: [
                {
                    id: 't1',
                    date: '2026-01-01',
                    type: 'expense',
                    amount_minor: 100,
                    currency: 'RUB',
                    base_amount_minor: 100,
                    account_id: 'a1',
                    to_account_id: null,
                    category_id: null,
                },
                {
                    id: 't2',
                    date: '2026-01-02',
                    type: 'expense',
                    amount_minor: 200,
                    currency: 'RUB',
                    base_amount_minor: 200,
                    account_id: 'a1',
                    to_account_id: null,
                    category_id: null,
                    comment: 'вторая строка с comment',
                },
            ],
        });
        expect(result).toEqual({ ok: true });
        expect(db.get("SELECT comment FROM fin_transactions WHERE id='t2'").comment).toBe('вторая строка с comment');
        expect(db.get("SELECT comment FROM fin_transactions WHERE id='t1'").comment).toBeNull();
        expect(db.get("SELECT id FROM fin_accounts WHERE id='old'")).toBeNull();
        expect(db.get('SELECT COUNT(*) AS c FROM fin_transactions').c).toBe(2);
        db.close();
    });

    it('при нарушении ограничения откатывает весь финансовый импорт и возвращает/пробрасывает ошибку', () => {
        const db = createTestDb(':memory:');
        db.run(
            "INSERT INTO fin_accounts (id,name,type,currency,starting_balance_minor) VALUES (?,?,?,?,?)",
            ['a1', 'Наличные', 'cash', 'RUB', 0]
        );
        db.run(
            "INSERT INTO fin_transactions (id,date,type,amount_minor,currency,base_amount_minor,account_id) VALUES (?,?,?,?,?,?,?)",
            ['keep', '2026-01-01', 'expense', 100, 'RUB', 100, 'a1']
        );

        expect(() => backupIo.importFinanceTables(db, {
            fin_accounts: [
                { id: 'a1', name: 'Наличные', type: 'cash', currency: 'RUB', starting_balance_minor: 0 },
            ],
            fin_transactions: [
                { id: 'bad', date: '2026-01-02', type: 'expense', amount_minor: 1, currency: 'RUB', account_id: 'missing' },
            ],
        })).toThrow();

        // Транзакция откатилась: старые данные на месте.
        expect(db.get("SELECT id FROM fin_transactions WHERE id='keep'").id).toBe('keep');
        expect(db.get("SELECT id FROM fin_transactions WHERE id='bad'")).toBeNull();
        db.close();
    });
});

describe('backup-io: E2-04 wipe-all и logout', () => {
    it('требует явное подтверждение wipe-all в main-процессе', () => {
        expect(backupIo.isWipeConfirmed(undefined)).toBe(false);
        expect(backupIo.isWipeConfirmed({})).toBe(false);
        expect(backupIo.isWipeConfirmed({ confirm: false })).toBe(false);
        expect(backupIo.isWipeConfirmed({ confirm: true })).toBe(true);
    });

    it('удаляет только пользовательские данные, сохраняет backups/logs/reports и переинициализирует БД', () => {
        const root = makeTempRoot();
        const dbPath = path.join(root, 'monolith.db');
        const uploadsDir = path.join(root, 'uploads');
        const weatherFile = path.join(root, 'weather.json');
        fs.writeFileSync(dbPath, 'old-db');
        fs.writeFileSync(`${dbPath}-wal`, 'wal');
        fs.writeFileSync(`${dbPath}-shm`, 'shm');
        fs.writeFileSync(weatherFile, '{}');
        fs.mkdirSync(uploadsDir, { recursive: true });
        fs.writeFileSync(path.join(uploadsDir, 'image.png'), 'bytes');
        fs.mkdirSync(path.join(root, 'backups'), { recursive: true });
        fs.writeFileSync(path.join(root, 'backups', 'keep.bak'), 'backup');
        fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
        fs.writeFileSync(path.join(root, 'reports', 'report.txt'), 'report');
        fs.writeFileSync(path.join(root, 'crash.log'), 'log');

        const events: string[] = [];
        const result = backupIo.performWipe({
            dbPath,
            uploadsDir,
            weatherFile,
            resetCaches: () => events.push('caches'),
            closeDb: () => events.push('close'),
            initDb: () => {
                events.push('init');
                fs.writeFileSync(dbPath, 'new-db');
            },
            logError: () => {},
        });

        expect(result).toEqual({ ok: true });
        expect(events).toEqual(['caches', 'close', 'init']);
        expect(fs.readFileSync(dbPath, 'utf8')).toBe('new-db');
        expect(fs.existsSync(`${dbPath}-wal`)).toBe(false);
        expect(fs.existsSync(`${dbPath}-shm`)).toBe(false);
        expect(fs.existsSync(weatherFile)).toBe(false);
        expect(fs.existsSync(path.join(uploadsDir, 'image.png'))).toBe(false);
        expect(fs.existsSync(uploadsDir)).toBe(true);
        expect(fs.readFileSync(path.join(root, 'backups', 'keep.bak'), 'utf8')).toBe('backup');
        expect(fs.readFileSync(path.join(root, 'reports', 'report.txt'), 'utf8')).toBe('report');
        expect(fs.readFileSync(path.join(root, 'crash.log'), 'utf8')).toBe('log');
    });

    it('возвращает { ok: false } при ошибке удаления и всё равно переинициализирует БД', () => {
        const root = makeTempRoot();
        const dbPath = path.join(root, 'monolith.db');
        const uploadsDir = path.join(root, 'uploads');
        fs.writeFileSync(dbPath, 'old-db');
        fs.mkdirSync(uploadsDir, { recursive: true });
        fs.writeFileSync(path.join(uploadsDir, 'image.png'), 'bytes');

        const failingFs = {
            existsSync: fs.existsSync.bind(fs),
            mkdirSync: fs.mkdirSync.bind(fs),
            rmSync(target: fs.PathLike, options?: fs.RmOptions) {
                if (String(target) === uploadsDir) throw new Error('access denied');
                return fs.rmSync(target, options);
            },
            renameSync: fs.renameSync.bind(fs),
            readdirSync: fs.readdirSync.bind(fs),
            readFileSync: fs.readFileSync.bind(fs),
            statSync: fs.statSync.bind(fs),
            writeFileSync: fs.writeFileSync.bind(fs),
        };

        let initialized = false;
        const errors: unknown[] = [];
        const result = backupIo.performWipe({
            dbPath,
            uploadsDir,
            weatherFile: '',
            closeDb: () => {},
            initDb: () => {
                initialized = true;
            },
            fsImpl: failingFs,
            logError: (err: unknown) => errors.push(err),
        });

        expect(result).toEqual({ ok: false, error: 'wipe_failed' });
        expect(initialized).toBe(true);
        expect(errors.length).toBeGreaterThan(0);
    });

    it('main-обработчики используют проверенные helper-ы (wipe подтверждение, logout не закрывает БД)', () => {
        const mainSource = fs.readFileSync(path.resolve(__dirname, '..', 'main.js'), 'utf8');
        const wipeStart = mainSource.indexOf("ipcMain.handle('wipe-all'");
        const logoutStart = mainSource.indexOf("ipcMain.handle('logout'");
        expect(wipeStart).toBeGreaterThan(-1);
        expect(logoutStart).toBeGreaterThan(wipeStart);
        const wipeBlock = mainSource.slice(wipeStart, logoutStart);
        const logoutBlock = mainSource.slice(logoutStart, logoutStart + 800);
        expect(wipeBlock).toContain('assertMainRenderer(event)');
        expect(wipeBlock).toContain('isWipeConfirmed(payload)');
        expect(wipeBlock).toContain('performWipe(');
        expect(wipeBlock).not.toContain('rmSync(DATA_DIR');
        expect(logoutBlock).toContain('assertMainRenderer(event)');
        expect(logoutBlock).not.toContain('db.close()');
        expect(logoutBlock).not.toContain('db = null');
    });
});

