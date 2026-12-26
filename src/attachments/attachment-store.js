'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ASSET_SCHEME = 'monolith-asset';
const ASSET_ID_RE = /^att-[a-f0-9]{32}$/;
const DEFAULT_MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024;

class AttachmentError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'AttachmentError';
        this.code = code;
    }
}

function ensureAttachmentSchema(db) {
    if (!db || typeof db.run !== 'function' || typeof db.transaction !== 'function') {
        throw new Error('attachment schema requires a database adapter');
    }

    db.transaction(() => {
        db.run(`
            CREATE TABLE IF NOT EXISTS attachments (
                id TEXT PRIMARY KEY,
                storage_key TEXT NOT NULL UNIQUE,
                mime TEXT NOT NULL,
                size INTEGER NOT NULL CHECK (size > 0),
                sha256 TEXT NOT NULL UNIQUE,
                original_name TEXT,
                created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
            )
        `);
        db.run(`
            CREATE TABLE IF NOT EXISTS attachment_refs (
                attachment_id TEXT NOT NULL,
                owner_type TEXT NOT NULL,
                owner_id TEXT NOT NULL,
                field TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
                PRIMARY KEY (attachment_id, owner_type, owner_id, field),
                FOREIGN KEY(attachment_id) REFERENCES attachments(id) ON DELETE CASCADE
            )
        `);
        db.run('CREATE INDEX IF NOT EXISTS idx_attachment_refs_owner ON attachment_refs(owner_type, owner_id)');
        db.run('CREATE INDEX IF NOT EXISTS idx_attachments_sha ON attachments(sha256)');
    });
}

function startsWith(buffer, bytes) {
    if (buffer.length < bytes.length) return false;
    for (let i = 0; i < bytes.length; i++) {
        if (buffer[i] !== bytes[i]) return false;
    }
    return true;
}

function ascii(buffer, start, end) {
    return buffer.toString('ascii', start, end);
}

function inspectImage(buffer) {
    if (startsWith(buffer, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
        if (
            buffer.length < 45 ||
            buffer.readUInt32BE(8) !== 13 ||
            ascii(buffer, 12, 16) !== 'IHDR' ||
            buffer.readUInt32BE(16) === 0 ||
            buffer.readUInt32BE(20) === 0 ||
            buffer.readUInt32BE(buffer.length - 12) !== 0 ||
            ascii(buffer, buffer.length - 8, buffer.length - 4) !== 'IEND'
        ) {
            return { corrupted: true };
        }
        return { mime: 'image/png', ext: '.png' };
    }

    if (startsWith(buffer, Buffer.from([0xff, 0xd8, 0xff]))) {
        if (buffer.length < 4 || buffer[buffer.length - 2] !== 0xff || buffer[buffer.length - 1] !== 0xd9) {
            return { corrupted: true };
        }
        return { mime: 'image/jpeg', ext: '.jpg' };
    }

    if (startsWith(buffer, Buffer.from('GIF87a', 'ascii')) || startsWith(buffer, Buffer.from('GIF89a', 'ascii'))) {
        if (buffer.length < 14 || buffer[buffer.length - 1] !== 0x3b) return { corrupted: true };
        return { mime: 'image/gif', ext: '.gif' };
    }

    if (startsWith(buffer, Buffer.from('RIFF', 'ascii')) && ascii(buffer, 8, 12) === 'WEBP') {
        if (buffer.length < 12 || buffer.readUInt32LE(4) !== buffer.length - 8) return { corrupted: true };
        return { mime: 'image/webp', ext: '.webp' };
    }

    return null;
}

function inspectGenericFile(buffer) {
    if (startsWith(buffer, Buffer.from('%PDF-', 'ascii'))) return { mime: 'application/pdf', ext: '.pdf' };
    if (startsWith(buffer, Buffer.from([0x50, 0x4b, 0x03, 0x04]))) return { mime: 'application/zip', ext: '.zip' };
    if (startsWith(buffer, Buffer.from([0x1f, 0x8b]))) return { mime: 'application/gzip', ext: '.gz' };
    return null;
}

function sanitizeOriginalName(value) {
    if (value === undefined || value === null) return null;
    const base = String(value).split(/[\\/]/).pop() || '';
    const name = Array.from(base)
        .filter((ch) => {
            const code = ch.charCodeAt(0);
            return code >= 32 && code !== 127;
        })
        .join('')
        .trim();
    return name ? name.slice(0, 255) : null;
}

function safeExtension(name) {
    const ext = path.extname(name || '').toLowerCase();
    return /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : '.bin';
}

function createAttachmentStore(options) {
    const db = options && options.db;
    const uploadsDir = options && options.uploadsDir;
    const maxImageBytes = Number(options && options.maxImageBytes) || DEFAULT_MAX_IMAGE_BYTES;
    const maxFileBytes = Number(options && options.maxFileBytes) || DEFAULT_MAX_FILE_BYTES;

    if (!db || typeof db.get !== 'function' || typeof db.all !== 'function' || typeof db.run !== 'function') {
        throw new Error('attachment store requires a database adapter');
    }
    if (!uploadsDir) throw new Error('attachment store requires uploadsDir');

    const root = path.resolve(String(uploadsDir));
    fs.mkdirSync(root, { recursive: true });

    function resolveStoragePath(storageKey) {
        const key = String(storageKey || '');
        if (!key || key.includes('\\') || key.includes('\u0000')) return null;

        const segments = key.split('/');
        if (segments.some((part) => !part || part === '.' || part === '..' || !/^[a-z0-9._-]+$/i.test(part))) {
            return null;
        }

        const absolute = path.resolve(root, ...segments);
        if (absolute !== root && !absolute.startsWith(root + path.sep)) return null;
        return absolute;
    }

    function mapRow(row, deduplicated) {
        if (!row) return null;
        return {
            id: row.id,
            storageKey: row.storage_key,
            mime: row.mime,
            size: row.size,
            sha256: row.sha256,
            originalName: row.original_name || null,
            createdAt: row.created_at,
            url: `${ASSET_SCHEME}://${row.id}`,
            refCount: row.ref_count === undefined ? undefined : Number(row.ref_count),
            deduplicated: !!deduplicated,
        };
    }

    function selectRow(id) {
        return db.get(
            `SELECT a.*,
                (SELECT COUNT(*) FROM attachment_refs r WHERE r.attachment_id = a.id) AS ref_count
             FROM attachments a WHERE a.id = ?`,
            [String(id)]
        );
    }

    function getAttachment(id) {
        return mapRow(selectRow(id));
    }

    function parseAssetUrl(value) {
        let url;
        try {
            url = new URL(String(value || ''));
        } catch (_) {
            return null;
        }

        if (url.protocol !== ASSET_SCHEME + ':') return null;
        if (url.username || url.password || url.port || url.search || url.hash) return null;
        if (url.pathname !== '' && url.pathname !== '/') return null;

        const id = url.hostname.toLowerCase();
        return ASSET_ID_RE.test(id) ? id : null;
    }

    function resolveProtocolUrl(value) {
        const id = parseAssetUrl(value);
        if (!id) return null;

        const row = selectRow(id);
        if (!row) return null;

        const filePath = resolveStoragePath(row.storage_key);
        if (!filePath) return null;

        try {
            const stat = fs.statSync(filePath);
            if (!stat.isFile() || stat.size !== row.size) return null;
        } catch (_) {
            return null;
        }

        return {
            id: row.id,
            filePath,
            mime: row.mime,
            size: row.size,
            originalName: row.original_name || null,
        };
    }

    function readAsDataUrl(value) {
        const raw = String(value || '');
        const id = raw.startsWith(ASSET_SCHEME + ':') ? parseAssetUrl(raw) : ASSET_ID_RE.test(raw) ? raw : null;
        if (!id) return null;

        const row = selectRow(id);
        if (!row) return null;

        const filePath = resolveStoragePath(row.storage_key);
        if (!filePath) return null;

        try {
            const stat = fs.statSync(filePath);
            if (!stat.isFile() || stat.size !== row.size) return null;
            return {
                mime: row.mime,
                dataUrl: `data:${row.mime};base64,${fs.readFileSync(filePath).toString('base64')}`,
            };
        } catch (_) {
            return null;
        }
    }

    function normalizeReference(reference) {
        if (!reference) return null;
        const ownerType = String(reference.ownerType || '').trim();
        const ownerId = String(reference.ownerId || '').trim();
        if (!ownerType || !ownerId) {
            throw new AttachmentError('invalid_reference', 'Для ссылки на вложение нужны ownerType и ownerId');
        }
        return {
            ownerType,
            ownerId,
            field: String(reference.field || '').trim(),
        };
    }

    function addReference(attachmentId, reference) {
        const id = String(attachmentId || '');
        if (!ASSET_ID_RE.test(id) || !selectRow(id)) {
            throw new AttachmentError('not_found', 'Вложение не найдено');
        }

        const ref = normalizeReference(reference);
        if (!ref) throw new AttachmentError('invalid_reference', 'Ссылка на вложение не указана');

        db.run(
            `INSERT OR IGNORE INTO attachment_refs (attachment_id, owner_type, owner_id, field)
             VALUES (?, ?, ?, ?)`,
            [id, ref.ownerType, ref.ownerId, ref.field]
        );

        return Number(db.get('SELECT COUNT(*) AS count FROM attachment_refs WHERE attachment_id = ?', [id]).count);
    }

    function removeReference(attachmentId, reference) {
        const id = String(attachmentId || '');
        const ref = normalizeReference(reference);
        if (!ref) return 0;

        db.run(
            `DELETE FROM attachment_refs
             WHERE attachment_id = ? AND owner_type = ? AND owner_id = ? AND field = ?`,
            [id, ref.ownerType, ref.ownerId, ref.field]
        );

        const row = db.get('SELECT COUNT(*) AS count FROM attachment_refs WHERE attachment_id = ?', [id]);
        return row ? Number(row.count) : 0;
    }

    function listUnreferencedAttachments(olderThan) {
        const params = [];
        let sql = `
            SELECT a.*, 0 AS ref_count
            FROM attachments a
            WHERE NOT EXISTS (SELECT 1 FROM attachment_refs r WHERE r.attachment_id = a.id)
        `;
        if (olderThan) {
            sql += ' AND a.created_at < ?';
            params.push(String(olderThan));
        }
        sql += ' ORDER BY a.created_at, a.id';
        return db.all(sql, params).map((row) => mapRow(row));
    }

    function fileMatches(filePath, sha256, size) {
        try {
            const stat = fs.statSync(filePath);
            if (!stat.isFile() || stat.size !== size) return false;
            const hash = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
            return hash === sha256;
        } catch (_) {
            return false;
        }
    }

    function writeTempFile(buffer, directory) {
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        const tempPath = path.join(
            directory,
            `.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`
        );
        const fd = fs.openSync(tempPath, 'wx', 0o600);
        try {
            fs.writeFileSync(fd, buffer);
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        return tempPath;
    }

    function importBuffer(input, importOptions) {
        const opts = importOptions || {};
        const allowNonImage = opts.allowNonImage === true;
        const limit = allowNonImage ? maxFileBytes : maxImageBytes;
        const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input || []);

        if (!buffer.length) {
            throw new AttachmentError('empty_file', 'Файл пуст');
        }
        if (buffer.length > limit) {
            throw new AttachmentError(
                'too_large',
                `Файл больше допустимого размера ${Math.round(limit / 1024 / 1024)} МБ`
            );
        }

        const originalName = sanitizeOriginalName(opts.originalName);
        const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
        const finalDir = path.join(root, 'attachments', sha256.slice(0, 2));
        const tempPath = writeTempFile(buffer, finalDir);

        try {
            const image = inspectImage(buffer);
            if (image && image.corrupted) {
                throw new AttachmentError('corrupted_image', 'Файл повреждён или имеет неполный формат изображения');
            }
            if (!image && !allowNonImage) {
                throw new AttachmentError(
                    'unsupported_mime',
                    'Поддерживаются только изображения PNG, JPEG, GIF и WebP'
                );
            }

            const generic = image ? null : inspectGenericFile(buffer);
            const mime = image ? image.mime : generic ? generic.mime : 'application/octet-stream';
            const ext = image ? image.ext : generic ? generic.ext : safeExtension(originalName);
            const storageKey = path.posix.join('attachments', sha256.slice(0, 2), sha256 + ext);
            const finalPath = resolveStoragePath(storageKey);
            if (!finalPath) throw new AttachmentError('storage_invalid', 'Некорректный ключ хранения вложения');

            const existing = db.get('SELECT * FROM attachments WHERE sha256 = ?', [sha256]);
            const reference = normalizeReference(opts.reference);

            if (existing) {
                const existingPath = resolveStoragePath(existing.storage_key);
                if (!existingPath) throw new AttachmentError('storage_invalid', 'Некорректный путь существующего вложения');

                if (fileMatches(existingPath, sha256, buffer.length)) {
                    fs.rmSync(tempPath, { force: true });
                } else {
                    fs.mkdirSync(path.dirname(existingPath), { recursive: true, mode: 0o700 });
                    fs.renameSync(tempPath, existingPath);
                }

                if (reference) addReference(existing.id, reference);
                return mapRow(selectRow(existing.id), true);
            }

            fs.mkdirSync(path.dirname(finalPath), { recursive: true, mode: 0o700 });
            fs.renameSync(tempPath, finalPath);

            try {
                db.transaction(() => {
                    db.run(
                        `INSERT INTO attachments (id, storage_key, mime, size, sha256, original_name)
                         VALUES (?, ?, ?, ?, ?, ?)`,
                        [
                            `att-${crypto.randomBytes(16).toString('hex')}`,
                            storageKey,
                            mime,
                            buffer.length,
                            sha256,
                            originalName,
                        ]
                    );
                    if (reference) {
                        const inserted = db.get('SELECT id FROM attachments WHERE sha256 = ?', [sha256]);
                        addReference(inserted.id, reference);
                    }
                });
            } catch (err) {
                // При гонке с другой записью строка могла уже появиться — не удаляем её файл.
                if (!db.get('SELECT id FROM attachments WHERE sha256 = ?', [sha256])) {
                    fs.rmSync(finalPath, { force: true });
                }
                throw err;
            }

            return mapRow(selectRow(db.get('SELECT id FROM attachments WHERE sha256 = ?', [sha256]).id), false);
        } finally {
            fs.rmSync(tempPath, { force: true });
        }
    }

    function importFile(filePath, importOptions) {
        const opts = importOptions || {};
        const absolute = path.resolve(String(filePath || ''));
        let stat;
        try {
            stat = fs.statSync(absolute);
        } catch (_) {
            throw new AttachmentError('read_failed', 'Не удалось прочитать выбранный файл');
        }
        if (!stat.isFile()) throw new AttachmentError('read_failed', 'Выбранный путь не является файлом');

        const limit = opts.allowNonImage === true ? maxFileBytes : maxImageBytes;
        if (stat.size > limit) {
            throw new AttachmentError(
                'too_large',
                `Файл больше допустимого размера ${Math.round(limit / 1024 / 1024)} МБ`
            );
        }

        let buffer;
        try {
            buffer = fs.readFileSync(absolute);
        } catch (_) {
            throw new AttachmentError('read_failed', 'Не удалось прочитать выбранный файл');
        }

        return importBuffer(buffer, {
            ...opts,
            originalName: opts.originalName || path.basename(absolute),
        });
    }

    return {
        importFile,
        importBuffer,
        getAttachment,
        parseAssetUrl,
        resolveProtocolUrl,
        readAsDataUrl,
        addReference,
        removeReference,
        listUnreferencedAttachments,
        resolveStoragePath,
    };
}

function createAssetProtocolHandler(store) {
    const notFound = () =>
        new Response('Not found', {
            status: 404,
            headers: {
                'Content-Type': 'text/plain; charset=utf-8',
                'X-Content-Type-Options': 'nosniff',
            },
        });

    return async (request) => {
        if (!store || !request) return notFound();

        const method = String(request.method || 'GET').toUpperCase();
        if (method !== 'GET' && method !== 'HEAD') {
            return new Response(null, {
                status: 405,
                headers: { Allow: 'GET, HEAD', 'X-Content-Type-Options': 'nosniff' },
            });
        }

        const resolved = store.resolveProtocolUrl(request.url);
        // Через protocol отдаются только изображения. Прочие вложения не
        // должны открываться как документ/страница в web-контуре.
        if (!resolved || !/^image\/(png|jpeg|gif|webp)$/.test(resolved.mime)) return notFound();

        let bytes;
        try {
            bytes = fs.readFileSync(resolved.filePath);
        } catch (_) {
            return notFound();
        }
        if (bytes.length !== resolved.size) return notFound();

        return new Response(method === 'HEAD' ? null : bytes, {
            status: 200,
            headers: {
                'Content-Type': resolved.mime,
                'Content-Length': String(resolved.size),
                'Cache-Control': 'private, max-age=31536000, immutable',
                'X-Content-Type-Options': 'nosniff',
                'Cross-Origin-Resource-Policy': 'same-origin',
            },
        });
    };
}

module.exports = {
    ASSET_SCHEME,
    ASSET_ID_RE,
    AttachmentError,
    ensureAttachmentSchema,
    createAttachmentStore,
    createAssetProtocolHandler,
    inspectImage,
};
