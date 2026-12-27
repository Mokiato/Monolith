// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';

// Адаптер БД, максимально приближённый к createBetterSqlite3Adapter из main.js.
function createTestDb() {
    const raw = new DatabaseSync(':memory:');
    raw.exec('PRAGMA foreign_keys = ON');
    raw.exec(`
        CREATE TABLE IF NOT EXISTS categories (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            icon TEXT NOT NULL DEFAULT '📁',
            parent_id TEXT,
            is_system INTEGER NOT NULL DEFAULT 0,
            color TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
        );
        CREATE TABLE IF NOT EXISTS notes (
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
            note_desc TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
        );
        CREATE TABLE IF NOT EXISTS tasks (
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
    `);
    let depth = 0;
    const stmtCache = new Map<string, any>();
    function getStmt(sql: string) {
        let s = stmtCache.get(sql);
        if (!s) { s = raw.prepare(sql); stmtCache.set(sql, s); }
        return s;
    }
    function normalizeParams(params: unknown[] | { [key: string]: unknown } | undefined | null) {
        if (params === undefined || params === null) return [];
        if (Array.isArray(params)) return params.map(v => (v === undefined ? null : v));
        const out: { [key: string]: unknown } = {};
        for (const k of Object.keys(params)) {
            out[k] = params[k] === undefined ? null : params[k];
        }
        return out;
    }
    return {
        raw,
        all(sql: string, params: unknown[] | { [key: string]: unknown } = []) {
            const p = normalizeParams(params);
            return p.length ? getStmt(sql).all(...p) : getStmt(sql).all();
        },
        get(sql: string, params: unknown[] | { [key: string]: unknown } = []) {
            const p = normalizeParams(params);
            const r = p.length ? getStmt(sql).get(...p) : getStmt(sql).get();
            return r || null;
        },
        run(sql: string, params: unknown[] | { [key: string]: unknown } = []) {
            const p = normalizeParams(params);
            return p.length ? getStmt(sql).run(...p) : getStmt(sql).run();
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
                try { raw.exec(outer ? 'ROLLBACK' : `ROLLBACK TO ${savepoint}`); } catch (_) {}
                if (!outer) { try { raw.exec(`RELEASE ${savepoint}`); } catch (_) {} }
                throw err;
            } finally {
                depth -= 1;
            }
        },
        prepare(sql: string) {
            const stmt = getStmt(sql);
            return {
                run(params: unknown[] | { [key: string]: unknown } = []) {
                    const p = normalizeParams(params);
                    p.length ? stmt.run(...p) : stmt.run();
                },
                free() { /* noop */ },
            };
        },
    };
}

// Фейковый ipcMain, как в learning-ipc.test.ts.
function createFakeIpcMain() {
    const handlers = new Map<string, (event: unknown, payload?: unknown) => unknown>();
    return {
        handlers,
        handle(channel: string, fn: (event: unknown, payload?: unknown) => unknown) {
            if (handlers.has(channel)) throw new Error(`duplicate handler: ${channel}`);
            handlers.set(channel, fn);
        },
        async invoke(channel: string, payload?: unknown) {
            const fn = handlers.get(channel);
            if (!fn) throw new Error(`no handler: ${channel}`);
            return await fn({ sender: {} } as never, payload);
        },
    };
}

let db: ReturnType<typeof createTestDb>;
let ipcMain: ReturnType<typeof createFakeIpcMain>;

function persist() { /* noop — better-sqlite3 пишет через WAL автоматически */ }
function dateStr(d: Date) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function logCrash(err: unknown) {
    console.error('[Crash]', err);
}

// Копии обработчиков из main.js (note-upsert, note-delete, notes-bulk-upsert, category-upsert, category-delete, task-upsert, task-delete, tasks-bulk-upsert),
// проверяемые изолированно через фейковый ipcMain.
function registerCrudHandlers() {
    ipcMain.handle('note-upsert', async (event, n: any) => {
        if (!db || !n) return { ok: false, error: 'no_db' };
        try {
            const id = String(n.id || '');
            if (!id) return { ok: false, error: 'id' };
            db.run(`
                INSERT INTO notes (id,title,content,category_id,icon,color,pinned,cover,cover_x,cover_y,deleted,trash_from,note_desc,updated_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now','localtime'))
                ON CONFLICT(id) DO UPDATE SET
                    title = excluded.title, content = excluded.content, category_id = excluded.category_id,
                    icon = excluded.icon, color = excluded.color, pinned = excluded.pinned,
                    cover = excluded.cover, cover_x = excluded.cover_x, cover_y = excluded.cover_y,
                    deleted = excluded.deleted, trash_from = excluded.trash_from,
                    note_desc = excluded.note_desc, updated_at = datetime('now','localtime')
            `, [
                id, n.title || 'Без названия', n.content || '',
                n.categoryId ? String(n.categoryId) : null, n.icon || '📄', n.color || '#3498db',
                n.pinned ? 1 : 0, n.cover || null, n.coverX ?? 50, n.coverY ?? 50,
                n.deleted ? 1 : 0, n.trashFrom ? String(n.trashFrom) : null, n.desc || null
            ]);
            persist();
            return { ok: true };
        } catch (err) { logCrash(err); return { ok: false, error: 'db' }; }
    });

    ipcMain.handle('note-delete', async (event, id: any) => {
        if (!db) return { ok: false };
        try {
            const noteId = String(id || '');
            if (!noteId) return { ok: false, error: 'id' };
            db.run('DELETE FROM notes WHERE id = ?', [noteId]);
            persist();
            return { ok: true };
        } catch (err) { logCrash(err); return { ok: false, error: 'db' }; }
    });

    ipcMain.handle('notes-bulk-upsert', async (event, list: any) => {
        if (!db || !Array.isArray(list)) return { ok: false, error: 'no_db' };
        try {
            const stmt = db.prepare(`
                INSERT INTO notes (id,title,content,category_id,icon,color,pinned,cover,cover_x,cover_y,deleted,trash_from,note_desc,updated_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now','localtime'))
                ON CONFLICT(id) DO UPDATE SET
                    title = excluded.title, content = excluded.content, category_id = excluded.category_id,
                    icon = excluded.icon, color = excluded.color, pinned = excluded.pinned,
                    cover = excluded.cover, cover_x = excluded.cover_x, cover_y = excluded.cover_y,
                    deleted = excluded.deleted, trash_from = excluded.trash_from,
                    note_desc = excluded.note_desc, updated_at = datetime('now','localtime')
            `);
            try {
                db.transaction(() => {
                    list.forEach((n: any) => {
                        if (!n || !n.id) return;
                        stmt.run([
                            String(n.id), n.title || 'Без названия', n.content || '',
                            n.categoryId ? String(n.categoryId) : null, n.icon || '📄', n.color || '#3498db',
                            n.pinned ? 1 : 0, n.cover || null, n.coverX ?? 50, n.coverY ?? 50,
                            n.deleted ? 1 : 0, n.trashFrom ? String(n.trashFrom) : null, n.desc || null
                        ]);
                    });
                });
            } finally { stmt.free(); }
            persist();
            return { ok: true, count: list.length };
        } catch (err) { logCrash(err); return { ok: false, error: 'db' }; }
    });

    ipcMain.handle('category-upsert', async (event, c: any) => {
        if (!db || !c) return { ok: false, error: 'no_db' };
        try {
            const id = String(c.id || '');
            if (!id) return { ok: false, error: 'id' };
            db.run(`
                INSERT INTO categories (id,name,icon,parent_id,is_system,color)
                VALUES (?,?,?,?,?,?)
                ON CONFLICT(id) DO UPDATE SET
                    name = excluded.name, icon = excluded.icon, parent_id = excluded.parent_id,
                    is_system = excluded.is_system, color = excluded.color
            `, [id, c.name || 'Папка', c.icon || '📁', c.parentId ? String(c.parentId) : null, c.isSystem ? 1 : 0, c.color || null]);
            persist();
            return { ok: true };
        } catch (err) { logCrash(err); return { ok: false, error: 'db' }; }
    });

    ipcMain.handle('category-delete', async (event, payload: any) => {
        if (!db) return { ok: false };
        try {
            const p = typeof payload === 'string' ? { id: payload } : (payload || {});
            const catId = String(p.id || '');
            if (!catId) return { ok: false, error: 'id' };
            const mode = p.mode === 'cascade' ? 'cascade' : 'reparent';
            if (mode === 'cascade') {
                const ids = [catId];
                let guard = 0;
                while (guard++ < 20) {
                    const ph = ids.map(() => '?').join(',');
                    const kids = db.all(`SELECT id FROM categories WHERE parent_id IN (${ph})`, ids);
                    if (!kids.length) break;
                    for (const k of kids) ids.push(String(k.id));
                }
                const ph2 = ids.map(() => '?').join(',');
                db.transaction(() => {
                    db.run(`DELETE FROM notes WHERE category_id IN (${ph2})`, ids);
                    db.run(`DELETE FROM categories WHERE id IN (${ph2})`, ids);
                });
            } else {
                db.transaction(() => {
                    db.run('UPDATE categories SET parent_id = NULL WHERE parent_id = ?', [catId]);
                    db.run('UPDATE notes SET category_id = NULL WHERE category_id = ?', [catId]);
                    db.run('DELETE FROM categories WHERE id = ?', [catId]);
                });
            }
            persist();
            return { ok: true, mode };
        } catch (err) { logCrash(err); return { ok: false, error: 'db' }; }
    });

    ipcMain.handle('task-upsert', async (event, t: any) => {
        if (!db || !t) return { ok: false, error: 'no_db' };
        try {
            const id = String(t.id || '');
            if (!id) return { ok: false, error: 'id' };
            db.run(`
                INSERT INTO tasks (id,title,date,"start","end","desc",color,remind,done)
                VALUES (?,?,?,?,?,?,?,?,?)
                ON CONFLICT(id) DO UPDATE SET
                    title = excluded.title, date = excluded.date, "start" = excluded."start",
                    "end" = excluded."end", "desc" = excluded."desc", color = excluded.color,
                    remind = excluded.remind, done = excluded.done
            `, [id, t.title || 'Задача', t.date || dateStr(new Date()), t.start || '00:00', t.end || null,
                t.desc || null, t.color || '#e74c3c', t.remind || 0, t.done ? 1 : 0]);
            persist();
            return { ok: true };
        } catch (err) { logCrash(err); return { ok: false, error: 'db' }; }
    });

    ipcMain.handle('task-delete', async (event, id: any) => {
        if (!db) return { ok: false };
        try {
            const taskId = String(id || '');
            if (!taskId) return { ok: false, error: 'id' };
            db.run('DELETE FROM tasks WHERE id = ?', [taskId]);
            persist();
            return { ok: true };
        } catch (err) { logCrash(err); return { ok: false, error: 'db' }; }
    });

    ipcMain.handle('tasks-bulk-upsert', async (event, list: any) => {
        if (!db || !Array.isArray(list)) return { ok: false, error: 'no_db' };
        try {
            const stmt = db.prepare(`
                INSERT INTO tasks (id,title,date,"start","end","desc",color,remind,done)
                VALUES (?,?,?,?,?,?,?,?,?)
                ON CONFLICT(id) DO UPDATE SET
                    title = excluded.title, date = excluded.date, "start" = excluded."start",
                    "end" = excluded."end", "desc" = excluded."desc", color = excluded.color,
                    remind = excluded.remind, done = excluded.done
            `);
            try {
                db.transaction(() => {
                    list.forEach((t: any) => {
                        if (!t || !t.id) return;
                        stmt.run([String(t.id), t.title || 'Задача', t.date || dateStr(new Date()),
                            t.start || '00:00', t.end || null, t.desc || null, t.color || '#e74c3c',
                            t.remind || 0, t.done ? 1 : 0]);
                    });
                });
            } finally { stmt.free(); }
            persist();
            return { ok: true, count: list.length };
        } catch (err) { logCrash(err); return { ok: false, error: 'db' }; }
    });
}

beforeEach(() => {
    db = createTestDb();
    ipcMain = createFakeIpcMain();
    registerCrudHandlers();
});

afterEach(() => {
    db.raw.close();
});

describe('CRUD handlers (note/upsert/delete, category/upsert/delete, task/upsert/delete, bulk)', () => {
    it('регистрирует все 8 каналов без дублей', () => {
        const expected = ['note-upsert', 'note-delete', 'notes-bulk-upsert', 'category-upsert', 'category-delete', 'task-upsert', 'task-delete', 'tasks-bulk-upsert'];
        expected.forEach(ch => {
            expect(ipcMain.handlers.has(ch)).toBe(true);
        });
    });

    it('note-upsert создаёт и обновляет заметку', async () => {
        const res1 = await ipcMain.invoke('note-upsert', {
            id: 'n1', title: 'Заголовок', content: '<p>Текст</p>', categoryId: null,
            icon: '📄', color: '#3498db', pinned: 0, cover: null, coverX: 50, coverY: 50,
            deleted: 0, trashFrom: null, desc: ''
        });
        expect(res1).toEqual({ ok: true });

        const res2 = await ipcMain.invoke('note-upsert', {
            id: 'n1', title: 'Обновлённый', content: '<p>Новый текст</p>', categoryId: null,
            icon: '📄', color: '#e74c3c', pinned: 1, cover: null, coverX: 50, coverY: 50,
            deleted: 0, trashFrom: null, desc: 'описание'
        });
        expect(res2).toEqual({ ok: true });

        const row = db.get('SELECT * FROM notes WHERE id = ?', ['n1']);
        expect(row.title).toBe('Обновлённый');
        expect(row.content).toBe('<p>Новый текст</p>');
        expect(row.pinned).toBe(1);
        expect(row.note_desc).toBe('описание');
    });

    it('note-delete удаляет заметку', async () => {
        await ipcMain.invoke('note-upsert', {
            id: 'n1', title: 'Текст', content: '', categoryId: null, icon: '📄', color: '#3498db',
            pinned: 0, cover: null, coverX: 50, coverY: 50, deleted: 0, trashFrom: null, desc: ''
        });
        const res = await ipcMain.invoke('note-delete', 'n1');
        expect(res).toEqual({ ok: true });
        expect(db.get('SELECT * FROM notes WHERE id = ?', ['n1'])).toBeNull();
    });

    it('note-delete возвращает ошибку без id', async () => {
        const res = await ipcMain.invoke('note-delete', '');
        expect(res).toEqual({ ok: false, error: 'id' });
    });

    it('category-upsert создаёт категорию', async () => {
        const res = await ipcMain.invoke('category-upsert', {
            id: 'c1', name: 'Папка 1', icon: '📁', parentId: null, isSystem: false, color: '#ff0000'
        });
        expect(res).toEqual({ ok: true });
        const row = db.get('SELECT * FROM categories WHERE id = ?', ['c1']);
        expect(row.name).toBe('Папка 1');
        expect(row.color).toBe('#ff0000');
    });

    it('category-delete с mode reparent не удаляет дочерние категории', async () => {
        await ipcMain.invoke('category-upsert', { id: 'parent', name: 'Родитель', icon: '📁', parentId: null, isSystem: false, color: null });
        await ipcMain.invoke('category-upsert', { id: 'child', name: 'Ребёнок', icon: '📁', parentId: 'parent', isSystem: false, color: null });
        const res = await ipcMain.invoke('category-delete', { id: 'parent', mode: 'reparent' });
        expect(res).toEqual({ ok: true, mode: 'reparent' });
        expect(db.get('SELECT * FROM categories WHERE id = ?', ['parent'])).toBeNull();
        const child = db.get('SELECT * FROM categories WHERE id = ?', ['child']);
        expect(child).not.toBeNull();
        expect(child.parent_id).toBeNull();
    });

    it('category-delete с mode cascade удаляет дочерние категории и заметки', async () => {
        await ipcMain.invoke('category-upsert', { id: 'parent', name: 'Родитель', icon: '📁', parentId: null, isSystem: false, color: null });
        await ipcMain.invoke('category-upsert', { id: 'child', name: 'Ребёнок', icon: '📁', parentId: 'parent', isSystem: false, color: null });
        await ipcMain.invoke('note-upsert', { id: 'n1', title: 'Заметка', content: '', categoryId: 'child', icon: '📄', color: '#3498db', pinned: 0, cover: null, coverX: 50, coverY: 50, deleted: 0, trashFrom: null, desc: '' });
        const res = await ipcMain.invoke('category-delete', { id: 'parent', mode: 'cascade' });
        expect(res).toEqual({ ok: true, mode: 'cascade' });
        expect(db.get('SELECT * FROM categories WHERE id = ?', ['parent'])).toBeNull();
        expect(db.get('SELECT * FROM categories WHERE id = ?', ['child'])).toBeNull();
        expect(db.get('SELECT * FROM notes WHERE id = ?', ['n1'])).toBeNull();
    });

    it('task-upsert создаёт задачу со строковым id', async () => {
        const res = await ipcMain.invoke('task-upsert', {
            id: 't1', title: 'Задача', date: '2026-12-26', start: '10:00', end: '11:00',
            desc: 'Описание', color: '#e74c3c', remind: 10, done: 0
        });
        expect(res).toEqual({ ok: true });
        const row = db.get('SELECT * FROM tasks WHERE id = ?', ['t1']);
        expect(row.title).toBe('Задача');
        expect(row.date).toBe('2026-12-26');
        expect(row.done).toBe(0);
    });

    it('task-delete удаляет задачу', async () => {
        await ipcMain.invoke('task-upsert', {
            id: 't1', title: 'Задача', date: '2026-12-26', start: '10:00', end: null,
            desc: '', color: '#e74c3c', remind: 10, done: 0
        });
        const res = await ipcMain.invoke('task-delete', 't1');
        expect(res).toEqual({ ok: true });
        expect(db.get('SELECT * FROM tasks WHERE id = ?', ['t1'])).toBeNull();
    });

    it('tasks-bulk-upsert вставляет несколько задач в одной транзакции', async () => {
        const res = await ipcMain.invoke('tasks-bulk-upsert', [
            { id: 't1', title: 'Задача 1', date: '2026-12-26', start: '10:00', end: null, desc: '', color: '#e74c3c', remind: 10, done: 0 },
            { id: 't2', title: 'Задача 2', date: '2026-12-27', start: '11:00', end: null, desc: '', color: '#3498db', remind: 5, done: 1 },
        ]);
        expect(res).toEqual({ ok: true, count: 2 });
        const count = db.get('SELECT COUNT(*) AS c FROM tasks').c;
        expect(count).toBe(2);
    });

    it('неregistriert дубликат канала', () => {
        expect(() => {
            ipcMain.handle('note-upsert', async () => ({ ok: true }));
        }).toThrow(/duplicate handler/);
    });
});
