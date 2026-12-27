// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createAttachmentStore, ensureAttachmentSchema } from '../attachments/attachment-store';
import { createLearningRepository, ensureLearningSchema } from '../db/learning-repository';
import {
    LEARNING_CHANNELS,
    LEARNING_IPC_LIMITS,
    registerLearningIpc,
} from './learning-ipc';

const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nH0AAAAASUVORK5CYII=',
    'base64'
);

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

function count(db: ReturnType<typeof createTestDb>, table: string): number {
    return Number((db.get(`SELECT COUNT(*) AS count FROM ${table}`) as any).count);
}

let tmp: string;
let uploads: string;
let db: ReturnType<typeof createTestDb>;
let store: ReturnType<typeof createAttachmentStore>;
let activeDb: ReturnType<typeof createTestDb> | null;
let activeStore: ReturnType<typeof createAttachmentStore> | null;
let ipc: ReturnType<typeof createFakeIpcMain>;
let dialogCalls: Array<{ win: unknown; options: any }>;
let dialogResult: { canceled: boolean; filePaths: string[] } | { canceled: boolean };
let saveDialogCalls: Array<{ win: unknown; options: any }>;
let saveDialogResult: { canceled: boolean; filePath?: string } | { canceled: boolean };
let messageBoxCalls: Array<{ win: unknown; options: any }>;
let messageBoxResponse: number;
let recoveryCalls: Array<{ action?: string; reason?: string }>;
let seedFiles: string[];
let openFolderCalls: number;
let migrationState: any;
let retryCount: number;
let loggedErrors: unknown[];
let fakeWindow: { id: number };
let activeFetch: ((url: string, init: any) => Promise<any>) | null;

const MAX_TEST_IMAGE_BYTES = 1024 * 1024;

function fakeFetchResponse(options: {
    status?: number;
    headers?: Record<string, string>;
    body?: Buffer | null;
} = {}) {
    const status = options.status === undefined ? 200 : options.status;
    const headers = new Map(
        Object.entries(options.headers || {}).map(([key, value]) => [key.toLowerCase(), String(value)])
    );
    const body = options.body === undefined ? null : options.body;
    return {
        status,
        headers: {
            get(name: string) {
                return headers.has(String(name).toLowerCase()) ? headers.get(String(name).toLowerCase())! : null;
            },
        },
        body: null,
        async arrayBuffer() {
            if (!body) return new ArrayBuffer(0);
            return body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
        },
    };
}

beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-learning-ipc-'));
    uploads = path.join(tmp, 'uploads');
    db = createTestDb();
    ensureLearningSchema(db);
    ensureAttachmentSchema(db);
    store = createAttachmentStore({ db, uploadsDir: uploads, maxImageBytes: MAX_TEST_IMAGE_BYTES });
    activeDb = db;
    activeStore = store;
    ipc = createFakeIpcMain();
    dialogCalls = [];
    dialogResult = { canceled: true };
    saveDialogCalls = [];
    saveDialogResult = { canceled: true };
    messageBoxCalls = [];
    messageBoxResponse = 0;
    recoveryCalls = [];
    seedFiles = [];
    openFolderCalls = 0;
    migrationState = { state: 'completed', result: { status: 'migrated' }, updatedAt: '2026-12-20T10:00:00.000Z' };
    retryCount = 0;
    loggedErrors = [];
    fakeWindow = { id: 1 };
    activeFetch = null;

    registerLearningIpc({
        ipcMain: ipc,
        getDb: () => activeDb,
        getAttachmentStore: () => activeStore,
        getMainWindow: () => fakeWindow,
        showOpenDialog: async (win: unknown, options: any) => {
            dialogCalls.push({ win, options });
            return dialogResult;
        },
        showSaveDialog: async (win: unknown, options: any) => {
            saveDialogCalls.push({ win, options });
            return saveDialogResult;
        },
        showMessageBox: async (win: unknown, options: any) => {
            messageBoxCalls.push({ win, options });
            return { response: messageBoxResponse };
        },
        createRecoveryPoint: async (info: any) => {
            recoveryCalls.push(info);
            return { ok: true, name: 'backup-ipc-test', createdAt: '2026-12-21T10:00:00.000Z' };
        },
        getSeedFiles: () => seedFiles,
        getDocumentsDir: () => path.join(tmp, 'docs'),
        openDataFolder: async () => {
            openFolderCalls += 1;
            return { ok: true };
        },
        fetchImpl: (url: string, init: any) => {
            if (!activeFetch) throw new Error(`unexpected fetch: ${url}`);
            return activeFetch(url, init);
        },
        maxExternalImageBytes: MAX_TEST_IMAGE_BYTES,
        externalImageTimeoutMs: 120,
        waitReady: async () => {},
        getMigrationStatus: () => migrationState,
        retryMigration: async () => {
            retryCount += 1;
            migrationState = {
                state: 'completed',
                result: { status: 'migrated' },
                updatedAt: '2026-12-20T10:05:00.000Z',
            };
        },
        logError: (err: unknown) => loggedErrors.push(err),
    });
});

afterEach(() => {
    db.raw.close();
    fs.rmSync(tmp, { recursive: true, force: true });
});

async function createTopic(overrides: Record<string, unknown> = {}) {
    const res: any = await ipc.invoke(LEARNING_CHANNELS.createTopic, {
        title: 'Тема',
        ...overrides,
    });
    expect(res.ok).toBe(true);
    return res.node;
}

async function createChapter(nodeId: string, overrides: Record<string, unknown> = {}) {
    const res: any = await ipc.invoke(LEARNING_CHANNELS.createChapter, {
        nodeId,
        chapter: { title: 'Глава', content: '', ...overrides },
    });
    expect(res.ok).toBe(true);
    return res.chapter;
}

function setupMonolithTargets() {
    db.run(
        `CREATE TABLE notes (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL DEFAULT '',
            deleted INTEGER NOT NULL DEFAULT 0
        )`
    );
    db.run(
        `CREATE TABLE tasks (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL DEFAULT '',
            date TEXT NOT NULL DEFAULT '',
            "start" TEXT NOT NULL DEFAULT '',
            done INTEGER NOT NULL DEFAULT 0
        )`
    );
    db.run("INSERT INTO notes (id, title, deleted) VALUES ('1', 'Конспект по сетям', 0)");
    db.run("INSERT INTO notes (id, title, deleted) VALUES ('2', 'Удалённая заметка', 1)");
    db.run(
        "INSERT INTO tasks (id, title, date, \"start\", done) VALUES ('1', 'Практика', '2026-12-24', '10:00', 0)"
    );
    db.run(
        "INSERT INTO tasks (id, title, date, \"start\", done) VALUES ('t2', 'Повторение', '2026-12-25', '09:00', 1)"
    );
}

async function expectInvalid(channel: string, payload: unknown, field?: string) {
    const res: any = await ipc.invoke(channel, payload);
    expect(res.ok).toBe(false);
    expect(res.error).toBe('invalid_arguments');
    expect(res.stack).toBeUndefined();
    if (field) expect(res.field).toBe(field);
    return res;
}

describe('IPC обучения: регистрация и миграция', () => {
    it('регистрирует каналы обучения и возвращает статус/повтор миграции', async () => {
        expect(Array.from(ipc.handlers.keys()).sort()).toEqual(
            Object.values(LEARNING_CHANNELS).sort()
        );

        const status: any = await ipc.invoke(LEARNING_CHANNELS.migrationStatus);
        expect(status).toEqual({ ok: true, ...migrationState });

        const retried: any = await ipc.invoke(LEARNING_CHANNELS.retryMigration);
        expect(retryCount).toBe(1);
        expect(retried).toEqual({ ok: true, ...migrationState });
        expect(retried.state).toBe('completed');
    });

    it('повторная регистрация не допускается ipcMain', () => {
        expect(() =>
            registerLearningIpc({
                ipcMain: ipc,
                getDb: () => db,
                getAttachmentStore: () => store,
            })
        ).toThrow(/duplicate handler/);
    });
});

describe('IPC обучения: темы, связи и главы', () => {
    it('возвращает краткий граф и выполняет точечный CRUD темы', async () => {
        const empty: any = await ipc.invoke(LEARNING_CHANNELS.graphSummary);
        expect(empty).toMatchObject({ ok: true, summary: { nodes: [], links: [] } });

        const first = await createTopic({
            title: '  Python  ',
            subtitle: 'Основы',
            icon: 'code',
            iconColor: 'basics',
            x: 10,
            y: 20,
            order: 0,
        });
        expect(first.id).toMatch(/^n_[a-f0-9]{32}$/);
        expect(first).toMatchObject({
            title: 'Python',
            subtitle: 'Основы',
            icon: 'code',
            iconColor: 'basics',
            x: 10,
            y: 20,
            order: 0,
        });

        const second = await createTopic({ title: 'SQL' });
        expect(second).toMatchObject({
            title: 'SQL',
            subtitle: '',
            icon: '',
            iconColor: '',
            x: 0,
            y: 0,
            order: 1,
        });

        const updated: any = await ipc.invoke(LEARNING_CHANNELS.updateTopic, {
            id: first.id,
            patch: { title: 'Python 3', x: 12.5, y: -7.25, order: 2, icon: 'star' },
        });
        expect(updated).toMatchObject({
            ok: true,
            node: {
                id: first.id,
                title: 'Python 3',
                subtitle: 'Основы',
                icon: 'star',
                iconColor: 'basics',
                x: 12.5,
                y: -7.25,
                order: 2,
            },
        });

        const summary: any = await ipc.invoke(LEARNING_CHANNELS.graphSummary);
        expect(summary.summary.nodes.map((n: any) => n.id)).toEqual([second.id, first.id]);
        expect(summary.summary.nodes[1]).toMatchObject({ chapterCount: 0, doneCount: 0 });

        const topic: any = await ipc.invoke(LEARNING_CHANNELS.getTopic, { nodeId: first.id });
        expect(topic).toMatchObject({ ok: true, topic: { node: { id: first.id }, chapters: [] } });

        const deleted: any = await ipc.invoke(LEARNING_CHANNELS.deleteTopic, { id: second.id });
        expect(deleted).toEqual({ ok: true });
        expect((await ipc.invoke(LEARNING_CHANNELS.getTopic, { nodeId: second.id })) as any).toEqual({
            ok: false,
            error: 'not_found',
        });

        const missing: any = await ipc.invoke(LEARNING_CHANNELS.deleteTopic, { id: second.id });
        expect(missing).toEqual({ ok: false, error: 'not_found' });
        expect(count(db, 'learning_nodes')).toBe(1);
    });

    it('создаёт и удаляет направленную связь между существующими темами', async () => {
        const a = await createTopic({ title: 'A' });
        const b = await createTopic({ title: 'B' });

        const created: any = await ipc.invoke(LEARNING_CHANNELS.createLink, {
            from: a.id,
            to: b.id,
        });
        expect(created.ok).toBe(true);
        expect(created.link.id).toMatch(/^e_[a-f0-9]{32}$/);
        expect(created.link).toMatchObject({ from: a.id, to: b.id });

        const summary: any = await ipc.invoke(LEARNING_CHANNELS.graphSummary);
        expect(summary.summary.links).toHaveLength(1);
        expect(summary.summary.links[0]).toMatchObject({ id: created.link.id, from: a.id, to: b.id });

        expect(
            await ipc.invoke(LEARNING_CHANNELS.deleteLink, { id: created.link.id })
        ).toEqual({ ok: true });
        expect(
            await ipc.invoke(LEARNING_CHANNELS.deleteLink, { id: created.link.id })
        ).toEqual({ ok: false, error: 'not_found' });

        expect(
            await ipc.invoke(LEARNING_CHANNELS.createLink, { from: a.id, to: a.id })
        ).toEqual({ ok: false, error: 'invalid_arguments', field: 'to' });
        expect(
            await ipc.invoke(LEARNING_CHANNELS.createLink, { from: a.id, to: 'missing' })
        ).toEqual({ ok: false, error: 'not_found' });
    });

    it('создаёт, изменяет, отмечает и удаляет главы, сохраняя порядок и содержимое', async () => {
        const topic = await createTopic({ title: 'Тема' });

        const first = await createChapter(topic.id, {
            title: 'Первая',
            content: '# Текст',
            order: 0,
        });
        expect(first.id).toMatch(/^c_[a-f0-9]{32}$/);
        expect(first).toMatchObject({
            nodeId: topic.id,
            title: 'Первая',
            content: '# Текст',
            done: false,
            order: 0,
        });

        const second = await createChapter(topic.id, {
            title: '',
            content: '',
            done: true,
            order: 1,
        });
        expect(second.done).toBe(true);

        const page: any = await ipc.invoke(LEARNING_CHANNELS.getTopic, { nodeId: topic.id });
        expect(page.topic.chapters.map((c: any) => c.id)).toEqual([first.id, second.id]);

        const updated: any = await ipc.invoke(LEARNING_CHANNELS.updateChapter, {
            nodeId: topic.id,
            chapterId: first.id,
            patch: { title: 'Первая (изменено)', content: 'Новый текст', order: 5 },
        });
        expect(updated).toMatchObject({
            ok: true,
            chapter: {
                id: first.id,
                title: 'Первая (изменено)',
                content: 'Новый текст',
                done: false,
                order: 5,
            },
        });

        const done: any = await ipc.invoke(LEARNING_CHANNELS.setChapterDone, {
            nodeId: topic.id,
            chapterId: first.id,
            done: true,
        });
        expect(done).toMatchObject({ ok: true, chapter: { id: first.id, done: true, content: 'Новый текст' } });

        const undone: any = await ipc.invoke(LEARNING_CHANNELS.setChapterDone, {
            nodeId: topic.id,
            chapterId: first.id,
            done: false,
        });
        expect(undone.chapter.done).toBe(false);

        const deleted: any = await ipc.invoke(LEARNING_CHANNELS.deleteChapter, {
            nodeId: topic.id,
            chapterId: second.id,
        });
        expect(deleted).toEqual({ ok: true });
        const pageAfter: any = await ipc.invoke(LEARNING_CHANNELS.getTopic, { nodeId: topic.id });
        expect(pageAfter.topic.chapters.map((c: any) => c.id)).toEqual([first.id]);

        expect(
            await ipc.invoke(LEARNING_CHANNELS.deleteChapter, {
                nodeId: topic.id,
                chapterId: second.id,
            })
        ).toEqual({ ok: false, error: 'not_found' });
        expect(
            await ipc.invoke(LEARNING_CHANNELS.createChapter, {
                nodeId: 'missing',
                chapter: { title: 'X' },
            })
        ).toEqual({ ok: false, error: 'not_found' });

        // Удаление темы каскадно удаляет её главы.
        expect(
            await ipc.invoke(LEARNING_CHANNELS.deleteTopic, { id: topic.id })
        ).toEqual({ ok: true });
        expect(count(db, 'learning_nodes')).toBe(0);
        expect(count(db, 'learning_chapters')).toBe(0);
    });
});

describe('IPC обучения: связи тем и глав с сущностями Monolith', () => {
    it('создаёт, перечисляет и удаляет связи, различая target_type и состояние цели', async () => {
        setupMonolithTargets();
        const topic = await createTopic({ title: 'Сети' });
        const chapter = await createChapter(topic.id, { title: 'OSI' });

        const targets: any = await ipc.invoke(LEARNING_CHANNELS.getLinkTargets);
        expect(targets.ok).toBe(true);
        expect(targets.targets.notes).toEqual([{ id: '1', title: 'Конспект по сетям' }]);
        expect(targets.targets.tasks.map((task: any) => task.id).sort()).toEqual(['1', 't2']);
        expect(targets.targets.tasks.find((task: any) => task.id === '1')).toEqual({
            id: '1',
            title: 'Практика',
            date: '2026-12-24',
            start: '10:00',
            done: false,
        });

        expect(
            await ipc.invoke(LEARNING_CHANNELS.getEntityLinks, { nodeId: topic.id })
        ).toEqual({ ok: true, links: [] });

        const notesBefore = db.all('SELECT * FROM notes ORDER BY id');
        const tasksBefore = db.all('SELECT * FROM tasks ORDER BY id');

        const noteLink: any = await ipc.invoke(LEARNING_CHANNELS.createEntityLink, {
            nodeId: topic.id,
            chapterId: null,
            targetType: 'note',
            targetId: '1',
            linkType: '  конспект  ',
        });
        expect(noteLink.ok).toBe(true);
        expect(noteLink.link.id).toMatch(/^el_[a-f0-9]{32}$/);
        expect(noteLink.link).toMatchObject({
            nodeId: topic.id,
            chapterId: null,
            targetType: 'note',
            targetId: '1',
            linkType: 'конспект',
            target: { state: 'available', available: true, deleted: false, title: 'Конспект по сетям' },
        });

        const taskLink: any = await ipc.invoke(LEARNING_CHANNELS.createEntityLink, {
            nodeId: topic.id,
            chapterId: chapter.id,
            targetType: 'task',
            targetId: '1',
            linkType: 'практика',
        });
        expect(taskLink).toMatchObject({
            ok: true,
            link: {
                nodeId: topic.id,
                chapterId: chapter.id,
                targetType: 'task',
                targetId: '1',
                linkType: 'практика',
                target: { state: 'available', title: 'Практика' },
            },
        });

        const futureTaskLink: any = await ipc.invoke(LEARNING_CHANNELS.createEntityLink, {
            nodeId: topic.id,
            targetType: 'task',
            targetId: 't2',
            linkType: 'повторение',
        });
        expect(futureTaskLink.link.target).toMatchObject({
            state: 'available',
            title: 'Повторение',
            done: true,
        });

        // Создание связей не меняет сами заметки и задачи.
        expect(db.all('SELECT * FROM notes ORDER BY id')).toEqual(notesBefore);
        expect(db.all('SELECT * FROM tasks ORDER BY id')).toEqual(tasksBefore);

        const listed: any = await ipc.invoke(LEARNING_CHANNELS.getEntityLinks, { nodeId: topic.id });
        expect(listed.ok).toBe(true);
        expect(listed.links.map((link: any) => link.id)).toEqual([
            noteLink.link.id,
            taskLink.link.id,
            futureTaskLink.link.id,
        ]);

        db.run("UPDATE notes SET deleted = 1 WHERE id = '1'");
        db.run("DELETE FROM tasks WHERE id = '1'");
        const afterTargetChange: any = await ipc.invoke(LEARNING_CHANNELS.getEntityLinks, {
            nodeId: topic.id,
        });
        expect(afterTargetChange.links[0].target).toEqual({
            state: 'deleted',
            available: false,
            deleted: true,
            title: 'Конспект по сетям',
        });
        expect(afterTargetChange.links[1].target).toEqual({
            state: 'missing',
            available: false,
            deleted: false,
            title: '',
        });
        expect(afterTargetChange.links[2].target).toMatchObject({
            state: 'available',
            available: true,
            title: 'Повторение',
            done: true,
        });

        const targetsAfter: any = await ipc.invoke(LEARNING_CHANNELS.getLinkTargets);
        expect(targetsAfter.targets.notes).toEqual([]);
        expect(targetsAfter.targets.tasks.map((task: any) => task.id)).toEqual(['t2']);

        expect(
            await ipc.invoke(LEARNING_CHANNELS.createEntityLink, {
                nodeId: topic.id,
                targetType: 'note',
                targetId: '1',
                linkType: 'x',
            })
        ).toEqual({ ok: false, error: 'not_found' });
        expect(
            await ipc.invoke(LEARNING_CHANNELS.createEntityLink, {
                nodeId: topic.id,
                targetType: 'task',
                targetId: '1',
                linkType: 'x',
            })
        ).toEqual({ ok: false, error: 'not_found' });
        expect(count(db, 'learning_entity_links')).toBe(3);

        expect(
            await ipc.invoke(LEARNING_CHANNELS.deleteEntityLink, { id: noteLink.link.id })
        ).toEqual({ ok: true });
        expect(
            await ipc.invoke(LEARNING_CHANNELS.deleteEntityLink, { id: noteLink.link.id })
        ).toEqual({ ok: false, error: 'not_found' });

        expect(
            await ipc.invoke(LEARNING_CHANNELS.deleteChapter, {
                nodeId: topic.id,
                chapterId: chapter.id,
            })
        ).toEqual({ ok: true });
        const afterChapterDelete: any = await ipc.invoke(LEARNING_CHANNELS.getEntityLinks, {
            nodeId: topic.id,
        });
        expect(afterChapterDelete.links.map((link: any) => link.id)).toEqual([
            futureTaskLink.link.id,
        ]);

        expect(await ipc.invoke(LEARNING_CHANNELS.deleteTopic, { id: topic.id })).toEqual({ ok: true });
        expect(count(db, 'learning_entity_links')).toBe(0);
    });

    it('валидирует аргументы связей и возвращает not_found без утечки деталей', async () => {
        setupMonolithTargets();
        const topic = await createTopic({ title: 'Тема' });
        const chapter = await createChapter(topic.id, { title: 'Глава' });
        const long = (n: number) => 'x'.repeat(n + 1);

        for (const bad of [
            undefined,
            null,
            [],
            {},
            { nodeId: topic.id, targetType: 'note', targetId: '1' },
            { nodeId: topic.id, targetType: 'note', targetId: '1', linkType: '   ' },
            {
                nodeId: topic.id,
                targetType: 'note',
                targetId: '1',
                linkType: long(LEARNING_IPC_LIMITS.MAX_LINK_TYPE_LENGTH),
            },
            { nodeId: 123, targetType: 'note', targetId: '1', linkType: 'x' },
            { nodeId: topic.id, chapterId: 123, targetType: 'note', targetId: '1', linkType: 'x' },
            { nodeId: topic.id, chapterId: 'c1', targetType: 'calendar', targetId: '1', linkType: 'x' },
            { nodeId: topic.id, targetType: 'note', targetId: 123, linkType: 'x' },
            { nodeId: topic.id, targetType: 'note', targetId: '1', linkType: 'x', extra: true },
            JSON.parse(
                `{"nodeId":"${topic.id}","targetType":"note","targetId":"1","linkType":"x","__proto__":{"polluted":true}}`
            ),
        ]) {
            await expectInvalid(LEARNING_CHANNELS.createEntityLink, bad);
        }
        expect(({} as any).polluted).toBeUndefined();

        await expectInvalid(LEARNING_CHANNELS.getEntityLinks, undefined);
        await expectInvalid(LEARNING_CHANNELS.getEntityLinks, { nodeId: 123 }, 'nodeId');
        await expectInvalid(LEARNING_CHANNELS.getEntityLinks, { nodeId: topic.id, extra: true }, 'payload');
        await expectInvalid(LEARNING_CHANNELS.deleteEntityLink, { id: 123 }, 'id');

        expect(await ipc.invoke(LEARNING_CHANNELS.getEntityLinks, { nodeId: 'missing' })).toEqual({
            ok: false,
            error: 'not_found',
        });
        expect(
            await ipc.invoke(LEARNING_CHANNELS.createEntityLink, {
                nodeId: 'missing',
                targetType: 'note',
                targetId: '1',
                linkType: 'x',
            })
        ).toEqual({ ok: false, error: 'not_found' });
        expect(
            await ipc.invoke(LEARNING_CHANNELS.createEntityLink, {
                nodeId: topic.id,
                chapterId: 'missing',
                targetType: 'note',
                targetId: '1',
                linkType: 'x',
            })
        ).toEqual({ ok: false, error: 'not_found' });
        expect(
            await ipc.invoke(LEARNING_CHANNELS.createEntityLink, {
                nodeId: topic.id,
                targetType: 'note',
                targetId: 'missing',
                linkType: 'x',
            })
        ).toEqual({ ok: false, error: 'not_found' });
        expect(
            await ipc.invoke(LEARNING_CHANNELS.createEntityLink, {
                nodeId: topic.id,
                targetType: 'note',
                targetId: '2',
                linkType: 'x',
            })
        ).toEqual({ ok: false, error: 'not_found' });
        expect(
            await ipc.invoke(LEARNING_CHANNELS.deleteEntityLink, { id: 'missing' })
        ).toEqual({ ok: false, error: 'not_found' });
        expect(count(db, 'learning_entity_links')).toBe(0);
    });
});

describe('IPC обучения: изображения через native dialog', () => {
    it('импортирует выбранное изображение и возвращает ID/метаданные без пути и storageKey', async () => {
        const imagePath = path.join(tmp, 'photo.png');
        fs.writeFileSync(imagePath, PNG);
        dialogResult = { canceled: false, filePaths: [imagePath] };

        const res: any = await ipc.invoke(LEARNING_CHANNELS.addImage, {
            filePath: 'C:\\Windows\\System32\\config\\SAM',
        });
        expect(res.ok).toBe(true);
        expect(res.canceled).toBe(false);
        expect(res.attachment).toEqual({
            id: expect.stringMatching(/^att-[a-f0-9]{32}$/),
            url: expect.stringMatching(/^monolith-asset:\/\/att-[a-f0-9]{32}$/),
            mime: 'image/png',
            size: PNG.length,
            originalName: 'photo.png',
            deduplicated: false,
        });
        expect(JSON.stringify(res)).not.toContain(imagePath);
        expect(JSON.stringify(res)).not.toContain('storageKey');
        expect(JSON.stringify(res)).not.toContain('System32');
        expect(dialogCalls).toHaveLength(1);
        expect(dialogCalls[0].win).toBe(fakeWindow);
        expect(dialogCalls[0].options).toMatchObject({
            properties: ['openFile'],
            filters: [{ name: 'Изображения', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }],
        });
        expect(count(db, 'attachments')).toBe(1);
        expect(store.getAttachment(res.attachment.id)).toMatchObject({
            mime: 'image/png',
            size: PNG.length,
            refCount: 0,
        });

        // Повторный выбор того же файла дедуплицируется, новые данные не создаются.
        const again: any = await ipc.invoke(LEARNING_CHANNELS.addImage);
        expect(again).toMatchObject({
            ok: true,
            canceled: false,
            attachment: { id: res.attachment.id, deduplicated: true },
        });
        expect(count(db, 'attachments')).toBe(1);
    });

    it('возвращает canceled при отмене диалога и ошибки вложений без stack trace', async () => {
        dialogResult = { canceled: true };
        expect(await ipc.invoke(LEARNING_CHANNELS.addImage)).toEqual({
            ok: true,
            canceled: true,
        });

        const badPath = path.join(tmp, 'bad.png');
        fs.writeFileSync(badPath, PNG.subarray(0, 30));
        dialogResult = { canceled: false, filePaths: [badPath] };
        const bad: any = await ipc.invoke(LEARNING_CHANNELS.addImage);
        expect(bad).toMatchObject({ ok: false, error: 'corrupted_image' });
        expect(typeof bad.message).toBe('string');
        expect(bad.stack).toBeUndefined();
        expect(JSON.stringify(bad)).not.toContain(badPath);
        expect(count(db, 'attachments')).toBe(0);

        const oldDialog = dialogResult;
        let captured: unknown[] = [];
        const ipc2 = createFakeIpcMain();
        registerLearningIpc({
            ipcMain: ipc2,
            getDb: () => db,
            getAttachmentStore: () => store,
            showOpenDialog: async () => {
                throw new Error('dialog backend exploded: C:\\secret\\path');
            },
            logError: (err: unknown) => captured.push(err),
        });
        const failed: any = await ipc2.invoke(LEARNING_CHANNELS.addImage);
        expect(failed).toEqual({ ok: false, error: 'dialog_failed' });
        expect(JSON.stringify(failed)).not.toContain('secret');
        expect(captured).toHaveLength(1);
        dialogResult = oldDialog;
    });

    it('поддерживает attachment_refs при создании, изменении и удалении глав/тем', async () => {
        const imagePath = path.join(tmp, 'photo.png');
        fs.writeFileSync(imagePath, PNG);
        dialogResult = { canceled: false, filePaths: [imagePath] };
        const added: any = await ipc.invoke(LEARNING_CHANNELS.addImage);
        const url = added.attachment.url;
        const attachmentId = added.attachment.id;

        const topic = await createTopic({ title: 'С изображением' });
        const chapter = await createChapter(topic.id, {
            title: 'Глава',
            content: `Текст\n\n![фото](${url})`,
        });
        const refs = () =>
            db.all('SELECT * FROM attachment_refs ORDER BY owner_id, attachment_id') as any[];
        expect(refs()).toEqual([
            expect.objectContaining({
                attachment_id: attachmentId,
                owner_type: 'learning_chapter',
                owner_id: `${topic.id}:${chapter.id}`,
                field: 'content',
            }),
        ]);
        expect(store.getAttachment(attachmentId)).toMatchObject({ refCount: 1 });

        // Убираем ссылку из содержимого — ссылка владельца удаляется.
        await ipc.invoke(LEARNING_CHANNELS.updateChapter, {
            nodeId: topic.id,
            chapterId: chapter.id,
            patch: { content: 'Без картинки' },
        });
        expect(refs()).toEqual([]);
        expect(store.getAttachment(attachmentId)).toMatchObject({ refCount: 0 });

        // Несуществующий asset отклоняется без изменения содержимого и ссылок.
        const badUrl = 'monolith-asset://att-00000000000000000000000000000000';
        const invalid: any = await ipc.invoke(LEARNING_CHANNELS.updateChapter, {
            nodeId: topic.id,
            chapterId: chapter.id,
            patch: { content: `![x](${badUrl})` },
        });
        expect(invalid).toEqual({ ok: false, error: 'invalid_attachment', field: 'content' });
        const page: any = await ipc.invoke(LEARNING_CHANNELS.getTopic, { nodeId: topic.id });
        expect(page.topic.chapters[0].content).toBe('Без картинки');
        expect(refs()).toEqual([]);

        // Возвращаем картинку и удаляем главу — ссылка исчезает.
        await ipc.invoke(LEARNING_CHANNELS.updateChapter, {
            nodeId: topic.id,
            chapterId: chapter.id,
            patch: { content: `![x](${url})` },
        });
        expect(refs()).toHaveLength(1);
        await ipc.invoke(LEARNING_CHANNELS.deleteChapter, {
            nodeId: topic.id,
            chapterId: chapter.id,
        });
        expect(refs()).toEqual([]);

        // Ссылка на главу удалённой темы также очищается.
        const chapter2 = await createChapter(topic.id, {
            title: 'Ещё глава',
            content: `![x](${url})`,
        });
        expect(chapter2.id).toBeTruthy();
        expect(refs()).toHaveLength(1);
        await ipc.invoke(LEARNING_CHANNELS.deleteTopic, { id: topic.id });
        expect(refs()).toEqual([]);

        const invalidCreate: any = await ipc.invoke(LEARNING_CHANNELS.createChapter, {
            nodeId: (await createTopic({ title: 'Другая' })).id,
            chapter: { title: 'X', content: `![x](${badUrl})` },
        });
        expect(invalidCreate).toEqual({
            ok: false,
            error: 'invalid_attachment',
            field: 'content',
        });
    });
});

describe('IPC обучения: валидация аргументов и ошибки', () => {
    it('отклоняет невалидные аргументы чтения и не меняет БД', async () => {
        await expectInvalid(LEARNING_CHANNELS.getTopic, undefined);
        await expectInvalid(LEARNING_CHANNELS.getTopic, null);
        await expectInvalid(LEARNING_CHANNELS.getTopic, 'L0');
        await expectInvalid(LEARNING_CHANNELS.getTopic, {}, 'nodeId');
        await expectInvalid(LEARNING_CHANNELS.getTopic, { nodeId: 123 }, 'nodeId');
        await expectInvalid(LEARNING_CHANNELS.getTopic, { nodeId: '   ' }, 'nodeId');
        await expectInvalid(
            LEARNING_CHANNELS.getTopic,
            { nodeId: 'x'.repeat(LEARNING_IPC_LIMITS.MAX_ID_LENGTH + 1) },
            'nodeId'
        );
        await expectInvalid(LEARNING_CHANNELS.getTopic, { nodeId: 'n1', extra: true }, 'payload');
        expect(count(db, 'learning_nodes')).toBe(0);
    });

    it('отклоняет невалидные данные темы, связи, главы и отметки done', async () => {
        const long = (n: number) => 'x'.repeat(n + 1);
        const topic = await createTopic({ title: 'Валидная тема' });

        for (const bad of [
            undefined,
            null,
            [],
            {},
            { title: '' },
            { title: '   ' },
            { title: 123 },
            { title: long(LEARNING_IPC_LIMITS.MAX_TITLE_LENGTH) },
            { title: 'X', subtitle: 1 },
            { title: 'X', subtitle: long(LEARNING_IPC_LIMITS.MAX_SUBTITLE_LENGTH) },
            { title: 'X', icon: 1 },
            { title: 'X', icon: long(LEARNING_IPC_LIMITS.MAX_ICON_LENGTH) },
            { title: 'X', iconColor: 1 },
            { title: 'X', iconColor: long(LEARNING_IPC_LIMITS.MAX_ICON_COLOR_LENGTH) },
            { title: 'X', x: NaN },
            { title: 'X', x: Infinity },
            { title: 'X', x: '10' },
            { title: 'X', y: LEARNING_IPC_LIMITS.MAX_COORDINATE + 1 },
            { title: 'X', order: -1 },
            { title: 'X', order: 1.5 },
            { title: 'X', order: '1' },
            { title: 'X', extra: { keep: true } },
            JSON.parse('{"title":"X","__proto__":{"polluted":true}}'),
        ]) {
            await expectInvalid(LEARNING_CHANNELS.createTopic, bad);
        }
        expect(({} as any).polluted).toBeUndefined();
        expect(count(db, 'learning_nodes')).toBe(1);

        await expectInvalid(LEARNING_CHANNELS.updateTopic, { id: topic.id, patch: {} }, 'patch');
        await expectInvalid(LEARNING_CHANNELS.updateTopic, { id: 1, patch: { title: 'X' } }, 'id');
        await expectInvalid(
            LEARNING_CHANNELS.updateTopic,
            { id: topic.id, patch: { title: '' } },
            'title'
        );
        await expectInvalid(
            LEARNING_CHANNELS.updateTopic,
            { id: topic.id, patch: { unknown: 1 } },
            'payload'
        );
        await expectInvalid(
            LEARNING_CHANNELS.updateTopic,
            { id: topic.id, patch: { x: NaN } },
            'x'
        );

        for (const bad of [
            undefined,
            null,
            [],
            {},
            { from: topic.id },
            { from: 1, to: topic.id },
            { from: topic.id, to: 'x', extra: true },
        ]) {
            await expectInvalid(LEARNING_CHANNELS.createLink, bad);
        }
        await expectInvalid(LEARNING_CHANNELS.deleteLink, { id: 123 }, 'id');

        for (const bad of [
            undefined,
            null,
            [],
            {},
            { nodeId: topic.id },
            { nodeId: topic.id, chapter: null },
            { nodeId: topic.id, chapter: [] },
            { nodeId: topic.id, chapter: { title: 1 } },
            { nodeId: topic.id, chapter: { content: 1 } },
            {
                nodeId: topic.id,
                chapter: { content: long(LEARNING_IPC_LIMITS.MAX_CONTENT_LENGTH) },
            },
            { nodeId: topic.id, chapter: { done: 'true' } },
            { nodeId: topic.id, chapter: { order: -1 } },
            { nodeId: topic.id, chapter: { extra: true } },
        ]) {
            await expectInvalid(LEARNING_CHANNELS.createChapter, bad);
        }
        expect(count(db, 'learning_chapters')).toBe(0);

        const chapter = await createChapter(topic.id, { title: 'Глава' });
        await expectInvalid(
            LEARNING_CHANNELS.updateChapter,
            { nodeId: topic.id, chapterId: chapter.id, patch: {} },
            'patch'
        );
        await expectInvalid(
            LEARNING_CHANNELS.updateChapter,
            { nodeId: topic.id, chapterId: chapter.id, patch: { done: 1 } },
            'done'
        );
        await expectInvalid(
            LEARNING_CHANNELS.updateChapter,
            { nodeId: topic.id, chapterId: 5, patch: { title: 'X' } },
            'chapterId'
        );
        await expectInvalid(LEARNING_CHANNELS.deleteChapter, { nodeId: topic.id }, 'chapterId');
        await expectInvalid(
            LEARNING_CHANNELS.setChapterDone,
            { nodeId: topic.id, chapterId: chapter.id, done: 'yes' },
            'done'
        );
        await expectInvalid(
            LEARNING_CHANNELS.setChapterDone,
            { nodeId: topic.id, chapterId: chapter.id },
            'done'
        );
        expect(count(db, 'learning_chapters')).toBe(1);
    });

    it('возвращает not_found для отсутствующих сущностей', async () => {
        expect(await ipc.invoke(LEARNING_CHANNELS.getTopic, { nodeId: 'missing' })).toEqual({
            ok: false,
            error: 'not_found',
        });
        expect(
            await ipc.invoke(LEARNING_CHANNELS.updateTopic, {
                id: 'missing',
                patch: { title: 'X' },
            })
        ).toEqual({ ok: false, error: 'not_found' });
        expect(await ipc.invoke(LEARNING_CHANNELS.deleteTopic, { id: 'missing' })).toEqual({
            ok: false,
            error: 'not_found',
        });
        expect(await ipc.invoke(LEARNING_CHANNELS.deleteLink, { id: 'missing' })).toEqual({
            ok: false,
            error: 'not_found',
        });
        expect(
            await ipc.invoke(LEARNING_CHANNELS.updateChapter, {
                nodeId: 'missing',
                chapterId: 'missing',
                patch: { title: 'X' },
            })
        ).toEqual({ ok: false, error: 'not_found' });
        expect(
            await ipc.invoke(LEARNING_CHANNELS.deleteChapter, {
                nodeId: 'missing',
                chapterId: 'missing',
            })
        ).toEqual({ ok: false, error: 'not_found' });
        expect(
            await ipc.invoke(LEARNING_CHANNELS.setChapterDone, {
                nodeId: 'missing',
                chapterId: 'missing',
                done: true,
            })
        ).toEqual({ ok: false, error: 'not_found' });
    });

    it('откатывает создание главы и ссылок при сбое транзакции', async () => {
        const imagePath = path.join(tmp, 'photo.png');
        fs.writeFileSync(imagePath, PNG);
        dialogResult = { canceled: false, filePaths: [imagePath] };
        const added: any = await ipc.invoke(LEARNING_CHANNELS.addImage);
        const topic = await createTopic({ title: 'Тема' });
        expect(count(db, 'learning_chapters')).toBe(0);
        expect(count(db, 'attachment_refs')).toBe(0);

        const originalRun = db.run;
        db.run = function (sql: string, params: unknown[] = []) {
            if (/INTO attachment_refs/.test(sql)) {
                throw new Error('attachment ref failure: C:\\secret\\refs');
            }
            return originalRun.call(db, sql, params);
        };
        let failed: any;
        try {
            failed = await ipc.invoke(LEARNING_CHANNELS.createChapter, {
                nodeId: topic.id,
                chapter: {
                    title: 'С картинкой',
                    content: `![фото](${added.attachment.url})`,
                },
            });
        } finally {
            db.run = originalRun;
        }

        expect(failed).toEqual({ ok: false, error: 'internal_error' });
        expect(JSON.stringify(failed)).not.toMatch(/secret|attachment_refs|stack/i);
        expect(count(db, 'learning_chapters')).toBe(0);
        expect(count(db, 'attachment_refs')).toBe(0);
        expect(store.getAttachment(added.attachment.id)).toMatchObject({ refCount: 0 });
        expect(loggedErrors).toHaveLength(1);
    });

    it('возвращает no_db/no_storage без вызова dialog и не раскрывает внутренние ошибки', async () => {
        const beforeDialogCalls = dialogCalls.length;
        activeStore = null;
        expect(await ipc.invoke(LEARNING_CHANNELS.addImage)).toEqual({
            ok: false,
            error: 'no_storage',
        });
        expect(dialogCalls).toHaveLength(beforeDialogCalls);
        activeStore = store;

        activeDb = null;
        expect(await ipc.invoke(LEARNING_CHANNELS.graphSummary)).toEqual({
            ok: false,
            error: 'no_db',
        });
        expect(await ipc.invoke(LEARNING_CHANNELS.createTopic, { title: 'X' })).toEqual({
            ok: false,
            error: 'no_db',
        });
        activeDb = db;

        const originalRun = db.run;
        db.run = function (sql: string, params: unknown[] = []) {
            if (/INSERT INTO learning_nodes/.test(sql)) {
                throw new Error('SQLITE_CONSTRAINT: C:\\secret\\db-path');
            }
            return originalRun.call(db, sql, params);
        };
        let failed: any;
        try {
            failed = await ipc.invoke(LEARNING_CHANNELS.createTopic, { title: 'Сбой' });
        } finally {
            db.run = originalRun;
        }

        expect(failed).toEqual({ ok: false, error: 'internal_error' });
        expect(Object.keys(failed).sort()).toEqual(['error', 'ok']);
        expect(JSON.stringify(failed)).not.toMatch(/secret|SQLITE|stack/i);
        expect(loggedErrors).toHaveLength(1);
        expect((loggedErrors[0] as Error).message).toContain('SQLITE_CONSTRAINT');
        expect(count(db, 'learning_nodes')).toBe(0);
    });
});

describe('IPC обучения: явная загрузка внешних изображений', () => {
    it('сохраняет PNG по HTTPS в вложение и возвращает только ID/метаданные', async () => {
        const calls: Array<{ url: string; init: any }> = [];
        activeFetch = async (url, init) => {
            calls.push({ url, init });
            return fakeFetchResponse({
                headers: { 'content-type': 'image/png; charset=binary' },
                body: PNG,
            });
        };
        const url = 'https://cdn.example.com/pics/photo.png?size=2';
        const res: any = await ipc.invoke(LEARNING_CHANNELS.downloadImage, { url });

        expect(res.ok).toBe(true);
        expect(res.attachment).toMatchObject({
            mime: 'image/png',
            size: PNG.length,
            originalName: 'photo.png',
            deduplicated: false,
        });
        expect(res.attachment.url).toMatch(/^monolith-asset:\/\/att-[a-f0-9]{32}$/);
        expect(Object.keys(res.attachment).sort()).toEqual([
            'deduplicated',
            'id',
            'mime',
            'originalName',
            'size',
            'url',
        ]);
        expect(calls).toHaveLength(1);
        expect(calls[0].url).toBe(url);
        expect(calls[0].init).toMatchObject({
            method: 'GET',
            redirect: 'manual',
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
        });
        const serialized = JSON.stringify(res);
        expect(serialized).not.toContain('uploads');
        expect(serialized).not.toContain(PNG.toString('base64'));
        expect(serialized).not.toMatch(/stack|sha256/i);

        const stored: any = store.getAttachment(res.attachment.id);
        expect(stored).toBeTruthy();
        expect(stored.mime).toBe('image/png');
        expect(count(db, 'attachments')).toBe(1);

        const again: any = await ipc.invoke(LEARNING_CHANNELS.downloadImage, { url });
        expect(again.ok).toBe(true);
        expect(again.attachment.id).toBe(res.attachment.id);
        expect(again.attachment.deduplicated).toBe(true);
        expect(calls).toHaveLength(2);
        expect(count(db, 'attachments')).toBe(1);
    });

    it('блокирует небезопасные URL и некорректные аргументы до сетевого запроса', async () => {
        let calls = 0;
        activeFetch = async () => {
            calls += 1;
            return fakeFetchResponse({ headers: { 'content-type': 'image/png' }, body: PNG });
        };

        const badUrls = [
            'http://cdn.example.com/a.png',
            'https://localhost/a.png',
            'https://api.localhost/a.png',
            'https://127.0.0.1/a.png',
            'https://10.0.0.1/a.png',
            'https://172.16.0.1/a.png',
            'https://192.168.1.1/a.png',
            'https://169.254.169.254/a.png',
            'https://[::1]/a.png',
            'https://user:pass@cdn.example.com/a.png',
            'https://cdn.example.com:8443/a.png',
            'https://cdn.example.com/a b.png',
            'https://printer.local/a.png',
            'https://service.internal/a.png',
            'file:///C:/Windows/win.ini',
            'javascript:alert(1)',
            'data:image/png;base64,AAAA',
            '//cdn.example.com/a.png',
            '',
        ];
        for (const url of badUrls) {
            const res: any = await ipc.invoke(LEARNING_CHANNELS.downloadImage, { url });
            if (!url) {
                expect(res, url).toEqual({ ok: false, error: 'invalid_arguments', field: 'url' });
            } else {
                expect(res, url).toEqual({ ok: false, error: 'unsafe_url' });
            }
        }
        expect(calls).toBe(0);

        const tooLong: any = await ipc.invoke(LEARNING_CHANNELS.downloadImage, {
            url: `https://cdn.example.com/${'a'.repeat(4096)}.png`,
        });
        expect(tooLong).toEqual({ ok: false, error: 'invalid_arguments', field: 'url' });
        expect(
            await ipc.invoke(LEARNING_CHANNELS.downloadImage, {
                url: 'https://cdn.example.com/a.png',
                extra: 1,
            })
        ).toEqual({ ok: false, error: 'invalid_arguments', field: 'payload' });
        expect(await ipc.invoke(LEARNING_CHANNELS.downloadImage, null)).toEqual({
            ok: false,
            error: 'invalid_arguments',
            field: 'payload',
        });
        expect(calls).toBe(0);

        activeStore = null;
        expect(
            await ipc.invoke(LEARNING_CHANNELS.downloadImage, { url: 'https://cdn.example.com/a.png' })
        ).toEqual({ ok: false, error: 'no_storage' });
        expect(calls).toBe(0);
    });

    it('проверяет редиректы: разрешает только безопасные HTTPS-адреса и ограничивает переходы', async () => {
        const calls: string[] = [];
        activeFetch = async (url) => {
            calls.push(url);
            if (url === 'https://cdn.example.com/start.png') {
                return fakeFetchResponse({ status: 302, headers: { location: '/final/image.png' } });
            }
            return fakeFetchResponse({ headers: { 'content-type': 'image/png' }, body: PNG });
        };
        const relative: any = await ipc.invoke(LEARNING_CHANNELS.downloadImage, {
            url: 'https://cdn.example.com/start.png',
        });
        expect(relative.ok).toBe(true);
        expect(relative.attachment.originalName).toBe('image.png');
        expect(relative.attachment.url).toMatch(/^monolith-asset:\/\/att-[a-f0-9]{32}$/);
        expect(calls).toEqual([
            'https://cdn.example.com/start.png',
            'https://cdn.example.com/final/image.png',
        ]);

        calls.length = 0;
        activeFetch = async (url) => {
            calls.push(url);
            if (url === 'https://cdn.example.com/start.png') {
                return fakeFetchResponse({
                    status: 301,
                    headers: { location: 'https://img.example.com/ok.png' },
                });
            }
            return fakeFetchResponse({ headers: { 'content-type': 'image/png' }, body: PNG });
        };
        const moved: any = await ipc.invoke(LEARNING_CHANNELS.downloadImage, {
            url: 'https://cdn.example.com/start.png',
        });
        expect(moved.ok).toBe(true);
        expect(calls).toEqual(['https://cdn.example.com/start.png', 'https://img.example.com/ok.png']);

        for (const location of [
            'http://cdn.example.com/a.png',
            'https://localhost/a.png',
            'https://127.0.0.1/a.png',
            'https://user:pass@cdn.example.com/a.png',
            'https://cdn.example.com:8443/a.png',
            'file:///C:/x.png',
            'javascript:alert(1)',
        ]) {
            let redirectCalls = 0;
            activeFetch = async () => {
                redirectCalls += 1;
                return fakeFetchResponse({ status: 302, headers: { location } });
            };
            const res: any = await ipc.invoke(LEARNING_CHANNELS.downloadImage, {
                url: 'https://cdn.example.com/start.png',
            });
            expect(res, location).toEqual({ ok: false, error: 'unsafe_redirect' });
            expect(redirectCalls, location).toBe(1);
        }

        activeFetch = async () => fakeFetchResponse({ status: 302, headers: {} });
        expect(
            await ipc.invoke(LEARNING_CHANNELS.downloadImage, { url: 'https://cdn.example.com/start.png' })
        ).toEqual({ ok: false, error: 'unsafe_redirect' });

        let loopCalls = 0;
        activeFetch = async () => {
            loopCalls += 1;
            return fakeFetchResponse({ status: 302, headers: { location: `/r${loopCalls}.png` } });
        };
        const loop: any = await ipc.invoke(LEARNING_CHANNELS.downloadImage, {
            url: 'https://cdn.example.com/loop.png',
        });
        expect(loop).toEqual({ ok: false, error: 'too_many_redirects' });
        expect(loopCalls).toBe(4);
    });

    it('отклоняет не-изображения, слишком большие ответы, битые данные, сетевые ошибки и таймаут', async () => {
        const download = (url = 'https://cdn.example.com/a.png') =>
            ipc.invoke(LEARNING_CHANNELS.downloadImage, { url });

        activeFetch = async () =>
            fakeFetchResponse({ headers: { 'content-type': 'text/html' }, body: PNG });
        expect(await download()).toEqual({ ok: false, error: 'unsupported_mime' });

        activeFetch = async () => fakeFetchResponse({ status: 404, headers: { 'content-type': 'image/png' } });
        expect(await download()).toEqual({ ok: false, error: 'http_error' });

        activeFetch = async () =>
            fakeFetchResponse({
                headers: {
                    'content-type': 'image/png',
                    'content-length': String(MAX_TEST_IMAGE_BYTES + 1),
                },
                body: PNG,
            });
        expect(await download()).toEqual({ ok: false, error: 'too_large' });

        const big = Buffer.alloc(MAX_TEST_IMAGE_BYTES + 1, 1);
        activeFetch = async () =>
            fakeFetchResponse({ headers: { 'content-type': 'image/png' }, body: big });
        expect(await download()).toEqual({ ok: false, error: 'too_large' });

        activeFetch = async () => fakeFetchResponse({ headers: { 'content-type': 'image/png' }, body: Buffer.alloc(0) });
        expect(await download()).toEqual({ ok: false, error: 'empty_file' });

        activeFetch = async () =>
            fakeFetchResponse({ headers: { 'content-type': 'image/png' }, body: Buffer.from('not an image') });
        const bad: any = await download();
        expect(bad.ok).toBe(false);
        expect(bad.error).toBe('unsupported_mime');
        expect(JSON.stringify(bad)).not.toMatch(/stack|uploads|C:\\\\/i);
        expect(count(db, 'attachments')).toBe(0);

        activeFetch = async () => {
            throw new Error('socket ECONNREFUSED C:\\secret\\cache');
        };
        const net: any = await download();
        expect(net).toEqual({ ok: false, error: 'network_error' });
        expect(JSON.stringify(net)).not.toMatch(/secret|ECONNREFUSED|stack/i);

        activeFetch = async (_url, init) =>
            new Promise((_resolve, reject) => {
                init.signal.addEventListener('abort', () => {
                    const err = new Error('aborted');
                    err.name = 'AbortError';
                    reject(err);
                });
            });
        const timedOut: any = await download();
        expect(timedOut).toEqual({ ok: false, error: 'timeout' });
    });
});

describe('IPC обучения: экспорт, импорт, стартовый набор и папка данных', () => {
    const PNG_URI = `data:image/png;base64,${PNG.toString('base64')}`;

    function writeRoadmap(filePath: string, nodeId: string, title: string, withImage = true) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(
            filePath,
            JSON.stringify({
                version: 1,
                nodes: [
                    {
                        id: nodeId,
                        title,
                        chapters: [
                            {
                                id: 'c1',
                                title: 'Глава',
                                content: withImage ? `![x](${PNG_URI})` : 'Текст',
                            },
                        ],
                    },
                ],
                links: [],
            }),
            'utf8'
        );
    }

    it('открывает папку данных только через main-функцию без аргументов renderer', async () => {
        const res: any = await ipc.invoke(LEARNING_CHANNELS.openDataFolder, { path: 'C:\\evil' });
        expect(res).toEqual({ ok: true });
        expect(openFolderCalls).toBe(1);
    });

    it('экспортирует и импортирует LearnNow JSON через native-диалоги и подтверждение замены', async () => {
        // Отмена диалога экспорта/импорта не меняет состояние.
        saveDialogResult = { canceled: true };
        dialogResult = { canceled: true };
        expect(await ipc.invoke(LEARNING_CHANNELS.exportJson)).toEqual({ ok: true, canceled: true });
        expect(await ipc.invoke(LEARNING_CHANNELS.importJson)).toEqual({ ok: true, canceled: true });
        expect(saveDialogCalls).toHaveLength(1);
        expect(saveDialogCalls[0].options.defaultPath).toBe(
            path.join(tmp, 'docs', 'learnnow-roadmap.json')
        );
        expect(count(db, 'learning_nodes')).toBe(0);

        // Импорт в пустой граф не требует подтверждения/точки восстановления.
        const firstFile = path.join(tmp, 'first.json');
        writeRoadmap(firstFile, 'n1', 'Первая тема');
        dialogResult = { canceled: false, filePaths: [firstFile] };
        const imported: any = await ipc.invoke(LEARNING_CHANNELS.importJson);
        expect(imported.ok).toBe(true);
        expect(imported.canceled).toBe(false);
        expect(imported.counts).toMatchObject({ nodes: 1, chapters: 1, attachments: 1 });
        expect(messageBoxCalls).toHaveLength(0);
        expect(recoveryCalls).toHaveLength(0);
        expect(createLearningRepository(db).getNode('n1')?.title).toBe('Первая тема');
        expect(count(db, 'attachments')).toBe(1);

        // Экспорт: data:image вместо внутренних monolith-asset://.
        const outFile = path.join(tmp, 'exported.json');
        saveDialogResult = { canceled: false, filePath: outFile };
        const exported: any = await ipc.invoke(LEARNING_CHANNELS.exportJson);
        expect(exported.ok).toBe(true);
        expect(exported.canceled).toBe(false);
        expect(exported.fileName).toBe('exported.json');
        expect(exported.counts).toMatchObject({ nodes: 1, chapters: 1 });
        const outText = fs.readFileSync(outFile, 'utf8');
        expect(outText).toContain('data:image/png;base64,');
        expect(outText).not.toContain('monolith-asset://');

        // Замена существующего графа: отмена в native-подтверждении ничего не меняет.
        const secondFile = path.join(tmp, 'second.json');
        writeRoadmap(secondFile, 'n2', 'Вторая тема', false);
        dialogResult = { canceled: false, filePaths: [secondFile] };
        messageBoxResponse = 0;
        const cancelled: any = await ipc.invoke(LEARNING_CHANNELS.importJson);
        expect(cancelled).toMatchObject({ ok: true, canceled: true });
        expect(messageBoxCalls).toHaveLength(1);
        expect(messageBoxCalls[0].options.buttons).toEqual(['Отмена', 'Заменить граф']);
        expect(messageBoxCalls[0].options.detail).toContain('точка восстановления');
        expect(recoveryCalls).toHaveLength(0);
        expect(createLearningRepository(db).getNode('n1')?.title).toBe('Первая тема');
        expect(createLearningRepository(db).getNode('n2')).toBeNull();

        // Подтверждение: сначала точка восстановления, потом замена.
        messageBoxResponse = 1;
        const replaced: any = await ipc.invoke(LEARNING_CHANNELS.importJson);
        expect(replaced.ok).toBe(true);
        expect(replaced.canceled).toBe(false);
        expect(replaced.backup).toEqual({
            name: 'backup-ipc-test',
            createdAt: '2026-12-21T10:00:00.000Z',
        });
        expect(recoveryCalls).toHaveLength(1);
        expect(recoveryCalls[0]).toBe('import_json');
        expect(createLearningRepository(db).getNode('n1')).toBeNull();
        expect(createLearningRepository(db).getNode('n2')?.title).toBe('Вторая тема');

        // Ошибки домена возвращаются как {ok:false,error,message} без путей и стеков.
        const badFile = path.join(tmp, 'bad.json');
        fs.writeFileSync(badFile, '{broken', 'utf8');
        dialogResult = { canceled: false, filePaths: [badFile] };
        const bad: any = await ipc.invoke(LEARNING_CHANNELS.importJson);
        expect(bad.ok).toBe(false);
        expect(bad.error).toBe('source_invalid');
        expect(JSON.stringify(bad)).not.toMatch(/stack|C:\\\\/i);
    });

    it('экспортирует/импортирует portable-архив и подтверждает замену существующего графа', async () => {
        const sourceFile = path.join(tmp, 'source.json');
        writeRoadmap(sourceFile, 'n1', 'Тема с картинкой');
        dialogResult = { canceled: false, filePaths: [sourceFile] };
        const imported: any = await ipc.invoke(LEARNING_CHANNELS.importJson);
        expect(imported.ok).toBe(true);

        const bundleFile = path.join(tmp, 'bundle.monolith.zip');
        saveDialogResult = { canceled: false, filePath: bundleFile };
        const exported: any = await ipc.invoke(LEARNING_CHANNELS.exportBundle);
        expect(exported.ok).toBe(true);
        expect(exported.counts).toMatchObject({ nodes: 1, chapters: 1, attachments: 1 });
        expect(fs.existsSync(bundleFile)).toBe(true);
        expect(fs.statSync(bundleFile).size).toBeGreaterThan(0);
        expect(saveDialogCalls[0].options.defaultPath).toBe(
            path.join(tmp, 'docs', 'learning-bundle.monolith.zip')
        );

        dialogResult = { canceled: false, filePaths: [bundleFile] };
        messageBoxResponse = 0;
        const cancelled: any = await ipc.invoke(LEARNING_CHANNELS.importBundle);
        expect(cancelled).toMatchObject({ ok: true, canceled: true });
        expect(messageBoxCalls).toHaveLength(1);
        expect(messageBoxCalls[0].options.buttons).toEqual(['Отмена', 'Заменить граф']);
        expect(recoveryCalls).toHaveLength(0);

        messageBoxResponse = 1;
        const replaced: any = await ipc.invoke(LEARNING_CHANNELS.importBundle);
        expect(replaced.ok).toBe(true);
        expect(replaced.canceled).toBe(false);
        expect(replaced.counts).toMatchObject({ nodes: 1, chapters: 1, links: 0 });
        expect(recoveryCalls).toHaveLength(1);
        expect(recoveryCalls[0]).toBe('import_bundle');
        expect(createLearningRepository(db).getTopic('n1')).not.toBeNull();
        // Повторный импорт surface-ошибки повреждённого архива.
        const corruptFile = path.join(tmp, 'corrupt.zip');
        fs.writeFileSync(corruptFile, 'not a zip');
        dialogResult = { canceled: false, filePaths: [corruptFile] };
        const bad: any = await ipc.invoke(LEARNING_CHANNELS.importBundle);
        expect(bad.ok).toBe(false);
        expect(bad.error).toBe('archive_invalid');
    });

    it('возвращает стартовый набор только после подтверждения и точки восстановления', async () => {
        const userFile = path.join(tmp, 'user.json');
        writeRoadmap(userFile, 'user1', 'Пользовательская тема');
        dialogResult = { canceled: false, filePaths: [userFile] };
        await ipc.invoke(LEARNING_CHANNELS.importJson);

        const seedFile = path.join(tmp, 'seed', 'roadmap.js');
        fs.mkdirSync(path.dirname(seedFile), { recursive: true });
        fs.writeFileSync(
            seedFile,
            `window.__ROADMAP_SEED__ = ${JSON.stringify({
                version: 1,
                nodes: [{ id: 'seed1', title: 'Стартовая тема', chapters: [] }],
                links: [],
            })};\n`,
            'utf8'
        );
        seedFiles = [seedFile];

        messageBoxResponse = 0;
        const cancelled: any = await ipc.invoke(LEARNING_CHANNELS.restoreSeed);
        expect(cancelled).toMatchObject({ ok: true, canceled: true });
        expect(messageBoxCalls).toHaveLength(1);
        expect(messageBoxCalls[0].options.title).toBe('Возврат стартового набора');
        expect(messageBoxCalls[0].options.buttons).toEqual(['Отмена', 'Вернуть стартовый набор']);
        expect(messageBoxCalls[0].options.detail).toContain('стартовым набором');
        expect(recoveryCalls).toHaveLength(0);
        expect(createLearningRepository(db).getNode('user1')).not.toBeNull();

        messageBoxResponse = 1;
        const restored: any = await ipc.invoke(LEARNING_CHANNELS.restoreSeed);
        expect(restored.ok).toBe(true);
        expect(restored.canceled).toBe(false);
        expect(restored.counts).toMatchObject({ nodes: 1, chapters: 0, links: 0 });
        expect(restored.backup.name).toBe('backup-ipc-test');
        expect(recoveryCalls).toHaveLength(1);
        expect(recoveryCalls[0]).toBe('restore_seed');
        expect(createLearningRepository(db).getNode('user1')).toBeNull();
        expect(createLearningRepository(db).getNode('seed1')?.title).toBe('Стартовая тема');

        seedFiles = [path.join(tmp, 'missing-seed.js')];
        const missing: any = await ipc.invoke(LEARNING_CHANNELS.restoreSeed);
        expect(missing).toMatchObject({ ok: false, error: 'no_seed' });
        expect(createLearningRepository(db).getNode('seed1')).not.toBeNull();
    });
});
