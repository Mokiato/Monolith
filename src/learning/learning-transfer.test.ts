// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
    restoreSeedSet,
} from './learning-transfer';

const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nH0AAAAASUVORK5CYII=',
    'base64'
);
const PNG_URI = `data:image/png;base64,${PNG.toString('base64')}`;
const FIXED_NOW = '2026-12-21T09:15:00.000Z';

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

type TestDb = ReturnType<typeof createTestDb>;

function sampleDocument() {
    return {
        version: 1,
        updatedAt: '2026-01-02T03:04:05.000Z',
        theme: 'dark',
        nodes: [
            {
                id: 'n1',
                title: 'Сети',
                subtitle: 'Основы',
                icon: 'globe',
                iconColor: 'security',
                x: 120,
                y: -40,
                chapters: [
                    {
                        id: 'c1',
                        title: 'С картинкой',
                        done: true,
                        content: `# Заголовок\n\n![схема](${PNG_URI})\n\n![внешняя](https://example.com/ext.png)`,
                    },
                    {
                        id: 'c2',
                        title: 'Без картинки',
                        done: false,
                        content: 'Просто текст',
                    },
                ],
            },
            {
                id: 'n2',
                title: 'Криптография',
                subtitle: '',
                icon: 'lock',
                x: 420,
                y: 80,
                chapters: [],
            },
        ],
        links: [{ id: 'l1', from: 'n1', to: 'n2' }],
    };
}

function writeJsonFile(filePath: string, data: unknown) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function makeEnv() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-transfer-test-'));
    const uploads = path.join(tmp, 'uploads');
    const db = createTestDb();
    ensureLearningSchema(db);
    ensureAttachmentSchema(db);
    const store = createAttachmentStore({ db, uploadsDir: uploads, maxImageBytes: 1024 * 1024 });
    return { tmp, uploads, db, store };
}

function count(db: TestDb, table: string): number {
    return Number((db.get(`SELECT COUNT(*) AS count FROM ${table}`) as any).count);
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

let tmp: string;
let db: TestDb;
let store: ReturnType<typeof createAttachmentStore>;

beforeEach(() => {
    const env = makeEnv();
    tmp = env.tmp;
    db = env.db;
    store = env.store;
});

afterEach(() => {
    try {
        db.raw.close();
    } catch (_) {}
    fs.rmSync(tmp, { recursive: true, force: true });
});

describe('LearnNow JSON: экспорт/импорт round-trip', () => {
    it('импортирует data:image во вложения, экспортирует обратно data:image и не трогает внешние URL', async () => {
        const sourceFile = path.join(tmp, 'incoming.json');
        writeJsonFile(sourceFile, sampleDocument());
        const recoveryCalls: string[] = [];

        const imported: any = await importLearnNowJsonFile({
            db,
            attachmentStore: store,
            filePath: sourceFile,
            createRecoveryPoint: async (info: any) => {
                recoveryCalls.push(info.reason);
                return { ok: true, name: 'backup-test' };
            },
            now: FIXED_NOW,
        });
        expect(imported.ok).toBe(true);
        expect(imported.canceled).toBe(false);
        // На пустом графе подтверждение и точка восстановления не нужны.
        expect(recoveryCalls).toEqual([]);
        expect(imported.counts).toMatchObject({ nodes: 2, chapters: 2, links: 1 });

        const repo = createLearningRepository(db);
        const topic = repo.getTopic('n1')!;
        expect(topic.chapters).toHaveLength(2);
        const assetUrl = /monolith-asset:\/\/(att-[a-f0-9]{32})/.exec(topic.chapters[0].content)?.[0] || '';
        expect(assetUrl).toMatch(/^monolith-asset:\/\/att-[a-f0-9]{32}$/);
        expect(topic.chapters[0].content).toContain('https://example.com/ext.png');
        const stored = store.readAsDataUrl(assetUrl);
        expect(stored && stored.mime).toBe('image/png');
        expect(stored && stored.dataUrl).toBe(PNG_URI);
        expect(count(db, 'attachments')).toBe(1);

        // Повторный экспорт в LearnNow JSON v1: внутренние URL снова становятся data:image.
        const exportedFile = path.join(tmp, 'exported.json');
        const exported: any = await exportLearnNowJsonFile({
            db,
            attachmentStore: store,
            filePath: exportedFile,
            now: FIXED_NOW,
        });
        expect(exported.ok).toBe(true);
        const exportedDoc = JSON.parse(fs.readFileSync(exportedFile, 'utf8'));
        expect(exportedDoc.version).toBe(1);
        expect(exportedDoc.nodes).toHaveLength(2);
        expect(exportedDoc.links).toHaveLength(1);
        expect(JSON.stringify(exportedDoc)).not.toContain('monolith-asset://');
        expect(exportedDoc.nodes[0].chapters[0].content).toContain(PNG_URI);
        expect(exportedDoc.nodes[0].chapters[0].content).toContain('https://example.com/ext.png');

        // Импорт экспортированного JSON в чистую БД/хранилище даёт эквивалентный граф.
        const env2 = makeEnv();
        try {
            const again: any = await importLearnNowJsonFile({
                db: env2.db,
                attachmentStore: env2.store,
                filePath: exportedFile,
                now: FIXED_NOW,
            });
            expect(again.ok).toBe(true);
            const repo2 = createLearningRepository(env2.db);
            const topic2 = repo2.getTopic('n1')!;
            expect(topic2.node.title).toBe('Сети');
            expect(topic2.chapters[0].title).toBe('С картинкой');
            const url2 = /monolith-asset:\/\/(att-[a-f0-9]{32})/.exec(topic2.chapters[0].content)?.[0] || '';
            expect(url2).toBeTruthy();
            expect(env2.store.readAsDataUrl(url2)?.dataUrl).toBe(PNG_URI);
            expect(repo2.getGraphSummary().links).toHaveLength(1);
        } finally {
            env2.db.raw.close();
            fs.rmSync(env2.tmp, { recursive: true, force: true });
        }
    });

    it('не поддерживает monolith-asset:// в LearnNow JSON и отклоняет неверную версию', async () => {
        const badFile = path.join(tmp, 'bad.json');
        writeJsonFile(badFile, {
            ...sampleDocument(),
            nodes: [
                {
                    id: 'n1',
                    title: 'T',
                    chapters: [
                        { id: 'c1', title: 'C', content: '![x](monolith-asset://att-0123456789abcdef0123456789abcdef)' },
                    ],
                },
            ],
            links: [],
        });
        await expect(
            importLearnNowJsonFile({ db, attachmentStore: store, filePath: badFile })
        ).rejects.toMatchObject({ name: 'TransferError', code: 'source_invalid' });

        const versionFile = path.join(tmp, 'version.json');
        writeJsonFile(versionFile, { ...sampleDocument(), version: 2 });
        await expect(
            importLearnNowJsonFile({ db, attachmentStore: store, filePath: versionFile })
        ).rejects.toMatchObject({ name: 'TransferError', code: 'unsupported_version' });
        expect(count(db, 'learning_nodes')).toBe(0);
    });
});

describe('portable bundle Monolith', () => {
    it('round-trip: manifest + roadmap.json + бинарные вложения с проверкой содержимого', async () => {
        const sourceFile = path.join(tmp, 'incoming.json');
        writeJsonFile(sourceFile, sampleDocument());
        await importLearnNowJsonFile({ db, attachmentStore: store, filePath: sourceFile, now: FIXED_NOW });

        const bundlePath = path.join(tmp, 'out.monolith.zip');
        const exported: any = await exportPortableBundleFile({
            db,
            attachmentStore: store,
            filePath: bundlePath,
            now: FIXED_NOW,
        });
        expect(exported.ok).toBe(true);
        expect(exported.counts.attachments).toBe(1);

        const entries = await readZipEntries(bundlePath);
        expect(Array.from(entries.keys()).sort()).toEqual(
            [
                MANIFEST_NAME,
                BUNDLE_ROADMAP_NAME,
                `attachments/${crypto.createHash('sha256').update(PNG).digest('hex').slice(0, 2)}/${crypto
                    .createHash('sha256')
                    .update(PNG)
                    .digest('hex')}.png`,
            ].sort()
        );
        const manifest = JSON.parse(entries.get(MANIFEST_NAME)!.toString('utf8'));
        expect(manifest.format).toBe(BUNDLE_FORMAT);
        expect(manifest.version).toBe(BUNDLE_VERSION);
        expect(manifest.roadmap).toBe(BUNDLE_ROADMAP_NAME);
        expect(manifest.attachments).toHaveLength(1);
        const att = manifest.attachments[0];
        expect(att.url).toBe(`monolith-asset://${att.id}`);
        expect(att.mime).toBe('image/png');
        expect(att.size).toBe(PNG.length);
        expect(att.sha256).toBe(crypto.createHash('sha256').update(PNG).digest('hex'));
        expect(entries.get(att.path)!.equals(PNG)).toBe(true);
        const roadmap = JSON.parse(entries.get(BUNDLE_ROADMAP_NAME)!.toString('utf8'));
        expect(roadmap.nodes[0].chapters[0].content).toContain(att.url);
        expect(JSON.stringify(roadmap)).not.toContain('data:image');

        // Импорт в чистую среду: вложения извлекаются из архива, файлы появляются в uploads.
        const env2 = makeEnv();
        try {
            const imported: any = await importPortableBundleFile({
                db: env2.db,
                attachmentStore: env2.store,
                filePath: bundlePath,
                now: FIXED_NOW,
            });
            expect(imported.ok).toBe(true);
            expect(imported.canceled).toBe(false);
            expect(imported.counts).toMatchObject({ nodes: 2, chapters: 2, links: 1 });
            const repo2 = createLearningRepository(env2.db);
            const topic2 = repo2.getTopic('n1')!;
            // ID вложения при импорте выдаётся заново, но ссылка и файл корректны.
            const importedUrl = /monolith-asset:\/\/att-[a-f0-9]{32}/.exec(topic2.chapters[0].content)?.[0];
            expect(importedUrl).toBeTruthy();
            expect(topic2.chapters[0].content).toBe(
                `# Заголовок\n\n![схема](${importedUrl})\n\n![внешняя](https://example.com/ext.png)`
            );
            const resolved = env2.store.resolveProtocolUrl(importedUrl!);
            expect(resolved).not.toBeNull();
            expect(fs.readFileSync(resolved!.filePath).equals(PNG)).toBe(true);
            expect(count(env2.db, 'attachment_refs')).toBe(1);
            expect(importedUrl).not.toBe(att.url);
        } finally {
            env2.db.raw.close();
            fs.rmSync(env2.tmp, { recursive: true, force: true });
        }
    });

    it('экспорт без вложений создаёт валидный архив только с manifest и roadmap', async () => {
        const simpleFile = path.join(tmp, 'simple.json');
        writeJsonFile(simpleFile, {
            version: 1,
            nodes: [{ id: 'n1', title: 'Тема', chapters: [] }],
            links: [],
        });
        await importLearnNowJsonFile({ db, attachmentStore: store, filePath: simpleFile, now: FIXED_NOW });
        const bundlePath = path.join(tmp, 'simple.zip');
        await exportPortableBundleFile({ db, attachmentStore: store, filePath: bundlePath, now: FIXED_NOW });
        const entries = await readZipEntries(bundlePath);
        expect(Array.from(entries.keys()).sort()).toEqual([MANIFEST_NAME, BUNDLE_ROADMAP_NAME].sort());

        const env2 = makeEnv();
        try {
            const res: any = await importPortableBundleFile({
                db: env2.db,
                attachmentStore: env2.store,
                filePath: bundlePath,
            });
            expect(res.ok).toBe(true);
            expect(res.counts).toMatchObject({ nodes: 1, chapters: 0, links: 0 });
        } finally {
            env2.db.raw.close();
            fs.rmSync(env2.tmp, { recursive: true, force: true });
        }
    });

    it('отклоняет path traversal в имени записи и не создаёт файл вне каталога импорта', async () => {
        const base = await buildZipBuffer([
            { name: MANIFEST_NAME, data: Buffer.from('{"format":"monolith-learning-bundle","version":1}') },
            { name: 'xx/evil.txt', data: Buffer.from('evil') },
        ]);
        const evilZip = patchZipEntryName(base, 'xx/evil.txt', '../evil.txt');
        const zipPath = path.join(tmp, 'evil.zip');
        fs.writeFileSync(zipPath, evilZip);

        await expect(
            importPortableBundleFile({ db, attachmentStore: store, filePath: zipPath })
        ).rejects.toMatchObject({ name: 'TransferError', code: 'unsafe_path' });
        expect(count(db, 'learning_nodes')).toBe(0);

        // Абсолютный путь и обратный слэш тоже недопустимы.
        for (const badName of ['/etc/evil.txt', 'dir\\evil.txt', 'a/./b.txt']) {
            const name = badName.padEnd('xx/evil.txt'.length, 'x').slice(0, 'xx/evil.txt'.length);
            if (name.length !== 'xx/evil.txt'.length) continue;
            const candidate = patchZipEntryName(base, 'xx/evil.txt', name);
            const candidatePath = path.join(tmp, `bad-${crypto.randomBytes(4).toString('hex')}.zip`);
            fs.writeFileSync(candidatePath, candidate);
            await expect(
                importPortableBundleFile({ db, attachmentStore: store, filePath: candidatePath })
            ).rejects.toMatchObject({ code: expect.stringMatching(/unsafe_path|archive_invalid|bundle_invalid/) });
        }
    });

    it('отклоняет лишние файлы, повреждённый manifest, несовпадение sha256 и превышение лимитов', async () => {
        const manifest = {
            format: BUNDLE_FORMAT,
            version: BUNDLE_VERSION,
            createdAt: FIXED_NOW,
            roadmap: BUNDLE_ROADMAP_NAME,
            attachments: [],
        };
        const roadmap = { version: 1, nodes: [], links: [] };

        const extraZip = path.join(tmp, 'extra.zip');
        fs.writeFileSync(
            extraZip,
            await buildZipBuffer([
                { name: MANIFEST_NAME, data: Buffer.from(JSON.stringify(manifest)) },
                { name: BUNDLE_ROADMAP_NAME, data: Buffer.from(JSON.stringify(roadmap)) },
                { name: 'extra.txt', data: Buffer.from('extra') },
            ])
        );
        await expect(
            importPortableBundleFile({ db, attachmentStore: store, filePath: extraZip })
        ).rejects.toMatchObject({ code: 'bundle_invalid' });

        const badManifestZip = path.join(tmp, 'bad-manifest.zip');
        fs.writeFileSync(
            badManifestZip,
            await buildZipBuffer([
                { name: MANIFEST_NAME, data: Buffer.from('{not json') },
                { name: BUNDLE_ROADMAP_NAME, data: Buffer.from(JSON.stringify(roadmap)) },
            ])
        );
        await expect(
            importPortableBundleFile({ db, attachmentStore: store, filePath: badManifestZip })
        ).rejects.toMatchObject({ code: 'bundle_invalid' });

        const versionZip = path.join(tmp, 'version.zip');
        fs.writeFileSync(
            versionZip,
            await buildZipBuffer([
                { name: MANIFEST_NAME, data: Buffer.from(JSON.stringify({ ...manifest, version: 99 })) },
                { name: BUNDLE_ROADMAP_NAME, data: Buffer.from(JSON.stringify(roadmap)) },
            ])
        );
        await expect(
            importPortableBundleFile({ db, attachmentStore: store, filePath: versionZip })
        ).rejects.toMatchObject({ code: 'unsupported_version' });

        // Вложение, sha256 которого не совпадает с manifest.
        const sha = crypto.createHash('sha256').update(PNG).digest('hex');
        const attPath = `attachments/${sha.slice(0, 2)}/${sha}.png`;
        const corruptZip = path.join(tmp, 'corrupt.zip');
        fs.writeFileSync(
            corruptZip,
            await buildZipBuffer([
                {
                    name: MANIFEST_NAME,
                    data: Buffer.from(
                        JSON.stringify({
                            ...manifest,
                            attachments: [
                                {
                                    id: 'att-0123456789abcdef0123456789abcdef',
                                    url: 'monolith-asset://att-0123456789abcdef0123456789abcdef',
                                    sha256: sha,
                                    mime: 'image/png',
                                    size: PNG.length,
                                    path: attPath,
                                },
                            ],
                        })
                    ),
                },
                {
                    name: BUNDLE_ROADMAP_NAME,
                    data: Buffer.from(
                        JSON.stringify({
                            ...roadmap,
                            nodes: [
                                {
                                    id: 'n1',
                                    title: 'T',
                                    chapters: [
                                        {
                                            id: 'c1',
                                            title: 'C',
                                            content: '![x](monolith-asset://att-0123456789abcdef0123456789abcdef)',
                                        },
                                    ],
                                },
                            ],
                        })
                    ),
                },
                // Другой корректный PNG-подобный файл с тем же размером, но иным содержимым.
                { name: attPath, data: Buffer.concat([PNG.subarray(0, -1), Buffer.from([0x00])]) },
            ])
        );
        await expect(
            importPortableBundleFile({ db, attachmentStore: store, filePath: corruptZip })
        ).rejects.toMatchObject({ code: 'bundle_invalid' });

        // Лимит размера архива.
        const validZip = path.join(tmp, 'valid.zip');
        fs.writeFileSync(
            validZip,
            await buildZipBuffer([
                { name: MANIFEST_NAME, data: Buffer.from(JSON.stringify(manifest)) },
                { name: BUNDLE_ROADMAP_NAME, data: Buffer.from(JSON.stringify(roadmap)) },
            ])
        );
        await expect(
            importPortableBundleFile({
                db,
                attachmentStore: store,
                filePath: validZip,
                limits: { archiveBytes: 10 },
            })
        ).rejects.toMatchObject({ code: 'archive_too_large' });

        // Лимит количества записей.
        await expect(
            importPortableBundleFile({
                db,
                attachmentStore: store,
                filePath: validZip,
                limits: { entries: 1 },
            })
        ).rejects.toMatchObject({ code: 'archive_too_large' });
        expect(BUNDLE_LIMITS.attachmentBytes).toBeGreaterThan(0);
    });
});

describe('подтверждение замены и точка восстановления', () => {
    it('отмена замены оставляет текущий граф и не создаёт точку восстановления', async () => {
        const firstFile = path.join(tmp, 'first.json');
        writeJsonFile(firstFile, sampleDocument());
        await importLearnNowJsonFile({ db, attachmentStore: store, filePath: firstFile, now: FIXED_NOW });
        expect(count(db, 'learning_nodes')).toBe(2);

        const secondFile = path.join(tmp, 'second.json');
        writeJsonFile(secondFile, {
            version: 1,
            nodes: [{ id: 'other', title: 'Другой', chapters: [] }],
            links: [],
        });
        let confirmations = 0;
        let recovery = 0;
        const result: any = await importLearnNowJsonFile({
            db,
            attachmentStore: store,
            filePath: secondFile,
            confirmReplace: async (info: any) => {
                confirmations += 1;
                expect(info.existing).toMatchObject({ nodes: 2, chapters: 2, links: 1 });
                expect(info.incoming).toMatchObject({ nodes: 1, chapters: 0, links: 0 });
                expect(info.hasExisting).toBe(true);
                return false;
            },
            createRecoveryPoint: async () => {
                recovery += 1;
                return { ok: true, name: 'backup-cancel' };
            },
            now: FIXED_NOW,
        });
        expect(result).toMatchObject({ ok: true, canceled: true });
        expect(confirmations).toBe(1);
        expect(recovery).toBe(0);
        const repo = createLearningRepository(db);
        expect(repo.getTopic('n1')?.node.title).toBe('Сети');
        expect(repo.getNode('other')).toBeNull();

        // Подтверждённая замена: сначала точка восстановления, потом замена; старые ссылки на вложения очищаются.
        const replaced: any = await importLearnNowJsonFile({
            db,
            attachmentStore: store,
            filePath: secondFile,
            confirmReplace: async () => true,
            createRecoveryPoint: async (info: any) => {
                recovery += 1;
                expect(info.reason).toBe('import_json');
                // На момент создания точки восстановления граф ещё старый.
                expect(createLearningRepository(db).getNode('n1')).not.toBeNull();
                return { ok: true, name: 'backup-before-import', createdAt: FIXED_NOW };
            },
            now: FIXED_NOW,
        });
        expect(replaced.ok).toBe(true);
        expect(replaced.canceled).toBe(false);
        expect(replaced.backup).toEqual({ name: 'backup-before-import', createdAt: FIXED_NOW });
        expect(recovery).toBe(1);
        expect(createLearningRepository(db).getNode('n1')).toBeNull();
        expect(createLearningRepository(db).getNode('other')?.title).toBe('Другой');
        expect(count(db, 'attachment_refs')).toBe(0);
    });

    it('ошибка создания точки восстановления прерывает импорт до изменения графа', async () => {
        const firstFile = path.join(tmp, 'first.json');
        writeJsonFile(firstFile, sampleDocument());
        await importLearnNowJsonFile({ db, attachmentStore: store, filePath: firstFile, now: FIXED_NOW });

        const secondFile = path.join(tmp, 'second.json');
        writeJsonFile(secondFile, {
            version: 1,
            nodes: [{ id: 'other', title: 'Другой', chapters: [] }],
            links: [],
        });
        await expect(
            importLearnNowJsonFile({
                db,
                attachmentStore: store,
                filePath: secondFile,
                confirmReplace: async () => true,
                createRecoveryPoint: async () => {
                    throw new Error('disk full');
                },
            })
        ).rejects.toMatchObject({ name: 'TransferError', code: 'backup_failed' });
        expect(createLearningRepository(db).getTopic('n1')?.node.title).toBe('Сети');
        expect(createLearningRepository(db).getNode('other')).toBeNull();
    });

    it('возврат стартового набора всегда спрашивает подтверждение и создаёт точку восстановления', async () => {
        const seedFile = path.join(tmp, 'seed-js', 'roadmap.js');
        const seedDoc = {
            version: 1,
            nodes: [
                {
                    id: 'seed1',
                    title: 'Стартовая тема',
                    chapters: [{ id: 'sc1', title: 'Глава', content: `![x](${PNG_URI})` }],
                },
            ],
            links: [],
        };
        fs.mkdirSync(path.dirname(seedFile), { recursive: true });
        fs.writeFileSync(seedFile, `window.__ROADMAP_SEED__ = ${JSON.stringify(seedDoc, null, 2)};\n`, 'utf8');

        // Пустой граф: подтверждение всё равно требуется.
        const cancelled: any = await restoreSeedSet({
            db,
            attachmentStore: store,
            seedFiles: [seedFile],
            confirmRestore: async (info: any) => {
                expect(info.action).toBe('restore_seed');
                expect(info.hasExisting).toBe(false);
                return false;
            },
            createRecoveryPoint: async () => {
                throw new Error('must not be called');
            },
        });
        expect(cancelled).toMatchObject({ ok: true, canceled: true });
        expect(count(db, 'learning_nodes')).toBe(0);

        let recoveryReason = '';
        const restored: any = await restoreSeedSet({
            db,
            attachmentStore: store,
            seedFiles: [seedFile],
            confirmRestore: async (info: any) => {
                expect(info.incoming).toMatchObject({ nodes: 1, chapters: 1, attachments: 1 });
                return true;
            },
            createRecoveryPoint: async (info: any) => {
                recoveryReason = info.reason;
                return { ok: true, name: 'seed-backup', createdAt: FIXED_NOW };
            },
            now: FIXED_NOW,
        });
        expect(restored.ok).toBe(true);
        expect(restored.backup.name).toBe('seed-backup');
        expect(recoveryReason).toBe('restore_seed');
        const repo = createLearningRepository(db);
        const topic = repo.getTopic('seed1')!;
        expect(topic.node.title).toBe('Стартовая тема');
        const url = /monolith-asset:\/\/(att-[a-f0-9]{32})/.exec(topic.chapters[0].content)?.[0] || '';
        expect(store.readAsDataUrl(url)?.dataUrl).toBe(PNG_URI);

        // Отсутствующий стартовый набор — понятная ошибка no_seed.
        const missingEnv = makeEnv();
        try {
            await expect(
                restoreSeedSet({
                    db: missingEnv.db,
                    attachmentStore: missingEnv.store,
                    seedFiles: [path.join(missingEnv.tmp, 'missing.js')],
                    confirmRestore: async () => true,
                    createRecoveryPoint: async () => ({ ok: true, name: 'x' }),
                })
            ).rejects.toMatchObject({ code: 'no_seed' });
        } finally {
            missingEnv.db.raw.close();
            fs.rmSync(missingEnv.tmp, { recursive: true, force: true });
        }
    });
});

describe('TransferError', () => {
    it('имеет имя и код', () => {
        const err = new TransferError('x_code', 'message');
        expect(err).toBeInstanceOf(Error);
        expect(err.name).toBe('TransferError');
        expect(err.code).toBe('x_code');
    });
});
