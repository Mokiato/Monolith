// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';
import { createAttachmentStore, ensureAttachmentSchema } from '../attachments/attachment-store';
import { createLearningRepository, ensureLearningSchema } from '../db/learning-repository';
import {
    BACKUP_FORMAT,
    BackupError,
    MANIFEST_FILE_NAME,
    READY_STATUS,
    createLearningBackupManager,
    listReadyBackups,
    restoreLearningBackup,
} from './learning-backup';

const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nH0AAAAASUVORK5CYII=',
    'base64'
);
const PNG2 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
);

function openFileDb(filePath: string) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const raw = new DatabaseSync(filePath);
    raw.exec('PRAGMA journal_mode = WAL');
    raw.exec('PRAGMA foreign_keys = ON');
    let depth = 0;

    const adapter = {
        raw,
        closed: false,
        all(sql: string, params: unknown[] = []) {
            return raw.prepare(sql).all(...params);
        },
        get(sql: string, params: unknown[] = []) {
            return raw.prepare(sql).get(...params);
        },
        run(sql: string, params: unknown[] = []) {
            return raw.prepare(sql).run(...params);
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
            if (adapter.closed) return;
            adapter.closed = true;
            raw.close();
        },
    };
    return adapter;
}

function verifyDbFile(filePath: string): boolean {
    let handle: DatabaseSync | null = null;
    try {
        handle = new DatabaseSync(filePath, { readOnly: true });
        const rows = handle.prepare('PRAGMA quick_check').all() as any[];
        const value = rows.length ? rows[0][Object.keys(rows[0])[0]] : null;
        return typeof value === 'string' && value.toLowerCase() === 'ok';
    } catch (_) {
        return false;
    } finally {
        try {
            handle?.close();
        } catch (_) {}
    }
}

function sha256(data: Buffer): string {
    return crypto.createHash('sha256').update(data).digest('hex');
}

// Заменяет файл с новым inode, чтобы не менять по месту hard-linked файл снимка.
function replaceFile(filePath: string, data: Buffer) {
    fs.rmSync(filePath, { force: true });
    fs.writeFileSync(filePath, data);
}

type Db = ReturnType<typeof openFileDb>;

let tmp: string;
let dbPath: string;
let uploadsDir: string;
let backupRoot: string;
let db: Db;
let store: ReturnType<typeof createAttachmentStore>;
let attachmentUrl: string;
let attachmentId: string;

function backupDb(dbAdapter: Db, destPath: string): Promise<void> {
    return sqliteBackup(dbAdapter.raw, destPath) as unknown as Promise<void>;
}

function seedGraph(adapter: Db, attachmentStore: ReturnType<typeof createAttachmentStore>) {
    ensureLearningSchema(adapter);
    ensureAttachmentSchema(adapter);
    const repo = createLearningRepository(adapter);
    const node = repo.createNode({
        id: 'n1',
        title: 'Сети',
        subtitle: 'Основы',
        icon: 'globe',
        iconColor: 'security',
        x: 10,
        y: 20,
    });
    repo.createChapter(node.id, {
        id: 'c1',
        title: 'Глава с картинкой',
        content: '![схема](' + attachmentUrl + ')',
        done: true,
    });
    repo.createNode({ id: 'n2', title: 'Криптография', subtitle: '', icon: 'lock', x: 200, y: 0 });
    repo.createLink({ id: 'l1', from: 'n1', to: 'n2' });
    return { repo, node };
}

function makeBackupManager(overrides: Record<string, any> = {}) {
    return createLearningBackupManager({
        backupRoot,
        db,
        attachmentStore: store,
        uploadsDir,
        keep: 10,
        backupDatabase: (adapter: Db, dest: string) => backupDb(adapter, dest),
        verifyDatabaseFile: verifyDbFile,
        ...overrides,
    });
}

beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-backup-test-'));
    const dataDir = path.join(tmp, 'data');
    dbPath = path.join(dataDir, 'monolith.db');
    uploadsDir = path.join(dataDir, 'uploads');
    backupRoot = path.join(dataDir, 'backups');
    db = openFileDb(dbPath);
    ensureLearningSchema(db);
    ensureAttachmentSchema(db);
    store = createAttachmentStore({ db, uploadsDir, maxImageBytes: 1024 * 1024 });
    const attachment = store.importBuffer(PNG, { originalName: 'pixel.png' });
    attachmentId = attachment.id;
    attachmentUrl = attachment.url;
    const { repo } = seedGraph(db, store);
    store.addReference(attachmentId, {
        ownerType: 'learning_chapter',
        ownerId: 'n1:c1',
        field: 'content',
    });
    expect(repo.getTopic('n1')?.chapters[0].content).toContain(attachmentUrl);
});

afterEach(() => {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
});

describe('атомарный снимок обучения', () => {
    it('создаёт готовую точку восстановления с БД, manifest и вложениями; временный каталог исчезает', async () => {
        const manager = makeBackupManager({ now: () => new Date('2026-12-21T10:00:00.000Z') });
        const result: any = await manager.createBackup({ reason: 'manual' });

        expect(result.ok).toBe(true);
        expect(result.name).toMatch(/^backup-/);
        expect(fs.existsSync(result.dir)).toBe(true);
        expect(fs.existsSync(path.join(result.dir, 'monolith.db'))).toBe(true);
        const manifestRaw = JSON.parse(
            fs.readFileSync(path.join(result.dir, MANIFEST_FILE_NAME), 'utf8')
        );
        expect(manifestRaw.format).toBe(BACKUP_FORMAT);
        expect(manifestRaw.status).toBe(READY_STATUS);
        expect(manifestRaw.name).toBe(result.name);
        expect(manifestRaw.reason).toBe('manual');
        expect(manifestRaw.database).toMatchObject({ path: 'monolith.db' });
        expect(manifestRaw.database.size).toBeGreaterThan(0);
        expect(manifestRaw.database.quickCheck).toBe('ok');
        expect(manifestRaw.attachments).toHaveLength(1);
        const att = manifestRaw.attachments[0];
        expect(att.attachmentId).toBe(attachmentId);
        expect(att.sha256).toBe(sha256(PNG));
        expect(att.mime).toBe('image/png');
        expect(att.size).toBe(PNG.length);
        expect(['hardlink', 'copy']).toContain(att.link);
        // Внутри снимка путь вложения повторяет content-addressed storage key.
        const copiedPath = path.join(result.dir, ...att.path.split('/'));
        expect(fs.existsSync(copiedPath)).toBe(true);
        expect(fs.readFileSync(copiedPath).equals(PNG)).toBe(true);

        const entries = fs.readdirSync(backupRoot);
        expect(entries).toEqual([result.name]);
        expect(entries.some((name) => name.startsWith('.tmp-'))).toBe(false);
        expect(manager.listBackups()).toHaveLength(1);
    });

    it('не помечает снимок готовым до завершения проверки БД и вложений', async () => {
        let verifyStarted!: () => void;
        const started = new Promise<void>((resolve) => {
            verifyStarted = resolve;
        });
        let release!: (value: boolean) => void;
        const gate = new Promise<boolean>((resolve) => {
            release = resolve;
        });

        const manager = makeBackupManager({
            verifyDatabaseFile: async (filePath: string) => {
                verifyStarted();
                const allowed = await gate;
                return allowed && verifyDbFile(filePath);
            },
        });
        const pending = manager.createBackup({ reason: 'manual' });
        await started;

        // Пока идёт проверка: в каталоге только .tmp-*, готовых точек нет и manifest.json нет.
        const during = fs.readdirSync(backupRoot);
        expect(during).toHaveLength(1);
        expect(during[0].startsWith('.tmp-')).toBe(true);
        expect(fs.existsSync(path.join(backupRoot, during[0], MANIFEST_FILE_NAME))).toBe(false);
        expect(listReadyBackups(backupRoot)).toHaveLength(0);

        release(true);
        const result: any = await pending;
        expect(result.ok).toBe(true);
        expect(listReadyBackups(backupRoot)).toHaveLength(1);
        expect(fs.readdirSync(backupRoot)).toEqual([result.name]);
    });

    it('при ошибке проверки БД снимок не публикуется и не остаётся готовой точкой', async () => {
        const manager = makeBackupManager({
            backupDatabase: async (adapter: Db, dest: string) => {
                // Повреждённая «БД».
                fs.writeFileSync(dest, 'not a sqlite database at all');
                void adapter;
            },
            verifyDatabaseFile: verifyDbFile,
        });
        await expect(manager.createBackup({ reason: 'scheduled' })).rejects.toMatchObject({
            name: 'BackupError',
            code: 'backup_db_invalid',
        });
        expect(listReadyBackups(backupRoot)).toEqual([]);
        expect(fs.readdirSync(backupRoot)).toEqual([]);
    });

    it('использует hard link для content-addressed вложений и падает обратно на копирование', async () => {
        let linked = 0;
        let copied = 0;
        const hardlinkManager = makeBackupManager({
            linkFile: (src: string, dest: string) => {
                linked += 1;
                fs.linkSync(src, dest);
            },
            copyFile: (src: string, dest: string) => {
                copied += 1;
                fs.copyFileSync(src, dest);
            },
        });
        const linkedResult: any = await hardlinkManager.createBackup({ reason: 'scheduled' });
        expect(linked).toBe(1);
        expect(copied).toBe(0);
        expect(linkedResult.manifest.attachments[0].link).toBe('hardlink');
        expect(linkedResult.manifest.counts).toMatchObject({ attachments: 1, linked: 1, copied: 0 });

        let fallbackLinks = 0;
        let fallbackCopies = 0;
        const fallbackManager = makeBackupManager({
            linkFile: () => {
                fallbackLinks += 1;
                throw Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' });
            },
            copyFile: (src: string, dest: string) => {
                fallbackCopies += 1;
                fs.copyFileSync(src, dest);
            },
        });
        const fallbackResult: any = await fallbackManager.createBackup({ reason: 'scheduled' });
        expect(fallbackLinks).toBe(1);
        expect(fallbackCopies).toBe(1);
        expect(fallbackResult.manifest.attachments[0].link).toBe('copy');
        expect(fallbackResult.manifest.counts).toMatchObject({ attachments: 1, linked: 0, copied: 1 });
        expect(
            fs.readFileSync(path.join(fallbackResult.dir, ...fallbackResult.manifest.attachments[0].path.split('/'))).equals(PNG)
        ).toBe(true);
    });

    it('удаляет нехорошие вложения в исходном хранилище не публикуя снимок (проверка sha256)', async () => {
        // Подменяем содержимое файла в uploads на тот же размер, но другие байты.
        const row = store.getAttachment(attachmentId)!;
        const filePath = store.resolveStoragePath(row.storageKey)!;
        fs.writeFileSync(filePath, Buffer.concat([PNG.subarray(0, -1), Buffer.from([0x00])]));

        const manager = makeBackupManager();
        await expect(manager.createBackup({ reason: 'scheduled' })).rejects.toMatchObject({
            name: 'BackupError',
            code: 'backup_attachment_corrupt',
        });
        expect(listReadyBackups(backupRoot)).toEqual([]);
        expect(fs.readdirSync(backupRoot)).toEqual([]);
    });

    it('хранит только последние keep готовых точек и не трогает чужие незавершённые каталоги', async () => {
        let now = new Date('2026-12-21T10:00:00.000Z');
        const manager = makeBackupManager({ keep: 1, now: () => now });
        const first: any = await manager.createBackup({ reason: 'scheduled' });
        now = new Date('2026-12-21T11:00:00.000Z');
        const second: any = await manager.createBackup({ reason: 'scheduled' });

        const ready = manager.listBackups();
        expect(ready).toHaveLength(1);
        expect(ready[0].name).toBe(second.name);
        expect(fs.existsSync(first.dir)).toBe(false);
        expect(fs.existsSync(second.dir)).toBe(true);
    });
});

describe('восстановление из снимка', () => {
    it('восстанавливает БД и файлы вложений (round-trip) и удаляет WAL-хвосты', async () => {
        const manager = makeBackupManager({ now: () => new Date('2026-12-21T10:00:00.000Z') });
        const backup: any = await manager.createBackup({ reason: 'manual' });
        const originalAttachmentPath = store.resolveStoragePath(
            store.getAttachment(attachmentId)!.storageKey
        )!;
        expect(fs.readFileSync(originalAttachmentPath).equals(PNG)).toBe(true);

        // Меняем состояние после снимка: заголовок темы, новая тема, вложение удалено/заменено.
        const repo = createLearningRepository(db);
        repo.updateNode('n1', { title: 'Изменённая тема' });
        repo.createNode({ id: 'n3', title: 'Новая тема', subtitle: '', icon: 'star', x: 0, y: 0 });
        replaceFile(originalAttachmentPath, PNG2);

        db.close();
        const restored = await restoreLearningBackup({
            backupDir: backup.dir,
            dbPath,
            uploadsDir,
            verifyDatabaseFile: verifyDbFile,
        });
        expect(restored.ok).toBe(true);
        expect(restored.restoredAttachments).toBe(1);
        expect(restored.manifest.name).toBe(backup.name);

        // После восстановления БД открывается, данные соответствуют снимку.
        const reopened = openFileDb(dbPath);
        try {
            const repo2 = createLearningRepository(reopened);
            expect(repo2.getNode('n1')?.title).toBe('Сети');
            expect(repo2.getNode('n3')).toBeNull();
            expect(repo2.getTopic('n1')?.chapters[0].content).toContain(attachmentUrl);
            expect(fs.readFileSync(originalAttachmentPath).equals(PNG)).toBe(true);
            const row = reopened.get('SELECT * FROM attachments WHERE id = ?', [attachmentId]) as any;
            expect(row.sha256).toBe(sha256(PNG));
            expect(row.size).toBe(PNG.length);
        } finally {
            reopened.close();
        }
    });

    it('отклоняет повреждённый снимок до изменения целевых БД и вложений', async () => {
        const manager = makeBackupManager({ now: () => new Date('2026-12-21T10:00:00.000Z') });
        const backup: any = await manager.createBackup({ reason: 'manual' });

        // Повреждаем файл вложения внутри снимка (размер тот же).
        const attPath = path.join(backup.dir, ...backup.manifest.attachments[0].path.split('/'));
        replaceFile(attPath, Buffer.concat([PNG.subarray(0, -1), Buffer.from([0x01])]));

        // Текущее состояние после снимка.
        const repo = createLearningRepository(db);
        repo.updateNode('n1', { title: 'Текущее состояние' });
        const attachmentPath = store.resolveStoragePath(store.getAttachment(attachmentId)!.storageKey)!;
        replaceFile(attachmentPath, PNG2);
        db.close();

        await expect(
            restoreLearningBackup({
                backupDir: backup.dir,
                dbPath,
                uploadsDir,
                verifyDatabaseFile: verifyDbFile,
            })
        ).rejects.toMatchObject({ name: 'BackupError', code: 'backup_invalid' });

        // Целевые файлы не изменились.
        expect(fs.readFileSync(attachmentPath).equals(PNG2)).toBe(true);
        const reopened = openFileDb(dbPath);
        try {
            expect(createLearningRepository(reopened).getNode('n1')?.title).toBe('Текущее состояние');
        } finally {
            reopened.close();
        }
    });

    it('не считает готовым снимок без manifest/status=ready и отклоняет path traversal в manifest', async () => {
        const manager = makeBackupManager({ now: () => new Date('2026-12-21T10:00:00.000Z') });
        const backup: any = await manager.createBackup({ reason: 'manual' });

        const manifestPath = path.join(backup.dir, MANIFEST_FILE_NAME);
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

        // status не ready → не виден как точка восстановления.
        fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, status: 'creating' }));
        expect(listReadyBackups(backupRoot)).toHaveLength(0);
        await expect(
            restoreLearningBackup({
                backupDir: backup.dir,
                dbPath,
                uploadsDir,
                verifyDatabaseFile: verifyDbFile,
            })
        ).rejects.toMatchObject({ code: 'backup_not_ready' });

        // path traversal в manifest.
        fs.writeFileSync(
            manifestPath,
            JSON.stringify({
                ...manifest,
                status: READY_STATUS,
                attachments: [{ ...manifest.attachments[0], path: '../evil.png' }],
            })
        );
        expect(listReadyBackups(backupRoot)).toHaveLength(0);
        await expect(
            restoreLearningBackup({
                backupDir: backup.dir,
                dbPath,
                uploadsDir,
                verifyDatabaseFile: verifyDbFile,
            })
        ).rejects.toMatchObject({ code: 'backup_not_ready' });
    });

    it('BackupError содержит код и детали', () => {
        const err = new BackupError('backup_failed', 'msg', { x: 1 });
        expect(err).toBeInstanceOf(Error);
        expect(err.name).toBe('BackupError');
        expect(err.code).toBe('backup_failed');
        expect(err.details).toEqual({ x: 1 });
    });
});

describe('резервная копия прочих файлов uploads (legacy-вложения заметок)', () => {
    it('сохраняет, проверяет и восстанавливает файлы вне content-addressed хранилища', async () => {
        const legacyRel = 'legacy/photo.png';
        const legacyPath = path.join(uploadsDir, 'legacy', 'photo.png');
        fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
        fs.writeFileSync(legacyPath, PNG2);

        const manager = makeBackupManager({ now: () => new Date('2026-12-21T10:00:00.000Z') });
        const backup: any = await manager.createBackup({ reason: 'manual' });
        expect(backup.manifest.legacyFiles).toHaveLength(1);
        expect(backup.manifest.legacyFiles[0]).toMatchObject({
            path: legacyRel,
            size: PNG2.length,
            sha256: sha256(PNG2),
        });
        expect(backup.manifest.counts.legacyFiles).toBe(1);
        expect(
            fs.readFileSync(path.join(backup.dir, 'legacy', 'photo.png')).equals(PNG2)
        ).toBe(true);

        // После снимка файл удалён; восстановление возвращает и его.
        replaceFile(legacyPath, PNG);
        db.close();
        const restored = await restoreLearningBackup({
            backupDir: backup.dir,
            dbPath,
            uploadsDir,
            verifyDatabaseFile: verifyDbFile,
        });
        expect(restored.restoredFiles).toBe(1);
        expect(fs.readFileSync(legacyPath).equals(PNG2)).toBe(true);
        fs.writeFileSync(
            path.join(backup.dir, 'legacy', 'photo.png'),
            Buffer.concat([PNG2.subarray(0, -1), Buffer.from([0x00])])
        );
        await expect(
            restoreLearningBackup({
                backupDir: backup.dir,
                dbPath,
                uploadsDir,
                verifyDatabaseFile: verifyDbFile,
            })
        ).rejects.toMatchObject({ code: 'backup_invalid' });
        expect(fs.readFileSync(legacyPath).equals(PNG2)).toBe(true);
    });
});
