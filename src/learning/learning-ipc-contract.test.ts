// @vitest-environment node
import { beforeEach, describe, expect, it } from 'vitest';
import { LEARNING_CHANNELS, registerLearningIpc } from './learning-ipc';

function createFakeIpcMain() {
    const handlers = new Map<string, (event: unknown, payload?: unknown) => unknown>();
    return {
        handle(channel: string, fn: (event: unknown, payload?: unknown) => unknown) {
            handlers.set(channel, fn);
        },
        async invoke(channel: string, payload?: unknown) {
            const fn = handlers.get(channel);
            if (!fn) throw new Error(`no handler: ${channel}`);
            return await fn({ sender: {} }, payload);
        },
    };
}

let ipc: ReturnType<typeof createFakeIpcMain>;
let migrationState: any;
let transfer: any;

beforeEach(() => {
    ipc = createFakeIpcMain();
    migrationState = {
        state: 'completed',
        result: { status: 'migrated' },
        updatedAt: '2026-12-20T10:00:00.000Z',
    };
    transfer = {
        exportLearnNowJsonFile: async () => ({}),
        importLearnNowJsonFile: async () => ({}),
        exportPortableBundleFile: async () => ({}),
        importPortableBundleFile: async () => ({}),
        restoreSeedSet: async () => ({}),
    };

    registerLearningIpc({
        ipcMain: ipc as any,
        getDb: () => ({}) as any,
        getAttachmentStore: () => ({ importBuffer: async () => ({}) }) as any,
        getMainWindow: () => ({}),
        showOpenDialog: async () => ({ canceled: false, filePaths: ['/tmp/input'] }),
        showSaveDialog: async () => ({ canceled: false, filePath: '/tmp/output' }),
        showMessageBox: async () => ({ response: 1 }),
        getSeedFiles: () => ['/tmp/seed.json'],
        waitReady: async () => {},
        getMigrationStatus: () => migrationState,
        retryMigration: async () => {
            migrationState = { ...migrationState, updatedAt: '2026-12-20T10:05:00.000Z' };
        },
        logError: () => {},
        transfer,
    });
});

describe('learning IPC: контракт ok', () => {
    it('migrationStatus и retryMigration всегда содержат ok: true', async () => {
        const status = await ipc.invoke(LEARNING_CHANNELS.migrationStatus);
        expect(status).toEqual({
            ok: true,
            state: 'completed',
            result: { status: 'migrated' },
            updatedAt: '2026-12-20T10:00:00.000Z',
        });

        const retried = await ipc.invoke(LEARNING_CHANNELS.retryMigration);
        expect(retried).toMatchObject({ ok: true, updatedAt: '2026-12-20T10:05:00.000Z' });
    });

    it('не перезаписывает ok: false результатом экспорта/импорта/восстановления', async () => {
        const failure = { ok: false, error: 'x', message: 'domain error' };

        transfer.exportLearnNowJsonFile = async () => failure;
        expect(await ipc.invoke(LEARNING_CHANNELS.exportJson)).toEqual(failure);

        transfer.importLearnNowJsonFile = async () => failure;
        expect(await ipc.invoke(LEARNING_CHANNELS.importJson)).toEqual(failure);

        transfer.exportPortableBundleFile = async () => failure;
        expect(await ipc.invoke(LEARNING_CHANNELS.exportBundle)).toEqual(failure);

        transfer.importPortableBundleFile = async () => failure;
        expect(await ipc.invoke(LEARNING_CHANNELS.importBundle)).toEqual(failure);

        transfer.restoreSeedSet = async () => failure;
        expect(await ipc.invoke(LEARNING_CHANNELS.restoreSeed)).toEqual(failure);
    });

    it('успешный импорт сохраняет ok: true и данные результата', async () => {
        transfer.importLearnNowJsonFile = async () => ({
            canceled: false,
            counts: { nodes: 1, links: 0, chapters: 1, attachments: 0 },
        });

        const result = await ipc.invoke(LEARNING_CHANNELS.importJson);
        expect(result).toMatchObject({
            ok: true,
            canceled: false,
            counts: { nodes: 1 },
        });
    });
});
