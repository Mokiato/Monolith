// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createAttachmentStore, ensureAttachmentSchema } from '../attachments/attachment-store';
import { createLearningRepository, ensureLearningSchema } from '../db/learning-repository';
import {
    runLearnNowMigration,
    ensureMigrationSchema,
    clearLearningGraph,
    getMigrationMarker,
} from './learnnow-migration';

// Валидный PNG 1x1 (68 байт).
const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nH0AAAAASUVORK5CYII=',
    'base64'
);
const PNG_URI = `data:image/png;base64,${PNG.toString('base64')}`;
const FIXED_NOW = '2026-12-20T10:00:00.000Z';

function createTestDb() {
    const raw = new DatabaseSync(':memory:');
    raw.exec('PRAGMA foreign_keys = ON');
    let depth = 0;

    return {
        raw,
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
    };
}

function sha256File(filePath: string): string {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function writeFile(filePath: string, data: string | Buffer) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, data);
}

function writeJson(filePath: string, data: unknown) {
    writeFile(filePath, JSON.stringify(data, null, 2));
}

function listFiles(root: string, current = root): string[] {
    if (!fs.existsSync(current)) return [];
    const out: string[] = [];
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) out.push(...listFiles(root, full));
        else out.push(path.relative(root, full).split(path.sep).join('/'));
    }
    return out;
}

function count(db: ReturnType<typeof createTestDb>, table: string): number {
    return Number((db.get(`SELECT COUNT(*) AS count FROM ${table}`) as any).count);
}

function fullRoadmap() {
    return {
        version: 1,
        updatedAt: '2026-01-02T03:04:05.000Z',
        theme: 'dark',
        customRoot: { nested: ['x', 2] },
        nodes: [
            {
                id: 'L0',
                title: 'Старт',
                subtitle: 'Начало',
                icon: 'home',
                iconColor: 'basics',
                x: 12.5,
                y: -7.25,
                customNodeField: { keep: true },
                chapters: [
                    {
                        id: 'c_1',
                        title: 'Глава с картинкой',
                        done: true,
                        content:
                            `# Заголовок\n\n![первая](${PNG_URI})\n\n` +
                            `![внешняя](https://example.com/ext.png)\n\n![ещё](${PNG_URI})`,
                        customChapterField: 'keep-me',
                    },
                    {
                        id: 'c_2',
                        title: 'Вторая глава',
                        done: false,
                        content: 'Просто текст ![внешняя](https://example.com/x.png)',
                    },
                ],
            },
            {
                id: 'n_user_created',
                title: 'Своя тема',
                subtitle: '',
                icon: 'star',
                x: 300,
                y: 400,
                chapters: [
                    {
                        id: 'c_user',
                        title: 'HTML-картинка',
                        done: false,
                        content: `<p>Текст</p><img src="${PNG_URI}" alt="html">`,
                    },
                ],
            },
        ],
        links: [
            { id: 'e_1', from: 'L0', to: 'n_user_created', customLinkField: 'link-extra' },
            { id: 'e_2', from: 'n_user_created', to: 'L0' },
        ],
    };
}

let tmp: string;
let userDir: string;
let seedDir: string;
let seedJsonPath: string;
let uploads: string;
let db: ReturnType<typeof createTestDb>;
let store: ReturnType<typeof createAttachmentStore>;

beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-learnnow-'));
    userDir = path.join(tmp, 'userData', 'Roadmap');
    seedDir = path.join(tmp, 'seed');
    seedJsonPath = path.join(seedDir, 'roadmap.json');
    uploads = path.join(tmp, 'uploads');
    fs.mkdirSync(userDir, { recursive: true });
    fs.mkdirSync(seedDir, { recursive: true });
    db = createTestDb();
    store = createAttachmentStore({ db, uploadsDir: uploads });
});

afterEach(() => {
    db.raw.close();
    fs.rmSync(tmp, { recursive: true, force: true });
});

async function run(overrides: Record<string, unknown> = {}) {
    return runLearnNowMigration({
        db,
        attachmentStore: store,
        userDataDirs: [userDir],
        seedFiles: [seedJsonPath],
        now: () => FIXED_NOW,
        ...overrides,
    });
}

describe('миграция LearnNow', () => {
    it('переносит полный граф, сохраняет ID/порядок/доп. поля и превращает data URI в вложения', async () => {
        const sourcePath = path.join(userDir, 'roadmap.json');
        writeJson(sourcePath, fullRoadmap());
        const sourceBefore = fs.readFileSync(sourcePath);
        const sourceHash = sha256File(sourcePath);

        const result = await run();
        expect(result.status).toBe('migrated');
        expect(result.sourceKind).toBe('user_main');
        expect(result.sourceFile).toBe('roadmap.json');
        expect(result.sourceHash).toBe(sourceHash);
        expect(result.counts).toEqual({ nodes: 2, links: 2, chapters: 3, attachments: 1 });

        // Исходный файл не изменён.
        expect(fs.readFileSync(sourcePath).equals(sourceBefore)).toBe(true);

        // Метаданные и неизвестные поля сохранены.
        const repo = createLearningRepository(db);
        const meta = repo.getMeta();
        expect(meta).toMatchObject({
            version: 1,
            updatedAt: '2026-01-02T03:04:05.000Z',
            theme: 'dark',
            sourceFormat: 'learnnow-json',
            importedAt: FIXED_NOW,
        });
        expect(meta.extra).toEqual({ customRoot: { nested: ['x', 2] } });

        const summary = repo.getGraphSummary();
        expect(summary.nodes.map((node: any) => node.id)).toEqual(['L0', 'n_user_created']);
        expect(summary.links.map((link: any) => [link.id, link.from, link.to])).toEqual([
            ['e_1', 'L0', 'n_user_created'],
            ['e_2', 'n_user_created', 'L0'],
        ]);
        expect(summary.links[0].extra).toEqual({ customLinkField: 'link-extra' });

        const l0 = repo.getNode('L0') as any;
        expect(l0).toMatchObject({
            title: 'Старт',
            subtitle: 'Начало',
            icon: 'home',
            iconColor: 'basics',
            x: 12.5,
            y: -7.25,
            order: 0,
        });
        expect(l0.extra).toEqual({ customNodeField: { keep: true } });

        const customNode = repo.getNode('n_user_created') as any;
        expect(customNode).toMatchObject({ title: 'Своя тема', icon: 'star', x: 300, y: 400, order: 1 });

        const topic = repo.getTopic('L0') as any;
        expect(topic.chapters.map((chapter: any) => chapter.id)).toEqual(['c_1', 'c_2']);
        const c1 = topic.chapters[0];
        expect(c1.title).toBe('Глава с картинкой');
        expect(c1.done).toBe(true);
        expect(c1.order).toBe(0);
        expect(c1.extra).toEqual({ customChapterField: 'keep-me' });
        expect(c1.content).not.toContain('data:image/');
        expect(c1.content).toContain('![внешняя](https://example.com/ext.png)');
        const assetMatches = c1.content.match(/monolith-asset:\/\/att-[a-f0-9]{32}/g) || [];
        expect(assetMatches).toHaveLength(2);
        expect(assetMatches[0]).toBe(assetMatches[1]);

        const assetUrl = assetMatches[0];
        const attachment = store.getAttachment(store.parseAssetUrl(assetUrl)) as any;
        expect(attachment).toMatchObject({ mime: 'image/png', size: PNG.length, refCount: 2 });
        expect(attachment.url).toBe(assetUrl);
        expect(fs.readFileSync(path.join(uploads, ...attachment.storageKey.split('/'))).equals(PNG)).toBe(true);
        expect(store.readAsDataUrl(assetUrl)).toEqual({
            mime: 'image/png',
            dataUrl: PNG_URI,
        });
        expect(listFiles(uploads)).toEqual([attachment.storageKey]);

        const customTopic = repo.getTopic('n_user_created') as any;
        expect(customTopic.chapters[0].content).toContain(`src="${assetUrl}"`);
        expect(customTopic.chapters[0].content).not.toContain('data:image/');

        const refs = db.all('SELECT * FROM attachment_refs ORDER BY owner_id') as any[];
        expect(refs).toHaveLength(2);
        expect(refs.map((r) => [r.attachment_id, r.owner_type, r.owner_id, r.field])).toEqual([
            [attachment.id, 'learning_chapter', 'L0:c_1', 'content'],
            [attachment.id, 'learning_chapter', 'n_user_created:c_user', 'content'],
        ]);

        // Маркер успешной миграции с hash и итоговыми количествами.
        const marker = db.get("SELECT * FROM learning_migrations WHERE name = 'learnnow'") as any;
        expect(marker).toMatchObject({
            status: 'completed',
            source_kind: 'user_main',
            source_file: 'roadmap.json',
            source_sha256: sourceHash,
            source_size: sourceBefore.length,
            node_count: 2,
            link_count: 2,
            chapter_count: 3,
            attachment_count: 1,
            completed_at: FIXED_NOW,
        });
        expect(marker.details_json).not.toContain(PNG.toString('base64'));
    });

    it('повторный запуск не дублирует данные и не читает источник заново', async () => {
        const sourcePath = path.join(userDir, 'roadmap.json');
        writeJson(sourcePath, fullRoadmap());
        const first = await run();
        expect(first.status).toBe('migrated');

        const before = {
            nodes: count(db, 'learning_nodes'),
            links: count(db, 'learning_links'),
            chapters: count(db, 'learning_chapters'),
            attachments: count(db, 'attachments'),
            refs: count(db, 'attachment_refs'),
            markers: count(db, 'learning_migrations'),
        };

        fs.rmSync(sourcePath);
        const second = await run();
        expect(second.status).toBe('already_migrated');
        expect(second.marker).toEqual(first.marker);
        expect(second.counts).toEqual(first.counts);

        expect({
            nodes: count(db, 'learning_nodes'),
            links: count(db, 'learning_links'),
            chapters: count(db, 'learning_chapters'),
            attachments: count(db, 'attachments'),
            refs: count(db, 'attachment_refs'),
            markers: count(db, 'learning_migrations'),
        }).toEqual(before);
        expect(listFiles(uploads)).toHaveLength(1);
    });

    it('восстанавливается из roadmap.backup.json при повреждённом основном файле', async () => {
        const mainPath = path.join(userDir, 'roadmap.json');
        const backupPath = path.join(userDir, 'roadmap.backup.json');
        writeFile(mainPath, '{"version":1,"nodes":[');
        writeJson(backupPath, {
            version: 1,
            updatedAt: '2025-12-01T00:00:00.000Z',
            nodes: [
                {
                    id: 'B1',
                    title: 'Из backup',
                    x: 1,
                    y: 2,
                    chapters: [{ id: 'bc1', title: 'Глава backup', done: true, content: `![ok](${PNG_URI})` }],
                },
            ],
            links: [],
        });
        writeJson(seedJsonPath, {
            version: 1,
            nodes: [{ id: 'SEED_ONLY', title: 'Сид', chapters: [] }],
            links: [],
        });

        const mainBefore = fs.readFileSync(mainPath);
        const backupBefore = fs.readFileSync(backupPath);
        const backupHash = sha256File(backupPath);

        const result = await run();
        expect(result.status).toBe('migrated');
        expect(result.sourceKind).toBe('user_backup');
        expect(result.sourceFile).toBe('roadmap.backup.json');
        expect(result.sourceHash).toBe(backupHash);
        expect(result.counts).toEqual({ nodes: 1, links: 0, chapters: 1, attachments: 1 });

        const repo = createLearningRepository(db);
        expect(repo.getGraphSummary().nodes.map((n: any) => n.id)).toEqual(['B1']);
        const marker = db.get('SELECT * FROM learning_migrations') as any;
        expect(marker.source_kind).toBe('user_backup');
        expect(marker.source_sha256).toBe(backupHash);
        expect(marker.status).toBe('completed');

        expect(fs.readFileSync(mainPath).equals(mainBefore)).toBe(true);
        expect(fs.readFileSync(backupPath).equals(backupBefore)).toBe(true);
        expect(JSON.parse(marker.details_json).fallbackFailures).toHaveLength(1);
        expect(JSON.parse(marker.details_json).fallbackFailures[0].source).toBe('roadmap.json');
    });

    it('не использует стартовый набор, если пользовательский файл есть, но не импортируется', async () => {
        const mainPath = path.join(userDir, 'roadmap.json');
        writeFile(mainPath, '{"version":1,"nodes":[');
        writeJson(seedJsonPath, {
            version: 1,
            nodes: [{ id: 'SEED_ONLY', title: 'Сид', chapters: [] }],
            links: [],
        });
        const mainBefore = fs.readFileSync(mainPath);

        const result = await run();
        expect(result.status).toBe('error');
        expect(result.code).toBe('source_invalid');
        expect(result.details.failures).toHaveLength(1);
        expect(result.details.failures[0]).toMatchObject({ source: 'roadmap.json', reason: 'invalid_json' });

        expect(count(db, 'learning_nodes')).toBe(0);
        expect(count(db, 'learning_links')).toBe(0);
        expect(count(db, 'learning_chapters')).toBe(0);
        expect(count(db, 'attachments')).toBe(0);
        expect(count(db, 'learning_migrations')).toBe(0);
        expect(listFiles(uploads)).toEqual([]);
        expect(fs.readFileSync(mainPath).equals(mainBefore)).toBe(true);
    });

    it('использует поставляемый roadmap.js только если пользовательских файлов действительно нет', async () => {
        const seedJsPath = path.join(seedDir, 'roadmap.js');
        const seedObj = {
            version: 1,
            nodes: [{ id: 'SEED1', title: 'Стартовая тема', chapters: [{ id: 'sc1', title: '', done: false, content: '' }] }],
            links: [],
        };
        const jsText = `window.__ROADMAP_SEED__ = ${JSON.stringify(seedObj)};\n`;
        writeFile(seedJsPath, jsText);

        const result = await run({ seedFiles: [seedJsonPath, seedJsPath] });
        expect(result.status).toBe('migrated');
        expect(result.sourceKind).toBe('bundled_seed');
        expect(result.sourceFile).toBe('roadmap.js');
        expect(result.sourceHash).toBe(crypto.createHash('sha256').update(jsText).digest('hex'));
        expect(result.counts).toEqual({ nodes: 1, links: 0, chapters: 1, attachments: 0 });

        const repo = createLearningRepository(db);
        expect(repo.getGraphSummary().nodes.map((n: any) => n.id)).toEqual(['SEED1']);
        expect(fs.readFileSync(seedJsPath, 'utf8')).toBe(jsText);
    });

    it('обрабатывает валидный пустой граф как успешную миграцию, не подменяя его сидом', async () => {
        writeJson(path.join(userDir, 'roadmap.json'), {
            version: 1,
            updatedAt: null,
            theme: null,
            nodes: [],
            links: [],
        });
        writeJson(seedJsonPath, {
            version: 1,
            nodes: [{ id: 'SEED_ONLY', title: 'Сид', chapters: [] }],
            links: [],
        });

        const result = await run();
        expect(result.status).toBe('migrated');
        expect(result.sourceKind).toBe('user_main');
        expect(result.counts).toEqual({ nodes: 0, links: 0, chapters: 0, attachments: 0 });

        const repo = createLearningRepository(db);
        expect(repo.getGraphSummary().nodes).toEqual([]);
        expect(repo.getGraphSummary().links).toEqual([]);
        const marker = db.get('SELECT * FROM learning_migrations') as any;
        expect(marker).toMatchObject({
            status: 'completed',
            source_kind: 'user_main',
            node_count: 0,
            link_count: 0,
            chapter_count: 0,
            attachment_count: 0,
        });
        expect(listFiles(uploads)).toEqual([]);
    });

    it('при сбое в середине импорта откатывает БД, удаляет файлы и позволяет повторить миграцию', async () => {
        const sourcePath = path.join(userDir, 'roadmap.json');
        writeJson(sourcePath, fullRoadmap());
        const sourceBefore = fs.readFileSync(sourcePath);

        ensureLearningSchema(db);
        ensureMigrationSchema(db);

        const originalRun = db.run;
        let failed = false;
        db.run = function (sql: string, params: unknown[] = []) {
            if (!failed && /INSERT INTO learning_links/.test(sql)) {
                failed = true;
                throw new Error('simulated failure');
            }
            return originalRun.call(db, sql, params);
        };

        let result: any;
        try {
            result = await run();
        } finally {
            db.run = originalRun;
        }

        expect(result.status).toBe('error');
        expect(result.code).toBe('import_failed');
        expect(count(db, 'learning_nodes')).toBe(0);
        expect(count(db, 'learning_links')).toBe(0);
        expect(count(db, 'learning_chapters')).toBe(0);
        expect(count(db, 'attachments')).toBe(0);
        expect(count(db, 'attachment_refs')).toBe(0);
        expect(count(db, 'learning_migrations')).toBe(0);
        expect(listFiles(uploads)).toEqual([]);
        expect(fs.readFileSync(sourcePath).equals(sourceBefore)).toBe(true);

        // Повторный запуск после устранения сбоя проходит штатно.
        const retried = await run();
        expect(retried.status).toBe('migrated');
        expect(retried.counts).toEqual({ nodes: 2, links: 2, chapters: 3, attachments: 1 });
        expect(count(db, 'learning_nodes')).toBe(2);
        expect(count(db, 'learning_migrations')).toBe(1);
        expect(listFiles(uploads)).toHaveLength(1);
    });

    it('останавливается с конфликтом, если в базе уже есть учебный граф', async () => {
        ensureLearningSchema(db);
        const repo = createLearningRepository(db);
        repo.createNode({ id: 'EXISTING', title: 'Уже есть' });

        const sourcePath = path.join(userDir, 'roadmap.json');
        writeJson(sourcePath, fullRoadmap());
        const sourceBefore = fs.readFileSync(sourcePath);

        const result = await run();
        expect(result.status).toBe('conflict');
        expect(result.counts).toEqual({ nodes: 1, links: 0, chapters: 0 });

        expect(repo.getGraphSummary().nodes.map((n: any) => n.id)).toEqual(['EXISTING']);
        expect(count(db, 'learning_links')).toBe(0);
        expect(count(db, 'learning_chapters')).toBe(0);
        expect(count(db, 'attachments')).toBe(0);
        expect(count(db, 'learning_migrations')).toBe(0);
        expect(listFiles(uploads)).toEqual([]);
        expect(fs.readFileSync(sourcePath).equals(sourceBefore)).toBe(true);
    });

    it('отклоняет повреждённое встроенное изображение без частичных данных и маркера', async () => {
        const brokenUri = `data:image/png;base64,${PNG.subarray(0, 30).toString('base64')}`;
        writeJson(path.join(userDir, 'roadmap.json'), {
            version: 1,
            nodes: [
                {
                    id: 'N1',
                    title: 'Тема',
                    chapters: [{ id: 'C1', title: 'Глава', done: false, content: `![bad](${brokenUri})` }],
                },
            ],
            links: [],
        });

        const result = await run();
        expect(result.status).toBe('error');
        expect(result.code).toBe('source_invalid');
        expect(result.details.failures[0].reason).toBe('embedded_image_corrupted');
        expect(count(db, 'learning_nodes')).toBe(0);
        expect(count(db, 'learning_chapters')).toBe(0);
        expect(count(db, 'attachments')).toBe(0);
        expect(count(db, 'learning_migrations')).toBe(0);
        expect(listFiles(uploads)).toEqual([]);
    });

    it('отличает пустой details_json от повреждённого JSON в маркере миграции', () => {
        ensureMigrationSchema(db);
        db.run(
            `INSERT INTO learning_migrations
                (name, status, source_kind, source_file, source_sha256, source_size, completed_at, details_json)
             VALUES ('learnnow', 'completed', 'seed', 'roadmap.json', 'hash', 1, ?, ?)`,
            [FIXED_NOW, '']
        );

        const empty = getMigrationMarker(db) as any;
        expect(empty.details).toEqual({});
        expect('detailsCorrupted' in empty).toBe(false);

        db.run("UPDATE learning_migrations SET details_json = ? WHERE name = 'learnnow'", ['{"broken":']);
        const corrupted = getMigrationMarker(db) as any;
        expect(corrupted.details).toEqual({});
        expect(corrupted.detailsCorrupted).toBe(true);
    });

    it('возвращает no_source, если нет ни пользовательских данных, ни сида', async () => {
        const result = await run({ seedFiles: [] });
        expect(result.status).toBe('no_source');
        expect(count(db, 'learning_migrations')).toBe(0);
        expect(count(db, 'learning_nodes')).toBe(0);
    });

    it('очищает связи с сущностями Monolith при замене учебного графа, не трогая заметки', () => {
        ensureLearningSchema(db);
        ensureAttachmentSchema(db);
        db.run(
            'CREATE TABLE notes (id TEXT PRIMARY KEY, title TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0)'
        );
        db.run("INSERT INTO notes (id, title, deleted) VALUES ('1', 'Заметка', 0)");
        const repo = createLearningRepository(db);
        repo.createNode({ id: 'n1', title: 'Тема' });
        repo.createChapter('n1', { id: 'c1', title: 'Глава' });
        repo.createEntityLink({
            id: 'el1',
            nodeId: 'n1',
            targetType: 'note',
            targetId: '1',
            linkType: 'конспект',
        });

        clearLearningGraph(db);

        expect(count(db, 'learning_entity_links')).toBe(0);
        expect(count(db, 'learning_chapters')).toBe(0);
        expect(count(db, 'learning_nodes')).toBe(0);
        expect(db.get('SELECT title FROM notes WHERE id = ?', ['1'])).toEqual({ title: 'Заметка' });
    });
});
