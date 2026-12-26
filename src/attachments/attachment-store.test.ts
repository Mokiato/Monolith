// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
    AttachmentError,
    createAssetProtocolHandler,
    createAttachmentStore,
    ensureAttachmentSchema,
} from './attachment-store';

// Валидный PNG 1x1 (68 байт).
const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nH0AAAAASUVORK5CYII=',
    'base64'
);
const SHA = crypto.createHash('sha256').update(PNG).digest('hex');

function createTestDb() {
    const raw = new DatabaseSync(':memory:');
    raw.exec('PRAGMA foreign_keys = ON');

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
            raw.exec('BEGIN');
            try {
                const result = fn();
                raw.exec('COMMIT');
                return result;
            } catch (err) {
                raw.exec('ROLLBACK');
                throw err;
            }
        },
    };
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

function captureError(fn: () => unknown): AttachmentError {
    try {
        fn();
    } catch (err) {
        return err as AttachmentError;
    }
    throw new Error('Ожидалась ошибка');
}

let tmp: string;
let uploads: string;
let db: ReturnType<typeof createTestDb>;

beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-attachments-'));
    uploads = path.join(tmp, 'uploads');
    db = createTestDb();
});

afterEach(() => {
    db.raw.close();
    fs.rmSync(tmp, { recursive: true, force: true });
});

describe('attachment schema migration', () => {
    it('идемпотентно создаёт таблицы и индексы, не затрагивая существующие данные', () => {
        db.run('CREATE TABLE notes (id TEXT PRIMARY KEY, title TEXT)');
        db.run('INSERT INTO notes (id, title) VALUES (?, ?)', ['n1', 'Заметка']);

        ensureAttachmentSchema(db);
        ensureAttachmentSchema(db);

        const tables = db
            .all("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'attachment%' ORDER BY name")
            .map((row: any) => row.name);
        expect(tables).toEqual(['attachment_refs', 'attachments']);

        const indexes = db
            .all("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_attachment%' ORDER BY name")
            .map((row: any) => row.name);
        expect(indexes).toEqual(['idx_attachment_refs_owner', 'idx_attachments_sha']);

        expect(db.get('SELECT title FROM notes WHERE id = ?', ['n1'])).toEqual({ title: 'Заметка' });
    });
});

describe('attachment store saving', () => {
    beforeEach(() => ensureAttachmentSchema(db));

    it('сохраняет изображение файлом, метаданные — в SQLite, MIME определяет по содержимому', () => {
        const store = createAttachmentStore({ db, uploadsDir: uploads, maxImageBytes: 1024 * 1024 });
        const source = path.join(tmp, 'upload.bin');
        fs.writeFileSync(source, PNG);

        const att = store.importFile(source, { originalName: 'C:\\secret\\photo.jpg' });

        expect(att.id).toMatch(/^att-[a-f0-9]{32}$/);
        expect(att.mime).toBe('image/png');
        expect(att.size).toBe(PNG.length);
        expect(att.sha256).toBe(SHA);
        expect(att.originalName).toBe('photo.jpg');
        expect(att.url).toBe(`monolith-asset://${att.id}`);
        expect(att.deduplicated).toBe(false);
        expect(att.storageKey).toMatch(/^attachments\/[a-f0-9]{2}\/[a-f0-9]{64}\.png$/);
        expect(path.isAbsolute(att.storageKey)).toBe(false);
        expect(JSON.stringify(att)).not.toContain(PNG.toString('base64'));

        const storedPath = path.join(uploads, ...att.storageKey.split('/'));
        expect(fs.readFileSync(storedPath).equals(PNG)).toBe(true);
        expect(storedPath.startsWith(path.resolve(uploads) + path.sep)).toBe(true);

        const row = db.get('SELECT * FROM attachments WHERE id = ?', [att.id]) as any;
        expect(row).toMatchObject({
            id: att.id,
            storage_key: att.storageKey,
            mime: 'image/png',
            size: PNG.length,
            sha256: SHA,
            original_name: 'photo.jpg',
        });
        expect(Object.values(row)).not.toContain(storedPath);
        expect(listFiles(uploads)).toEqual([att.storageKey]);
    });

    it('дедуплицирует одинаковые файлы по sha256 и переиспользует одну запись', () => {
        const store = createAttachmentStore({ db, uploadsDir: uploads });

        const first = store.importBuffer(PNG, { originalName: 'first.png' });
        const second = store.importBuffer(PNG, { originalName: 'second.png' });

        expect(second.id).toBe(first.id);
        expect(second.storageKey).toBe(first.storageKey);
        expect(second.deduplicated).toBe(true);
        expect(db.get('SELECT COUNT(*) AS count FROM attachments')!.count).toBe(1);
        expect(listFiles(uploads)).toEqual([first.storageKey]);
    });

    it('учитывает ссылки владельцев и находит неиспользуемые вложения', () => {
        const store = createAttachmentStore({ db, uploadsDir: uploads });
        const att = store.importBuffer(PNG, { originalName: 'shared.png' });

        expect(store.listUnreferencedAttachments().map((item: any) => item.id)).toEqual([att.id]);

        const ref1 = { ownerType: 'learning_chapter', ownerId: 'L4:c1', field: 'content' };
        const ref2 = { ownerType: 'note', ownerId: 'n1', field: 'cover' };

        expect(store.addReference(att.id, ref1)).toBe(1);
        expect(store.addReference(att.id, ref1)).toBe(1);
        expect(store.addReference(att.id, ref2)).toBe(2);
        expect(store.getAttachment(att.id)!.refCount).toBe(2);
        expect(store.listUnreferencedAttachments()).toEqual([]);

        expect(store.removeReference(att.id, ref1)).toBe(1);
        expect(store.getAttachment(att.id)!.refCount).toBe(1);
        expect(store.removeReference(att.id, ref2)).toBe(0);
        expect(store.listUnreferencedAttachments().map((item: any) => item.id)).toEqual([att.id]);

        const err = captureError(() =>
            store.addReference(`att-${'0'.repeat(32)}`, { ownerType: 'note', ownerId: 'n1' })
        );
        expect(err).toBeInstanceOf(AttachmentError);
        expect(err.code).toBe('not_found');
    });
});

describe('attachment store validation', () => {
    beforeEach(() => ensureAttachmentSchema(db));

    it('отклоняет повреждённый файл, не оставляя запись и временные файлы', () => {
        const store = createAttachmentStore({ db, uploadsDir: uploads });

        const pngErr = captureError(() => store.importBuffer(PNG.subarray(0, 30), { originalName: 'broken.png' }));
        expect(pngErr).toBeInstanceOf(AttachmentError);
        expect(pngErr.code).toBe('corrupted_image');

        const jpegErr = captureError(() =>
            store.importBuffer(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), { originalName: 'broken.jpg' })
        );
        expect(jpegErr.code).toBe('corrupted_image');

        expect(db.get('SELECT COUNT(*) AS count FROM attachments')!.count).toBe(0);
        expect(listFiles(uploads)).toEqual([]);
    });

    it('отклоняет неверный MIME-тип, даже если расширение выглядит как изображение', () => {
        const store = createAttachmentStore({ db, uploadsDir: uploads });

        for (const payload of [
            Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
            Buffer.from('это не картинка'),
        ]) {
            const err = captureError(() => store.importBuffer(payload, { originalName: 'fake.png' }));
            expect(err).toBeInstanceOf(AttachmentError);
            expect(err.code).toBe('unsupported_mime');
        }

        expect(db.get('SELECT COUNT(*) AS count FROM attachments')!.count).toBe(0);
        expect(listFiles(uploads)).toEqual([]);
    });

    it('проверяет лимиты размера и пустой файл с понятными кодами ошибок', () => {
        const store = createAttachmentStore({ db, uploadsDir: uploads, maxImageBytes: 10, maxFileBytes: 12 });

        expect(captureError(() => store.importBuffer(Buffer.alloc(0))).code).toBe('empty_file');
        expect(captureError(() => store.importBuffer(PNG)).code).toBe('too_large');
        expect(captureError(() => store.importBuffer(Buffer.from('слишком длинный текст'), { allowNonImage: true })).code).toBe(
            'too_large'
        );
        expect(listFiles(uploads)).toEqual([]);
    });

    it('принимает не-изображения только явно и определяет их MIME по сигнатуре', () => {
        const store = createAttachmentStore({ db, uploadsDir: uploads });
        const pdf = Buffer.from('%PDF-1.7\nfake content');
        const text = Buffer.from('обычный текст');

        expect(captureError(() => store.importBuffer(pdf, { originalName: 'doc.pdf' })).code).toBe('unsupported_mime');

        const pdfAtt = store.importBuffer(pdf, { originalName: 'doc.txt', allowNonImage: true });
        expect(pdfAtt.mime).toBe('application/pdf');
        expect(pdfAtt.storageKey.endsWith('.pdf')).toBe(true);

        const textAtt = store.importBuffer(text, { originalName: '../../secret.txt', allowNonImage: true });
        expect(textAtt.mime).toBe('application/octet-stream');
        expect(textAtt.originalName).toBe('secret.txt');
        expect(textAtt.storageKey.endsWith('.txt')).toBe(true);
    });
});

describe('monolith-asset protocol', () => {
    beforeEach(() => ensureAttachmentSchema(db));

    it('отдаёт изображение по ID без абсолютного пути и поддерживает HEAD', async () => {
        const store = createAttachmentStore({ db, uploadsDir: uploads });
        const att = store.importBuffer(PNG, { originalName: 'pic.png' });
        const handler = createAssetProtocolHandler(store);

        const res = await handler(new Request(att.url));
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('image/png');
        expect(res.headers.get('x-content-type-options')).toBe('nosniff');
        expect(res.headers.get('cache-control')).toContain('private');
        expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true);

        const head = await handler(new Request(att.url, { method: 'HEAD' }));
        expect(head.status).toBe(200);
        expect(head.headers.get('content-length')).toBe(String(PNG.length));
        expect(await head.text()).toBe('');

        // Chromium для standard-схемы может нормализовать URL с завершающим слешем.
        expect((await handler(new Request(`${att.url}/`))).status).toBe(200);

        const post = await handler(new Request(att.url, { method: 'POST' }));
        expect(post.status).toBe(405);

        const dataUrl = store.readAsDataUrl(att.url);
        expect(dataUrl).toEqual({
            mime: 'image/png',
            dataUrl: `data:image/png;base64,${PNG.toString('base64')}`,
        });
        expect(store.readAsDataUrl('monolith-asset://att-00000000000000000000000000000000')).toBeNull();
    });

    it('отклоняет неизвестные ID, произвольные пути, query/fragment и чужие схемы', async () => {
        const store = createAttachmentStore({ db, uploadsDir: uploads });
        const att = store.importBuffer(PNG, { originalName: 'pic.png' });
        const handler = createAssetProtocolHandler(store);
        const storedPath = path.join(uploads, ...att.storageKey.split('/'));

        const badUrls = [
            `${att.url}/../../secret`,
            `${att.url}?download=1`,
            `${att.url}#x`,
            `monolith-asset://../etc/passwd`,
            `monolith-asset://${encodeURIComponent('../' + att.id)}`,
            `file://${storedPath}`,
            `https://example.com/image.png`,
        ];

        for (const url of badUrls) {
            expect(store.parseAssetUrl(url)).toBeNull();
            const res = await handler(new Request(url));
            expect(res.status).toBe(404);
            expect(await res.text()).not.toContain('base64');
        }

        expect((await handler({ url: 'not-a-url', method: 'GET' } as any)).status).toBe(404);

        // Синтаксически корректный, но несуществующий ID не раскрывает файл.
        const unknown = `monolith-asset://att-${'0'.repeat(32)}`;
        expect(store.parseAssetUrl(unknown)).toBe(`att-${'0'.repeat(32)}`);
        expect((await handler(new Request(unknown))).status).toBe(404);
    });

    it('не отдаёт non-image вложения и повреждённый/отсутствующий файл', async () => {
        const store = createAttachmentStore({ db, uploadsDir: uploads });
        const pdfUrl = store.importBuffer(Buffer.from('%PDF-1.7 test'), {
            originalName: 'doc.pdf',
            allowNonImage: true,
        }).url;
        const handler = createAssetProtocolHandler(store);
        expect((await handler(new Request(pdfUrl))).status).toBe(404);

        const img = store.importBuffer(PNG, { originalName: 'pic.png' });
        const storedPath = path.join(uploads, ...img.storageKey.split('/'));

        // Имитируем повреждение на диске: размер не совпадает с метаданными.
        fs.writeFileSync(storedPath, PNG.subarray(0, 10));
        expect((await handler(new Request(img.url))).status).toBe(404);
        expect(store.readAsDataUrl(img.url)).toBeNull();

        fs.rmSync(storedPath);
        expect((await handler(new Request(img.url))).status).toBe(404);
    });

    it('не выпускает за пределы uploads даже при некорректном storage_key в БД', async () => {
        const store = createAttachmentStore({ db, uploadsDir: uploads });
        const id = `att-${'f'.repeat(32)}`;
        db.run(
            `INSERT INTO attachments (id, storage_key, mime, size, sha256, original_name)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [id, '../escape.png', 'image/png', PNG.length, SHA, 'escape.png']
        );
        const outside = path.join(tmp, 'escape.png');
        fs.writeFileSync(outside, PNG);

        const handler = createAssetProtocolHandler(store);
        const url = `monolith-asset://${id}`;
        expect(store.resolveStoragePath('../escape.png')).toBeNull();
        expect(store.resolveProtocolUrl(url)).toBeNull();
        expect((await handler(new Request(url))).status).toBe(404);
    });
});
