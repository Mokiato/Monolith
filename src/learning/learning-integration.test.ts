import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';
import yauzl from 'yauzl';
import yazl from 'yazl';
import { createAttachmentStore, ensureAttachmentSchema } from '../attachments/attachment-store';
import { createLearningRepository, ensureLearningSchema } from '../db/learning-repository';
import {
    BUNDLE_FORMAT,
    BUNDLE_LIMITS,
    BUNDLE_ROADMAP_NAME,
    BUNDLE_VERSION,
    MANIFEST_NAME,
    TransferError,
    exportLearnNowJsonFile,
    exportPortableBundleFile,
    importLearnNowJsonFile,
    importPortableBundleFile,
} from './learning-transfer';
import {
    MANIFEST_FILE_NAME,
    READY_STATUS,
    createLearningBackupManager,
    listReadyBackups,
    restoreLearningBackup,
} from './learning-backup';
import { ensureMigrationSchema, runLearnNowMigration } from './learnnow-migration';
import { LEARNING_CHANNELS, registerLearningIpc } from './learning-ipc';
import { lcExternalImageUrl, lcMdToHtml } from '../js/features/learning-canvas';

const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nH0AAAAASUVORK5CYII=',
    'base64'
);
const PNG2 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
);
const PNG_URI = `data:image/png;base64,${PNG.toString('base64')}`;
const PNG2_URI = `data:image/png;base64,${PNG2.toString('base64')}`;
const FIXED_NOW = '2026-12-23T10:00:00.000Z';

function sha256(data: Buffer): string {
    return crypto.createHash('sha256').update(data).digest('hex');
}

function sha256File(filePath: string): string {
    return sha256(fs.readFileSync(filePath));
}

function writeFile(filePath: string, data: string | Buffer) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, data);
}

function writeJson(filePath: string, data: unknown) {
    writeFile(filePath, JSON.stringify(data, null, 2));
}

function replaceFile(filePath: string, data: Buffer) {
    // Новый inode: не меняет по месту файл, связанный hard link со снимком.
    fs.rmSync(filePath, { force: true });
    fs.writeFileSync(filePath, data);
}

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

type DbAdapter = ReturnType<typeof openFileDb>;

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

function backupDb(adapter: DbAdapter, destPath: string): Promise<void> {
    return sqliteBackup(adapter.raw, destPath) as unknown as Promise<void>;
}

function makeEnv() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-learning-integration-'));
    const dataDir = path.join(tmp, 'data');
    const dbPath = path.join(dataDir, 'monolith.db');
    const uploadsDir = path.join(dataDir, 'uploads');
    const backupRoot = path.join(dataDir, 'backups');
    const userDir = path.join(tmp, 'userData', 'Roadmap');
    const seedDir = path.join(tmp, 'seed');
    const docsDir = path.join(tmp, 'docs');
    fs.mkdirSync(userDir, { recursive: true });
    fs.mkdirSync(seedDir, { recursive: true });
    fs.mkdirSync(docsDir, { recursive: true });
    const db = openFileDb(dbPath);
    ensureLearningSchema(db);
    ensureAttachmentSchema(db);
    ensureMigrationSchema(db);
    const store = createAttachmentStore({ db, uploadsDir, maxImageBytes: 1024 * 1024 });
    return { tmp, dataDir, dbPath, uploadsDir, backupRoot, userDir, seedDir, docsDir, db, store };
}

type TestEnv = ReturnType<typeof makeEnv>;

let envs: TestEnv[] = [];

function createEnv(): TestEnv {
    const env = makeEnv();
    envs.push(env);
    return env;
}

function listFiles(root: string, current = root): string[] {
    if (!fs.existsSync(current)) return [];
    const out: string[] = [];
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) out.push(...listFiles(root, full));
        else out.push(path.relative(root, full).split(path.sep).join('/'));
    }
    return out.sort();
}

function snapshotDir(root: string): string[] {
    return listFiles(root).map((rel) => `${rel}:${sha256File(path.join(root, ...rel.split('/')))}`);
}

function count(db: DbAdapter, table: string): number {
    return Number((db.get(`SELECT COUNT(*) AS count FROM ${table}`) as any).count);
}

function syntheticRoadmap() {
    return {
        version: 1,
        updatedAt: '2026-05-01T12:00:00.000Z',
        theme: 'dark',
        nodes: [
            {
                id: 'node-alpha',
                title: 'Алгоритмы',
                subtitle: 'База',
                icon: 'cpu',
                iconColor: 'blue',
                x: 123.75,
                y: -45.5,
                chapters: [
                    {
                        id: 'ch-1',
                        title: 'Первая глава',
                        done: true,
                        content:
                            `# Введение\n\nТекст ![схема](${PNG_URI})\n\n` +
                            `![внешняя](https://cdn.example.com/ext.png)\n\n` +
                            `[сайт](https://example.com/page) [файл](file:///C:/Windows/win.ini) [js](javascript:alert(1))`,
                    },
                    {
                        id: 'ch-2',
                        title: 'Вторая глава',
                        done: false,
                        content: 'Только текст без картинок',
                    },
                ],
            },
            {
                id: 'node-beta',
                title: 'Сети',
                subtitle: '',
                icon: 'globe',
                iconColor: 'green',
                x: -310.25,
                y: 280,
                chapters: [
                    {
                        id: 'ch-3',
                        title: 'HTML-глава',
                        done: false,
                        content:
                            `<p>HTML</p><img src="${PNG_URI}" alt="dup">` +
                            `<img src="${PNG2_URI}" alt="second">`,
                    },
                ],
            },
        ],
        links: [
            { id: 'link-a', from: 'node-alpha', to: 'node-beta' },
            { id: 'link-b', from: 'node-beta', to: 'node-alpha' },
        ],
    };
}

function assertAttachmentFiles(env: TestEnv) {
    const expected: Array<[Buffer, string]> = [
        [PNG, sha256(PNG)],
        [PNG2, sha256(PNG2)],
    ];
    for (const [buffer, digest] of expected) {
        const storageKey = `attachments/${digest.slice(0, 2)}/${digest}.png`;
        const fullPath = path.join(env.uploadsDir, ...storageKey.split('/'));
        expect(fs.existsSync(fullPath), storageKey).toBe(true);
        expect(fs.readFileSync(fullPath).equals(buffer), storageKey).toBe(true);
    }
}

function readZipEntries(filePath: string): Promise<Map<string, Buffer>> {
    return new Promise((resolve, reject) => {
        const out = new Map<string, Buffer>();
        yauzl.open(filePath, { lazyEntries: true }, (err, zip) => {
            if (err || !zip) {
                reject(err || new Error('open failed'));
                return;
            }
            zip.on('error', reject);
            zip.on('end', () => resolve(out));
            zip.on('entry', (entry) => {
                zip.openReadStream(entry, (streamErr, stream) => {
                    if (streamErr || !stream) {
                        reject(streamErr || new Error('stream failed'));
                        return;
                    }
                    const chunks: Buffer[] = [];
                    stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
                    stream.on('error', reject);
                    stream.on('end', () => {
                        out.set(entry.fileName, Buffer.concat(chunks));
                        zip.readEntry();
                    });
                });
            });
            zip.readEntry();
        });
    });
}

function buildZipBuffer(entries: Array<{ name: string; data: Buffer }>): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const zip = new yazl.ZipFile();
        for (const entry of entries) zip.addBuffer(entry.data, entry.name);
        zip.end();
        const chunks: Buffer[] = [];
        zip.outputStream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        zip.outputStream.on('error', reject);
        zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
    });
}

function patchZipEntryName(zipBuffer: Buffer, oldName: string, newName: string): Buffer {
    if (Buffer.byteLength(oldName) !== Buffer.byteLength(newName)) {
        throw new Error('patchZipEntryName requires equal lengths');
    }
    const from = Buffer.from(oldName, 'utf8');
    const to = Buffer.from(newName, 'utf8');
    const out = Buffer.from(zipBuffer);
    let index = 0;
    let replaced = 0;
    while ((index = out.indexOf(from, index)) !== -1) {
        to.copy(out, index);
        index += to.length;
        replaced += 1;
    }
    if (replaced < 2) throw new Error('expected local + central directory header');
    return out;
}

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
            return await fn({ sender: {} }, payload);
        },
    };
}

async function migrateSynthetic(env: TestEnv, roadmap = syntheticRoadmap()) {
    const sourcePath = path.join(env.userDir, 'roadmap.json');
    writeJson(sourcePath, roadmap);
    const result = await runLearnNowMigration({
        db: env.db,
        attachmentStore: env.store,
        userDataDirs: [env.userDir],
        seedFiles: [],
        now: () => FIXED_NOW,
    });
    return { sourcePath, result };
}

beforeEach(() => {
    envs = [];
});

afterEach(() => {
    vi.unstubAllGlobals();
    for (const env of envs) {
        try {
            env.db.close();
        } catch (_) {}
        fs.rmSync(env.tmp, { recursive: true, force: true });
    }
    envs = [];
});

describe('интеграционный сценарий обучения на файловой БД', () => {
    it('переносит roadmap.json один раз, сохраняет ID/координаты/порядок/главы/связи и вложения по sha256', async () => {
        const fetchStub = vi.fn(async () => {
            throw new Error('внешние изображения не должны загружаться автоматически');
        });
        vi.stubGlobal('fetch', fetchStub);

        const env = createEnv();
        const sourcePath = path.join(env.userDir, 'roadmap.json');
        writeJson(sourcePath, syntheticRoadmap());
        const seedPath = path.join(env.seedDir, 'roadmap.json');
        writeJson(seedPath, {
            version: 1,
            nodes: [{ id: 'seed-unexpected', title: 'Сид не должен подмениться', chapters: [] }],
            links: [],
        });
        const sourceBefore = fs.readFileSync(sourcePath);
        const sourceHash = sha256(sourceBefore);

        const result: any = await runLearnNowMigration({
            db: env.db,
            attachmentStore: env.store,
            userDataDirs: [env.userDir],
            seedFiles: [seedPath],
            now: () => FIXED_NOW,
        });

        expect(result.status).toBe('migrated');
        expect(result.sourceKind).toBe('user_main');
        expect(result.sourceFile).toBe('roadmap.json');
        expect(result.sourceHash).toBe(sourceHash);
        expect(result.counts).toEqual({ nodes: 2, links: 2, chapters: 3, attachments: 2 });
        expect(fs.readFileSync(sourcePath).equals(sourceBefore)).toBe(true);
        expect(fetchStub).not.toHaveBeenCalled();

        const repo = createLearningRepository(env.db);
        const summary = repo.getGraphSummary();
        expect(summary.nodes.map((n: any) => n.id)).toEqual(['node-alpha', 'node-beta']);
        expect(jsonLinks(summary)).toEqual([
            { id: 'link-a', from: 'node-alpha', to: 'node-beta' },
            { id: 'link-b', from: 'node-beta', to: 'node-alpha' },
        ]);

        const alpha = repo.getNode('node-alpha') as any;
        expect(alpha).toMatchObject({
            id: 'node-alpha',
            title: 'Алгоритмы',
            subtitle: 'База',
            icon: 'cpu',
            iconColor: 'blue',
            x: 123.75,
            y: -45.5,
            order: 0,
        });
        const beta = repo.getNode('node-beta') as any;
        expect(beta).toMatchObject({
            id: 'node-beta',
            title: 'Сети',
            subtitle: '',
            icon: 'globe',
            iconColor: 'green',
            x: -310.25,
            y: 280,
            order: 1,
        });

        const alphaTopic = repo.getTopic('node-alpha') as any;
        expect(alphaTopic.chapters.map((c: any) => [c.id, c.order])).toEqual([
            ['ch-1', 0],
            ['ch-2', 1],
        ]);
        expect(alphaTopic.chapters[0]).toMatchObject({ title: 'Первая глава', done: true });
        expect(alphaTopic.chapters[1]).toMatchObject({ title: 'Вторая глава', done: false });
        const content1 = alphaTopic.chapters[0].content;
        expect(content1).not.toContain('data:image');
        expect(content1).toContain('https://cdn.example.com/ext.png');
        expect(content1).toContain('https://example.com/page');
        const alphaAssetUrl = /monolith-asset:\/\/att-[a-f0-9]{32}/.exec(content1)?.[0] || '';
        expect(alphaAssetUrl).toMatch(/^monolith-asset:\/\/att-[a-f0-9]{32}$/);

        const betaTopic = repo.getTopic('node-beta') as any;
        expect(betaTopic.chapters[0].content).not.toContain('data:image');
        const betaAssetUrls = betaTopic.chapters[0].content.match(
            /monolith-asset:\/\/att-[a-f0-9]{32}/g
        ) || [];
        expect(betaAssetUrls).toHaveLength(2);
        expect(betaAssetUrls[0]).toBe(alphaAssetUrl);

        expect(count(env.db, 'attachments')).toBe(2);
        expect(count(env.db, 'attachment_refs')).toBe(3);
        const rows = env.db.all('SELECT id, storage_key, mime, size, sha256 FROM attachments') as any[];
        expect(rows).toHaveLength(2);
        for (const row of rows) {
            const digest = row.sha256;
            expect(digest).toMatch(/^[a-f0-9]{64}$/);
            expect(row.mime).toBe('image/png');
            expect(row.storage_key).toBe(`attachments/${digest.slice(0, 2)}/${digest}.png`);
            const filePath = path.join(env.uploadsDir, ...row.storage_key.split('/'));
            expect(fs.existsSync(filePath)).toBe(true);
            expect(sha256File(filePath)).toBe(digest);
        }
        assertAttachmentFiles(env);
        expect(env.store.readAsDataUrl(alphaAssetUrl)?.dataUrl).toBe(PNG_URI);

        const marker = env.db.get(
            "SELECT * FROM learning_migrations WHERE name = 'learnnow'"
        ) as any;
        expect(marker).toMatchObject({
            status: 'completed',
            source_kind: 'user_main',
            source_file: 'roadmap.json',
            source_sha256: sourceHash,
            node_count: 2,
            link_count: 2,
            chapter_count: 3,
            attachment_count: 2,
            completed_at: FIXED_NOW,
        });

        // Повторный запуск после удаления источника: импорт не повторяется и сид не подменяет данные.
        const dbCountsBefore = {
            nodes: count(env.db, 'learning_nodes'),
            links: count(env.db, 'learning_links'),
            chapters: count(env.db, 'learning_chapters'),
            attachments: count(env.db, 'attachments'),
            refs: count(env.db, 'attachment_refs'),
            markers: count(env.db, 'learning_migrations'),
        };
        const filesBefore = snapshotDir(env.uploadsDir);
        fs.rmSync(sourcePath);

        const second: any = await runLearnNowMigration({
            db: env.db,
            attachmentStore: env.store,
            userDataDirs: [env.userDir],
            seedFiles: [seedPath],
            now: () => '2026-12-24T00:00:00.000Z',
        });
        expect(second.status).toBe('already_migrated');
        expect(second.counts).toEqual(result.counts);
        expect(second.marker.completedAt).toBe(FIXED_NOW);
        expect(repo.getNode('seed-unexpected')).toBeNull();
        expect({
            nodes: count(env.db, 'learning_nodes'),
            links: count(env.db, 'learning_links'),
            chapters: count(env.db, 'learning_chapters'),
            attachments: count(env.db, 'attachments'),
            refs: count(env.db, 'attachment_refs'),
            markers: count(env.db, 'learning_migrations'),
        }).toEqual(dbCountsBefore);
        expect(snapshotDir(env.uploadsDir)).toEqual(filesBefore);
        expect(fetchStub).not.toHaveBeenCalled();
    });

    it('при повреждённом roadmap.json использует roadmap.backup.json, а без него не подменяет ошибку сидом', async () => {
        const env = createEnv();
        const mainPath = path.join(env.userDir, 'roadmap.json');
        const backupPath = path.join(env.userDir, 'roadmap.backup.json');
        const seedPath = path.join(env.seedDir, 'roadmap.json');
        writeFile(mainPath, '{"version":1,"nodes":[');
        writeJson(backupPath, {
            version: 1,
            updatedAt: '2026-04-01T00:00:00.000Z',
            nodes: [
                {
                    id: 'node-backup',
                    title: 'Из резервного файла',
                    x: 5.5,
                    y: 6.5,
                    chapters: [{ id: 'ch-backup', title: 'Глава', done: true, content: `![ok](${PNG_URI})` }],
                },
            ],
            links: [],
        });
        writeJson(seedPath, {
            version: 1,
            nodes: [{ id: 'seed-unexpected', title: 'Сид', chapters: [] }],
            links: [],
        });
        const mainBefore = fs.readFileSync(mainPath);
        const backupBefore = fs.readFileSync(backupPath);

        const result: any = await runLearnNowMigration({
            db: env.db,
            attachmentStore: env.store,
            userDataDirs: [env.userDir],
            seedFiles: [seedPath],
            now: () => FIXED_NOW,
        });
        expect(result.status).toBe('migrated');
        expect(result.sourceKind).toBe('user_backup');
        expect(result.sourceFile).toBe('roadmap.backup.json');
        expect(result.counts).toEqual({ nodes: 1, links: 0, chapters: 1, attachments: 1 });
        expect(fs.readFileSync(mainPath).equals(mainBefore)).toBe(true);
        expect(fs.readFileSync(backupPath).equals(backupBefore)).toBe(true);

        const repo = createLearningRepository(env.db);
        expect(repo.getGraphSummary().nodes.map((n: any) => n.id)).toEqual(['node-backup']);
        expect(repo.getNode('seed-unexpected')).toBeNull();
        expect(repo.getNode('node-backup')).toMatchObject({ x: 5.5, y: 6.5 });
        const markerKey = `attachments/${sha256(PNG).slice(0, 2)}/${sha256(PNG)}.png`;
        const markerFile = path.join(env.uploadsDir, ...markerKey.split('/'));
        expect(fs.existsSync(markerFile)).toBe(true);
        expect(fs.readFileSync(markerFile).equals(PNG)).toBe(true);
        const marker = env.db.get(
            "SELECT * FROM learning_migrations WHERE name = 'learnnow'"
        ) as any;
        const details = JSON.parse(marker.details_json);
        expect(details.fallbackFailures).toHaveLength(1);
        expect(details.fallbackFailures[0]).toMatchObject({
            source: 'roadmap.json',
            reason: 'invalid_json',
        });

        // Если резервного пользовательского файла нет, ошибка не маскируется стартовым набором.
        const env2 = createEnv();
        const main2 = path.join(env2.userDir, 'roadmap.json');
        const seed2 = path.join(env2.seedDir, 'roadmap.json');
        writeFile(main2, '{"version":1,"nodes":[');
        writeJson(seed2, {
            version: 1,
            nodes: [{ id: 'seed-unexpected', title: 'Сид', chapters: [] }],
            links: [],
        });
        const main2Before = fs.readFileSync(main2);
        const failed: any = await runLearnNowMigration({
            db: env2.db,
            attachmentStore: env2.store,
            userDataDirs: [env2.userDir],
            seedFiles: [seed2],
            now: () => FIXED_NOW,
        });
        expect(failed.status).toBe('error');
        expect(failed.code).toBe('source_invalid');
        expect(failed.details.failures[0]).toMatchObject({
            source: 'roadmap.json',
            reason: 'invalid_json',
        });
        expect(count(env2.db, 'learning_nodes')).toBe(0);
        expect(count(env2.db, 'learning_links')).toBe(0);
        expect(count(env2.db, 'learning_chapters')).toBe(0);
        expect(count(env2.db, 'attachments')).toBe(0);
        expect(count(env2.db, 'learning_migrations')).toBe(0);
        expect(listFiles(env2.uploadsDir)).toEqual([]);
        expect(fs.readFileSync(main2).equals(main2Before)).toBe(true);
    });

    it('экспортирует и импортирует LearnNow JSON и portable bundle, обрабатывает пустой граф и ошибки импорта', async () => {
        const fetchStub = vi.fn(async () => {
            throw new Error('сеть не должна использоваться при импорте/экспорте');
        });
        vi.stubGlobal('fetch', fetchStub);

        const envA = createEnv();
        const sourceFile = path.join(envA.tmp, 'source-roadmap.json');
        writeJson(sourceFile, syntheticRoadmap());

        let recoveryCalls = 0;
        const first: any = await importLearnNowJsonFile({
            db: envA.db,
            attachmentStore: envA.store,
            filePath: sourceFile,
            now: FIXED_NOW,
            createRecoveryPoint: async () => {
                recoveryCalls += 1;
                return { ok: true, name: 'not-needed-for-empty-graph' };
            },
        });
        expect(first.ok).toBe(true);
        expect(first.canceled).toBe(false);
        expect(first.counts).toEqual({ nodes: 2, links: 2, chapters: 3, attachments: 2 });
        expect(recoveryCalls).toBe(0);
        assertAttachmentFiles(envA);

        const exportedFile = path.join(envA.tmp, 'exported.json');
        const exported: any = await exportLearnNowJsonFile({
            db: envA.db,
            attachmentStore: envA.store,
            filePath: exportedFile,
            now: '2026-12-23T11:00:00.000Z',
        });
        expect(exported.ok).toBe(true);
        expect(exported.counts).toMatchObject({ nodes: 2, links: 2, chapters: 3 });
        const exportedDoc = JSON.parse(fs.readFileSync(exportedFile, 'utf8'));
        expect(exportedDoc.version).toBe(1);
        expect(exportedDoc.updatedAt).toBe('2026-05-01T12:00:00.000Z');
        expect(exportedDoc.nodes.map((n: any) => n.id)).toEqual(['node-alpha', 'node-beta']);
        expect(exportedDoc.nodes[0]).toMatchObject({ x: 123.75, y: -45.5 });
        expect(exportedDoc.links.map((l: any) => [l.id, l.from, l.to])).toEqual([
            ['link-a', 'node-alpha', 'node-beta'],
            ['link-b', 'node-beta', 'node-alpha'],
        ]);
        const exportedText = JSON.stringify(exportedDoc);
        expect(exportedText).not.toContain('monolith-asset://');
        expect(exportedDoc.nodes[0].chapters[0].content).toContain(PNG_URI);
        expect(exportedDoc.nodes[0].chapters[0].content).toContain(
            'https://cdn.example.com/ext.png'
        );

        // Импорт экспортированного JSON в чистую файловую БД.
        const envB = createEnv();
        const importedJson: any = await importLearnNowJsonFile({
            db: envB.db,
            attachmentStore: envB.store,
            filePath: exportedFile,
            now: FIXED_NOW,
        });
        expect(importedJson.ok).toBe(true);
        expect(importedJson.counts).toEqual({ nodes: 2, links: 2, chapters: 3, attachments: 2 });
        assertAttachmentFiles(envB);
        const repoB = createLearningRepository(envB.db);
        expect(jsonLinks(repoB.getGraphSummary())).toEqual([
            { id: 'link-a', from: 'node-alpha', to: 'node-beta' },
            { id: 'link-b', from: 'node-beta', to: 'node-alpha' },
        ]);
        expect(repoB.getTopic('node-alpha')?.chapters[0].content).not.toContain('data:image');

        // Экспорт portable bundle и проверка содержимого архива.
        const bundlePath = path.join(envB.tmp, 'learning-bundle.zip');
        const exportedBundle: any = await exportPortableBundleFile({
            db: envB.db,
            attachmentStore: envB.store,
            filePath: bundlePath,
            now: FIXED_NOW,
        });
        expect(exportedBundle.ok).toBe(true);
        expect(exportedBundle.counts).toMatchObject({ nodes: 2, links: 2, chapters: 3, attachments: 2 });
        const entries = await readZipEntries(bundlePath);
        const pngSha = sha256(PNG);
        const png2Sha = sha256(PNG2);
        const attPaths = [
            `attachments/${pngSha.slice(0, 2)}/${pngSha}.png`,
            `attachments/${png2Sha.slice(0, 2)}/${png2Sha}.png`,
        ];
        expect(Array.from(entries.keys()).sort()).toEqual(
            [MANIFEST_NAME, BUNDLE_ROADMAP_NAME, ...attPaths].sort()
        );
        const manifest = JSON.parse(entries.get(MANIFEST_NAME)!.toString('utf8'));
        expect(manifest).toMatchObject({
            format: BUNDLE_FORMAT,
            version: BUNDLE_VERSION,
            createdAt: FIXED_NOW,
            roadmap: BUNDLE_ROADMAP_NAME,
        });
        expect(manifest.attachments).toHaveLength(2);
        const manifestBySha = new Map(manifest.attachments.map((a: any) => [a.sha256, a]));
        expect(manifestBySha.get(pngSha)).toMatchObject({
            mime: 'image/png',
            size: PNG.length,
            path: attPaths[0],
        });
        expect(manifestBySha.get(png2Sha)).toMatchObject({
            mime: 'image/png',
            size: PNG2.length,
            path: attPaths[1],
        });
        expect(entries.get(attPaths[0])!.equals(PNG)).toBe(true);
        expect(entries.get(attPaths[1])!.equals(PNG2)).toBe(true);
        const bundleRoadmap = entries.get(BUNDLE_ROADMAP_NAME)!.toString('utf8');
        expect(bundleRoadmap).not.toContain('data:image');
        expect(bundleRoadmap).toContain('monolith-asset://att-');

        // Импорт portable bundle в чистую БД.
        const envC = createEnv();
        const importedBundle: any = await importPortableBundleFile({
            db: envC.db,
            attachmentStore: envC.store,
            filePath: bundlePath,
            now: FIXED_NOW,
        });
        expect(importedBundle.ok).toBe(true);
        expect(importedBundle.counts).toEqual({ nodes: 2, links: 2, chapters: 3, attachments: 2 });
        assertAttachmentFiles(envC);
        const repoC = createLearningRepository(envC.db);
        expect(jsonLinks(repoC.getGraphSummary())).toEqual([
            { id: 'link-a', from: 'node-alpha', to: 'node-beta' },
            { id: 'link-b', from: 'node-beta', to: 'node-alpha' },
        ]);
        const contentC = repoC.getTopic('node-alpha')!.chapters[0].content;
        expect(contentC).not.toContain('data:image');
        expect(contentC).toContain('monolith-asset://att-');
        expect(contentC).toContain('https://cdn.example.com/ext.png');
        expect(fetchStub).not.toHaveBeenCalled();

        // Валидный пустой граф: импорт и экспорт без ошибок.
        const emptyEnv = createEnv();
        const emptyFile = path.join(emptyEnv.tmp, 'empty.json');
        writeJson(emptyFile, { version: 1, nodes: [], links: [] });
        const emptyImport: any = await importLearnNowJsonFile({
            db: emptyEnv.db,
            attachmentStore: emptyEnv.store,
            filePath: emptyFile,
            now: FIXED_NOW,
        });
        expect(emptyImport.ok).toBe(true);
        expect(emptyImport.counts).toEqual({ nodes: 0, links: 0, chapters: 0, attachments: 0 });
        const emptyRepo = createLearningRepository(emptyEnv.db);
        expect(emptyRepo.getGraphSummary().nodes).toEqual([]);
        expect(emptyRepo.getGraphSummary().links).toEqual([]);
        const emptyExportFile = path.join(emptyEnv.tmp, 'empty-export.json');
        await exportLearnNowJsonFile({
            db: emptyEnv.db,
            attachmentStore: emptyEnv.store,
            filePath: emptyExportFile,
            now: FIXED_NOW,
        });
        expect(JSON.parse(fs.readFileSync(emptyExportFile, 'utf8'))).toMatchObject({
            version: 1,
            nodes: [],
            links: [],
        });

        // Ошибки импорта не меняют существующий граф и файлы вложений.
        const countsBefore = {
            nodes: count(envC.db, 'learning_nodes'),
            links: count(envC.db, 'learning_links'),
            chapters: count(envC.db, 'learning_chapters'),
            attachments: count(envC.db, 'attachments'),
            refs: count(envC.db, 'attachment_refs'),
        };
        const filesBefore = snapshotDir(envC.uploadsDir);

        const badJson = path.join(envC.tmp, 'broken.json');
        writeFile(badJson, '{"version":1,"nodes":[');
        await expect(
            importLearnNowJsonFile({ db: envC.db, attachmentStore: envC.store, filePath: badJson })
        ).rejects.toMatchObject({ name: 'TransferError', code: 'source_invalid' });

        const badVersion = path.join(envC.tmp, 'future.json');
        writeJson(badVersion, { ...syntheticRoadmap(), version: 99 });
        await expect(
            importLearnNowJsonFile({
                db: envC.db,
                attachmentStore: envC.store,
                filePath: badVersion,
            })
        ).rejects.toMatchObject({ name: 'TransferError', code: 'unsupported_version' });

        const badAssetJson = path.join(envC.tmp, 'asset-path.json');
        writeJson(badAssetJson, {
            version: 1,
            nodes: [
                {
                    id: 'x',
                    title: 'X',
                    chapters: [
                        {
                            id: 'c',
                            title: 'C',
                            content: '![x](monolith-asset://att-0123456789abcdef0123456789abcdef)',
                        },
                    ],
                },
            ],
            links: [],
        });
        await expect(
            importLearnNowJsonFile({
                db: envC.db,
                attachmentStore: envC.store,
                filePath: badAssetJson,
            })
        ).rejects.toMatchObject({ name: 'TransferError', code: 'source_invalid' });

        // Path traversal в ZIP-архиве отклоняется до извлечения файлов и изменения графа.
        const safeBaseZip = await buildZipBuffer([
            {
                name: MANIFEST_NAME,
                data: Buffer.from(
                    JSON.stringify({
                        format: BUNDLE_FORMAT,
                        version: BUNDLE_VERSION,
                        roadmap: BUNDLE_ROADMAP_NAME,
                        attachments: [],
                    })
                ),
            },
            {
                name: BUNDLE_ROADMAP_NAME,
                data: Buffer.from(JSON.stringify({ version: 1, nodes: [], links: [] })),
            },
            { name: 'xx/evil.txt', data: Buffer.from('evil') },
        ]);
        const evilZipPath = path.join(envC.tmp, 'evil.zip');
        fs.writeFileSync(evilZipPath, patchZipEntryName(safeBaseZip, 'xx/evil.txt', '../evil.txt'));
        await expect(
            importPortableBundleFile({
                db: envC.db,
                attachmentStore: envC.store,
                filePath: evilZipPath,
            })
        ).rejects.toMatchObject({ name: 'TransferError', code: 'unsafe_path' });

        const corruptBundle = path.join(envC.tmp, 'corrupt.zip');
        writeFile(corruptBundle, 'not a zip archive');
        await expect(
            importPortableBundleFile({
                db: envC.db,
                attachmentStore: envC.store,
                filePath: corruptBundle,
            })
        ).rejects.toBeInstanceOf(TransferError);

        expect({
            nodes: count(envC.db, 'learning_nodes'),
            links: count(envC.db, 'learning_links'),
            chapters: count(envC.db, 'learning_chapters'),
            attachments: count(envC.db, 'attachments'),
            refs: count(envC.db, 'attachment_refs'),
        }).toEqual(countsBefore);
        expect(snapshotDir(envC.uploadsDir)).toEqual(filesBefore);
        expect(fs.existsSync(path.join(envC.tmp, 'evil.txt'))).toBe(false);
        expect(BUNDLE_LIMITS.attachmentBytes).toBeGreaterThan(0);
    });

    it('создаёт атомарную резервную копию и восстанавливает SQLite вместе с вложениями и legacy-файлами', async () => {
        const env = createEnv();
        const { result } = await migrateSynthetic(env);
        expect(result.status).toBe('migrated');

        const legacyFile = path.join(env.uploadsDir, 'legacy-note.bin');
        writeFile(legacyFile, Buffer.from('legacy-upload-content'));

        const manager = createLearningBackupManager({
            backupRoot: env.backupRoot,
            db: env.db,
            uploadsDir: env.uploadsDir,
            keep: 10,
            backupDatabase: backupDb,
            verifyDatabaseFile: verifyDbFile,
            now: () => new Date('2026-12-23T12:00:00.000Z'),
        });
        const backup: any = await manager.createBackup({ reason: 'manual' });
        expect(backup.ok).toBe(true);
        expect(backup.name).toMatch(/^backup-/);
        expect(listReadyBackups(env.backupRoot)).toHaveLength(1);
        expect(fs.readdirSync(env.backupRoot)).toEqual([backup.name]);
        expect(fs.readdirSync(env.backupRoot).some((name) => name.startsWith('.tmp-'))).toBe(false);

        const manifest = JSON.parse(
            fs.readFileSync(path.join(backup.dir, MANIFEST_FILE_NAME), 'utf8')
        );
        expect(manifest).toMatchObject({
            status: READY_STATUS,
            name: backup.name,
            reason: 'manual',
            database: { path: 'monolith.db', quickCheck: 'ok' },
        });
        expect(manifest.attachments).toHaveLength(2);
        expect(manifest.legacyFiles).toHaveLength(1);
        expect(manifest.legacyFiles[0]).toMatchObject({
            path: 'legacy-note.bin',
            size: Buffer.byteLength('legacy-upload-content'),
        });
        expect(verifyDbFile(path.join(backup.dir, 'monolith.db'))).toBe(true);
        for (const att of manifest.attachments) {
            const copiedPath = path.join(backup.dir, ...att.path.split('/'));
            expect(fs.existsSync(copiedPath)).toBe(true);
            expect(sha256File(copiedPath)).toBe(att.sha256);
        }

        // Меняем состояние после снимка: БД, вложения и legacy-файл.
        const repo = createLearningRepository(env.db);
        repo.updateNode('node-alpha', { title: 'Изменённая тема', x: 999 });
        repo.createNode({ id: 'node-temp', title: 'Временная', subtitle: '', icon: 'star', x: 0, y: 0 });
        const rows = env.db.all('SELECT storage_key, sha256 FROM attachments') as any[];
        for (const row of rows) {
            const filePath = env.store.resolveStoragePath(row.storage_key)!;
            if (row.sha256 === sha256(PNG)) replaceFile(filePath, PNG2);
            else fs.rmSync(filePath, { force: true });
        }
        fs.rmSync(legacyFile, { force: true });
        writeFile(path.join(env.uploadsDir, 'extra-after-backup.txt'), 'extra');

        env.db.close();
        const restored: any = await restoreLearningBackup({
            backupDir: backup.dir,
            dbPath: env.dbPath,
            uploadsDir: env.uploadsDir,
            verifyDatabaseFile: verifyDbFile,
        });
        expect(restored.ok).toBe(true);
        expect(restored.restoredAttachments).toBe(2);
        expect(restored.restoredFiles).toBe(1);

        env.db = openFileDb(env.dbPath);
        const reopenedRepo = createLearningRepository(env.db);
        expect(reopenedRepo.getNode('node-alpha')).toMatchObject({
            title: 'Алгоритмы',
            x: 123.75,
            y: -45.5,
        });
        expect(reopenedRepo.getNode('node-temp')).toBeNull();
        expect(jsonLinks(reopenedRepo.getGraphSummary())).toEqual([
            { id: 'link-a', from: 'node-alpha', to: 'node-beta' },
            { id: 'link-b', from: 'node-beta', to: 'node-alpha' },
        ]);
        expect(reopenedRepo.getTopic('node-alpha')?.chapters.map((c: any) => c.id)).toEqual([
            'ch-1',
            'ch-2',
        ]);
        assertAttachmentFiles(env);
        expect(count(env.db, 'attachments')).toBe(2);
        expect(count(env.db, 'attachment_refs')).toBe(3);
        expect(fs.readFileSync(legacyFile, 'utf8')).toBe('legacy-upload-content');
    });

    it('не загружает внешние изображения автоматически и не даёт доступ к произвольным путям и файлам', async () => {
        const globalFetchStub = vi.fn(async () => {
            throw new Error('renderer/main не должен сам ходить в сеть');
        });
        vi.stubGlobal('fetch', globalFetchStub);

        const env = createEnv();
        const roadmap = syntheticRoadmap();
        roadmap.nodes[0].chapters[0].content =
            'Текст [сайт](https://example.com/page) ' +
            '[файл](file:///C:/Windows/win.ini) ![внешняя](https://cdn.example.com/ext.png)';
        roadmap.nodes[1].chapters[0].content = 'Только текст';
        const sourcePath = path.join(env.userDir, 'roadmap.json');
        writeJson(sourcePath, roadmap);
        const migrated: any = await runLearnNowMigration({
            db: env.db,
            attachmentStore: env.store,
            userDataDirs: [env.userDir],
            seedFiles: [],
            now: () => FIXED_NOW,
        });
        expect(migrated.status).toBe('migrated');
        expect(migrated.counts).toEqual({ nodes: 2, links: 2, chapters: 3, attachments: 0 });
        expect(globalFetchStub).not.toHaveBeenCalled();
        const migratedContent =
            createLearningRepository(env.db).getTopic('node-alpha')?.chapters[0].content || '';
        expect(migratedContent).toContain('https://cdn.example.com/ext.png');
        expect(migratedContent).not.toContain('data:image');

        // Безопасные ссылки и внешние картинки: renderer не создаёт <a>/<img> для опасных и внешних URL.
        const rendered = lcMdToHtml(
            '[файл](file:///C:/Windows/win.ini)\n' +
                '[js](javascript:alert(1))\n' +
                '[почта](mailto:a@b.c)\n' +
                '[сайт](https://example.com/page)\n\n' +
                '![внешняя](https://cdn.example.com/ext.png)'
        );
        expect(rendered).not.toContain('<a href="file:');
        expect(rendered).not.toContain('<a href="javascript:');
        expect(rendered).not.toContain('<a href="mailto:');
        expect(rendered).toContain(
            '<a href="https://example.com/page" target="_blank" rel="noreferrer">сайт</a>'
        );
        expect(rendered).not.toContain('<img src="https://cdn.example.com/ext.png"');
        expect(rendered).toContain('data-ext-src="https://cdn.example.com/ext.png"');
        expect(lcExternalImageUrl('https://cdn.example.com/ext.png').ok).toBe(true);
        for (const bad of [
            'http://cdn.example.com/ext.png',
            'file:///C:/Windows/win.ini',
            'javascript:alert(1)',
            'https://127.0.0.1/ext.png',
            'https://localhost/ext.png',
            'https://user:pass@cdn.example.com/ext.png',
        ]) {
            expect(lcExternalImageUrl(bad).ok, bad).toBe(false);
        }

        // Хранилище не раскрывает пути вне uploads и произвольные protocol-URL.
        expect(env.store.resolveStoragePath('../outside.png')).toBeNull();
        expect(env.store.resolveStoragePath('attachments/aa/../../../outside.png')).toBeNull();
        expect(
            env.store.resolveProtocolUrl('monolith-asset://att-0123456789abcdef0123456789abcdef')
        ).toBeNull();

        const ipc = createFakeIpcMain();
        const fetchCalls: string[] = [];
        const fetched = {
            status: 200,
            headers: {
                get(name: string) {
                    return name.toLowerCase() === 'content-type' ? 'image/png' : null;
                },
            },
            body: null,
            async arrayBuffer() {
                return PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.byteLength);
            },
        };
        registerLearningIpc({
            ipcMain: ipc,
            getDb: () => env.db,
            getAttachmentStore: () => env.store,
            getMainWindow: () => ({}),
            showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
            showSaveDialog: async () => ({ canceled: true }),
            showMessageBox: async () => ({ response: 0 }),
            createRecoveryPoint: async () => ({ ok: true, name: 'backup-test' }),
            getSeedFiles: () => [],
            getDocumentsDir: () => env.docsDir,
            openDataFolder: async () => ({ ok: true }),
            fetchImpl: async (url: string) => {
                fetchCalls.push(url);
                return fetched;
            },
            maxExternalImageBytes: 1024 * 1024,
            externalImageTimeoutMs: 1000,
            waitReady: async () => {},
            getMigrationStatus: () => ({
                state: 'completed',
                result: { status: 'migrated' },
                updatedAt: FIXED_NOW,
            }),
            retryMigration: async () => {},
            logError: () => {},
        });

        for (const url of [
            'http://cdn.example.com/a.png',
            'https://localhost/a.png',
            'https://127.0.0.1/a.png',
            'file:///C:/Windows/win.ini',
            'javascript:alert(1)',
        ]) {
            const res: any = await ipc.invoke(LEARNING_CHANNELS.downloadImage, { url });
            expect(res, url).toEqual({ ok: false, error: 'unsafe_url' });
        }
        expect(fetchCalls).toEqual([]);

        // Явное действие пользователя: единственный сетевой запрос через main-процесс.
        const downloaded: any = await ipc.invoke(LEARNING_CHANNELS.downloadImage, {
            url: 'https://cdn.example.com/pic.png',
        });
        expect(downloaded.ok).toBe(true);
        expect(fetchCalls).toEqual(['https://cdn.example.com/pic.png']);
        expect(downloaded.attachment.url).toMatch(/^monolith-asset:\/\/att-[a-f0-9]{32}$/);
        expect(downloaded.attachment).toMatchObject({
            mime: 'image/png',
            size: PNG.length,
            originalName: 'pic.png',
        });
        const serialized = JSON.stringify(downloaded);
        expect(serialized).not.toContain(env.uploadsDir);
        expect(serialized).not.toContain(env.dbPath);
        expect(serialized).not.toMatch(/stack|sha256/i);
        const stored = env.store.resolveProtocolUrl(downloaded.attachment.url);
        expect(stored).not.toBeNull();
        expect(fs.readFileSync(stored!.filePath).equals(PNG)).toBe(true);

        // Путь из аргументов renderer не используется: addImage берёт путь только из native dialog.
        const attachmentsBefore = count(env.db, 'attachments');
        const addRes: any = await ipc.invoke(LEARNING_CHANNELS.addImage, {
            filePath: 'C:\\Windows\\win.ini',
        });
        expect(addRes).toEqual({ ok: true, canceled: true });
        expect(count(env.db, 'attachments')).toBe(attachmentsBefore);
        expect(globalFetchStub).not.toHaveBeenCalled();
    });
});

function jsonLinks(summary: { links: any[] }) {
    return summary.links.map((l) => ({ id: l.id, from: l.from, to: l.to }));
}

describe('стартовый набор LearnNow из исходников', () => {
    it('содержит 54 темы и 282 главы, переносится в SQLite без изменения исходника', async () => {
        const seedRoot = path.resolve(__dirname, '../../../LearnNow');
        const seedJsonPath = path.join(seedRoot, 'roadmap.json');
        const seedJsPath = path.join(seedRoot, 'roadmap.js');
        if (!fs.existsSync(seedJsonPath)) return;

        const seedBefore = fs.readFileSync(seedJsonPath);
        const seedHash = sha256(seedBefore);
        const seed = JSON.parse(seedBefore.toString('utf8'));
        const chapterCount = (doc: any) =>
            (doc.nodes || []).reduce(
                (sum: number, node: any) =>
                    sum + (Array.isArray(node.chapters) ? node.chapters.length : 0),
                0
            );

        expect(seed.nodes).toHaveLength(54);
        expect(chapterCount(seed)).toBe(282);
        expect(seed.links || []).toHaveLength(67);

        if (fs.existsSync(seedJsPath)) {
            const jsText = fs.readFileSync(seedJsPath, 'utf8');
            const prefixIndex = jsText.indexOf('window.__ROADMAP_SEED__');
            const start = jsText.indexOf('{', prefixIndex);
            const end = jsText.lastIndexOf('}');
            expect(prefixIndex).toBeGreaterThanOrEqual(0);
            expect(start).toBeGreaterThanOrEqual(0);
            expect(end).toBeGreaterThan(start);
            const jsSeed = JSON.parse(jsText.slice(start, end + 1));
            expect(jsSeed.nodes).toHaveLength(54);
            expect(chapterCount(jsSeed)).toBe(282);
            expect(jsSeed.links || []).toHaveLength(67);
        }

        const env = createEnv();
        const result: any = await runLearnNowMigration({
            db: env.db,
            attachmentStore: env.store,
            userDataDirs: [path.join(env.tmp, 'absent-user-data')],
            seedFiles: [seedJsonPath, seedJsPath],
            now: () => FIXED_NOW,
        });
        expect(result.status).toBe('migrated');
        expect(result.sourceKind).toBe('bundled_seed');
        expect(result.sourceFile).toBe('roadmap.json');
        expect(result.sourceHash).toBe(seedHash);
        expect(result.counts).toMatchObject({
            nodes: 54,
            links: 67,
            chapters: 282,
        });

        const summary = createLearningRepository(env.db).getGraphSummary();
        expect(summary.nodes).toHaveLength(54);
        expect(summary.links).toHaveLength(67);
        expect(
            summary.nodes.reduce((sum: number, node: any) => sum + Number(node.chapterCount || 0), 0)
        ).toBe(282);
        expect(fs.readFileSync(seedJsonPath).equals(seedBefore)).toBe(true);
    });
});
