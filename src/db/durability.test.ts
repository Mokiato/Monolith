// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const tempDirs: string[] = [];

afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        try {
            fs.rmSync(dir, { recursive: true, force: true });
        } catch (_) {
            // временный каталог может быть уже удалён
        }
    }
});

describe('durability SQLite (WAL)', () => {
    it('закоммиченные данные в WAL восстанавливаются после аварийного завершения процесса', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-wal-'));
        tempDirs.push(dir);
        const dbPath = path.join(dir, 'monolith.db');

        // Дочерний процесс пишет в WAL и завершается через process.exit(0) без close(),
        // имитируя аварийное завершение после commit транзакции.
        const writerScript = `
            const { DatabaseSync } = require('node:sqlite');
            const db = new DatabaseSync(process.env.MONOLITH_TEST_DB);
            db.exec('PRAGMA journal_mode = WAL');
            db.exec('PRAGMA synchronous = NORMAL');
            db.exec('PRAGMA busy_timeout = 5000');
            db.exec('PRAGMA wal_autocheckpoint = 0');
            db.exec('CREATE TABLE items (id TEXT PRIMARY KEY, value TEXT NOT NULL)');
            db.exec("INSERT INTO items (id, value) VALUES ('i1', 'committed')");
            process.exit(0);
        `;

        execFileSync(process.execPath, ['-e', writerScript], {
            env: { ...process.env, MONOLITH_TEST_DB: dbPath },
            stdio: 'pipe',
        });

        const walPath = `${dbPath}-wal`;
        expect(fs.existsSync(dbPath)).toBe(true);
        expect(fs.existsSync(walPath)).toBe(true);
        expect(fs.statSync(walPath).size).toBeGreaterThan(0);

        const reopened = new DatabaseSync(dbPath);
        try {
            const row = reopened.prepare("SELECT value FROM items WHERE id = 'i1'").get() as any;
            expect(row?.value).toBe('committed');
            const mode = reopened.prepare('PRAGMA journal_mode').get() as any;
            expect(String(mode?.journal_mode).toLowerCase()).toBe('wal');
        } finally {
            reopened.close();
        }
    });

    it('main.js использует WAL/NORMAL и не вызывает persist() в обработчиках записи', () => {
        const mainSource = fs.readFileSync(path.resolve(__dirname, '..', 'main.js'), 'utf8');
        expect(mainSource).toContain("rawDb.pragma('journal_mode = WAL')");
        expect(mainSource).toContain("rawDb.pragma('synchronous = NORMAL')");
        expect(mainSource).toContain("rawDb.pragma('busy_timeout = 5000')");

        const writingHandlers = [
            'note-upsert',
            'note-delete',
            'notes-bulk-upsert',
            'category-upsert',
            'category-delete',
            'task-upsert',
            'task-delete',
            'tasks-bulk-upsert',
            'delete-board',
            'finance-delete-goal',
            'finance-delete-debt',
            'finance-delete-recurring',
            'finance-delete-account',
            'finance-delete-category',
            'finance-delete-budget',
            'finance-delete-transaction',
            'finance-create-transaction',
            'finance-update-transaction',
        ];

        for (const channel of writingHandlers) {
            const start = mainSource.indexOf(`ipcMain.handle('${channel}'`);
            expect(start, `handler ${channel} должен существовать`).toBeGreaterThan(-1);
            const next = mainSource.indexOf('ipcMain.handle(', start + 1);
            const block = mainSource.slice(start, next === -1 ? start + 2000 : Math.min(next, start + 4000));
            expect(block, `handler ${channel} не должен вызывать persist()`).not.toContain('persist(');
        }
    });
});
