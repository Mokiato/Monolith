'use strict';

// IPC-слой модуля обучения.
// Модуль не зависит от Electron: main-процесс передаёт ipcMain, dialog-функцию и
// геттеры БД/хранилища вложений. Renderer не получает пути файлов, ipcRenderer или fs.

const crypto = require('crypto');
const path = require('path');
const { createLearningRepository } = require('../db/learning-repository');
const { AttachmentError } = require('../attachments/attachment-store');
const {
    exportLearnNowJsonFile,
    exportPortableBundleFile,
    importLearnNowJsonFile,
    importPortableBundleFile,
    restoreSeedSet,
} = require('./learning-transfer');

const LEARNING_CHANNELS = Object.freeze({
    migrationStatus: 'learning-migration-status',
    retryMigration: 'learning-migration-retry',
    graphSummary: 'learning-get-graph-summary',
    getTopic: 'learning-get-topic',
    createTopic: 'learning-create-topic',
    updateTopic: 'learning-update-topic',
    deleteTopic: 'learning-delete-topic',
    createLink: 'learning-create-link',
    deleteLink: 'learning-delete-link',
    getEntityLinks: 'learning-get-entity-links',
    getLinkTargets: 'learning-get-link-targets',
    createEntityLink: 'learning-create-entity-link',
    deleteEntityLink: 'learning-delete-entity-link',
    createChapter: 'learning-create-chapter',
    updateChapter: 'learning-update-chapter',
    deleteChapter: 'learning-delete-chapter',
    setChapterDone: 'learning-set-chapter-done',
    addImage: 'learning-add-image',
    downloadImage: 'learning-download-image',
    exportJson: 'learning-export-json',
    importJson: 'learning-import-json',
    exportBundle: 'learning-export-bundle',
    importBundle: 'learning-import-bundle',
    restoreSeed: 'learning-restore-seed',
    openDataFolder: 'learning-open-data-folder',
});

const LEARNING_IPC_LIMITS = Object.freeze({
    MAX_ID_LENGTH: 128,
    MAX_TITLE_LENGTH: 500,
    MAX_SUBTITLE_LENGTH: 500,
    MAX_ICON_LENGTH: 100,
    MAX_ICON_COLOR_LENGTH: 64,
    MAX_CONTENT_LENGTH: 1_000_000,
    MAX_COORDINATE: 10_000_000,
    MAX_ORDER: 1_000_000_000,
    MAX_LINK_TYPE_LENGTH: 256,
});

const CHAPTER_OWNER_TYPE = 'learning_chapter';
const CHAPTER_OWNER_FIELD = 'content';
const ASSET_URL_RE = /monolith-asset:\/\/(att-[a-f0-9]{32})/gi;

const EXTERNAL_IMAGE_URL_MAX_LENGTH = 4096;
const EXTERNAL_IMAGE_MAX_REDIRECTS = 3;
const EXTERNAL_IMAGE_TIMEOUT_MS = 15000;
const DEFAULT_MAX_EXTERNAL_IMAGE_BYTES = 20 * 1024 * 1024;
const EXTERNAL_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp']);

const TOPIC_KEYS = new Set(['title', 'subtitle', 'icon', 'iconColor', 'x', 'y', 'order']);
const CHAPTER_KEYS = new Set(['title', 'content', 'done', 'order']);

// Внешние изображения: только явный HTTPS-запрос из main-процесса.
// Renderer не ходит в сеть и не получает файловых путей.
function isPublicIPv4(host) {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (!m) return false;
    const [a, b, c, d] = m.slice(1).map(Number);
    if ([a, b, c, d].some((n) => n < 0 || n > 255)) return false;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
    if (a === 192 && b === 168) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    if (a === 198 && b === 51 && c === 100) return false;
    if (a === 203 && b === 0 && c === 113) return false;
    return true;
}

function hasUnsafeUrlChars(value) {
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code <= 0x20 || code === 0x7f) return true;
    }
    return false;
}

function parseSafeExternalImageUrl(raw) {
    if (typeof raw !== 'string') return null;
    const s = raw.trim();
    if (!s || s.length > EXTERNAL_IMAGE_URL_MAX_LENGTH) return null;
    if (hasUnsafeUrlChars(s)) return null;
    let url;
    try {
        url = new URL(s);
    } catch (_) {
        return null;
    }
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    if (url.port && url.port !== '443') return null;
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (!host || host.includes(':') || host.startsWith('[') || !host.includes('.')) return null;
    if (
        host === 'localhost' ||
        host.endsWith('.localhost') ||
        host.endsWith('.local') ||
        host.endsWith('.internal') ||
        host.endsWith('.lan') ||
        host.endsWith('.home.arpa')
    ) {
        return null;
    }
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host) && !isPublicIPv4(host)) return null;
    return url;
}

async function readLimitedResponseBody(response, maxBytes) {
    const body = response && response.body;
    if (body && typeof body.getReader === 'function') {
        const reader = body.getReader();
        const chunks = [];
        let total = 0;
        try {
            for (;;) {
                const part = await reader.read();
                if (!part || part.done) break;
                const value = Buffer.isBuffer(part.value) ? part.value : Buffer.from(part.value || []);
                total += value.length;
                if (total > maxBytes) {
                    try {
                        await reader.cancel();
                    } catch (_) {}
                    return null;
                }
                chunks.push(value);
            }
        } finally {
            try {
                reader.releaseLock();
            } catch (_) {}
        }
        return Buffer.concat(chunks, total);
    }
    const arrayBuffer = await response.arrayBuffer();
    if (!arrayBuffer || arrayBuffer.byteLength > maxBytes) return null;
    return Buffer.from(arrayBuffer);
}

async function cancelResponseBody(response) {
    try {
        if (response && response.body && typeof response.body.cancel === 'function') {
            await response.body.cancel();
        }
    } catch (_) {}
}

async function fetchExternalImage(fetchImpl, target, maxBytes, timeoutMs) {
    let url = target;
    for (let redirects = 0; redirects <= EXTERNAL_IMAGE_MAX_REDIRECTS; redirects += 1) {
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = controller
            ? setTimeout(() => {
                  try {
                      controller.abort();
                  } catch (_) {}
              }, timeoutMs)
            : null;
        try {
            const res = await fetchImpl(url.href, {
                method: 'GET',
                redirect: 'manual',
                credentials: 'omit',
                referrerPolicy: 'no-referrer',
                headers: {
                    Accept: 'image/png,image/jpeg,image/gif,image/webp;q=0.9,*/*;q=0.1',
                },
                signal: controller ? controller.signal : undefined,
            });
            if (!res || typeof res.status !== 'number') return { ok: false, error: 'network_error' };

            if (res.status >= 300 && res.status < 400) {
                const location =
                    res.headers && typeof res.headers.get === 'function'
                        ? res.headers.get('location')
                        : null;
                if (!location) {
                    await cancelResponseBody(res);
                    return { ok: false, error: 'unsafe_redirect' };
                }
                await cancelResponseBody(res);
                if (redirects >= EXTERNAL_IMAGE_MAX_REDIRECTS) {
                    return { ok: false, error: 'too_many_redirects' };
                }
                let nextUrl;
                try {
                    nextUrl = new URL(location, url.href);
                } catch (_) {
                    return { ok: false, error: 'unsafe_redirect' };
                }
                const next = parseSafeExternalImageUrl(nextUrl.href);
                if (!next) return { ok: false, error: 'unsafe_redirect' };
                url = next;
                continue;
            }

            if (res.status < 200 || res.status >= 300) {
                await cancelResponseBody(res);
                return { ok: false, error: 'http_error' };
            }

            const rawType =
                res.headers && typeof res.headers.get === 'function'
                    ? res.headers.get('content-type') || ''
                    : '';
            const contentType = String(rawType).split(';')[0].trim().toLowerCase();
            if (!EXTERNAL_IMAGE_TYPES.has(contentType)) {
                await cancelResponseBody(res);
                return { ok: false, error: 'unsupported_mime' };
            }

            const rawLength =
                res.headers && typeof res.headers.get === 'function'
                    ? res.headers.get('content-length')
                    : null;
            if (rawLength !== null && rawLength !== undefined) {
                const length = Number(rawLength);
                if (!Number.isFinite(length) || length < 0) {
                    await cancelResponseBody(res);
                    return { ok: false, error: 'invalid_response' };
                }
                if (length > maxBytes) {
                    await cancelResponseBody(res);
                    return { ok: false, error: 'too_large' };
                }
            }

            let buffer;
            try {
                buffer = await readLimitedResponseBody(res, maxBytes);
            } catch (err) {
                if (err && err.name === 'AbortError') return { ok: false, error: 'timeout' };
                return { ok: false, error: 'network_error' };
            }
            if (!buffer) return { ok: false, error: 'too_large' };
            if (!buffer.length) return { ok: false, error: 'empty_file' };

            const namePart = url.pathname.split('/').filter(Boolean).pop() || 'external-image';
            let originalName = namePart;
            try {
                originalName = decodeURIComponent(namePart);
            } catch (_) {}
            return { ok: true, buffer, originalName };
        } catch (err) {
            if (err && err.name === 'AbortError') return { ok: false, error: 'timeout' };
            return { ok: false, error: 'network_error' };
        } finally {
            if (timer) clearTimeout(timer);
        }
    }
    return { ok: false, error: 'too_many_redirects' };
}

function isAttachmentError(err) {
    return (
        err instanceof AttachmentError ||
        (!!err && err.name === 'AttachmentError' && typeof err.code === 'string')
    );
}

function isDomainError(err) {
    return (
        !!err &&
        typeof err.code === 'string' &&
        (err.name === 'TransferError' ||
            err.name === 'SourceError' ||
            err.name === 'MigrationError' ||
            err.name === 'BackupError')
    );
}

class IpcError extends Error {
    constructor(code, field) {
        super(field ? `${code}: ${field}` : code);
        this.name = 'IpcError';
        this.code = code;
        this.field = field || null;
    }
}

function fail(field) {
    throw new IpcError('invalid_arguments', field);
}

function isPlainObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function requireObject(value, field) {
    if (!isPlainObject(value)) fail(field);
    return value;
}

function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
}

function assertAllowedKeys(obj, allowed) {
    for (const key of Object.keys(obj)) {
        if (!allowed.has(key)) fail('payload');
    }
}

function hasControlChars(value) {
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code < 32 || code === 127) return true;
    }
    return false;
}

function validateId(value, field) {
    if (typeof value !== 'string') fail(field);
    const id = value.trim();
    if (!id || id.length > LEARNING_IPC_LIMITS.MAX_ID_LENGTH || hasControlChars(id)) {
        fail(field);
    }
    return id;
}

function validateString(value, field, maxLength, options = {}) {
    if (typeof value !== 'string') fail(field);
    const text = options.trim ? value.trim() : value;
    if (text.length > maxLength) fail(field);
    if (options.required && !text.trim()) fail(field);
    if (text.includes('\u0000')) fail(field);
    return text;
}

function validateNumber(value, field) {
    if (typeof value !== 'number' || !Number.isFinite(value)) fail(field);
    if (Math.abs(value) > LEARNING_IPC_LIMITS.MAX_COORDINATE) fail(field);
    return value;
}

function validateOrder(value, field) {
    if (!Number.isSafeInteger(value) || value < 0 || value > LEARNING_IPC_LIMITS.MAX_ORDER) {
        fail(field);
    }
    return value;
}

function validateBoolean(value, field) {
    if (typeof value !== 'boolean') fail(field);
    return value;
}

function parseTopicCreate(payload) {
    const p = requireObject(payload, 'payload');
    assertAllowedKeys(p, TOPIC_KEYS);

    const topic = {
        title: validateString(p.title, 'title', LEARNING_IPC_LIMITS.MAX_TITLE_LENGTH, {
            trim: true,
            required: true,
        }),
        subtitle:
            p.subtitle === undefined
                ? ''
                : validateString(p.subtitle, 'subtitle', LEARNING_IPC_LIMITS.MAX_SUBTITLE_LENGTH, {
                      trim: true,
                  }),
        icon:
            p.icon === undefined
                ? ''
                : validateString(p.icon, 'icon', LEARNING_IPC_LIMITS.MAX_ICON_LENGTH, { trim: true }),
        iconColor:
            p.iconColor === undefined
                ? ''
                : validateString(p.iconColor, 'iconColor', LEARNING_IPC_LIMITS.MAX_ICON_COLOR_LENGTH, {
                      trim: true,
                  }),
        x: p.x === undefined ? 0 : validateNumber(p.x, 'x'),
        y: p.y === undefined ? 0 : validateNumber(p.y, 'y'),
    };
    if (p.order !== undefined) topic.order = validateOrder(p.order, 'order');
    return topic;
}

function parseTopicPatch(payload) {
    const p = requireObject(payload, 'payload');
    assertAllowedKeys(p, new Set(['id', 'patch']));
    const id = validateId(p.id, 'id');
    const patch = requireObject(p.patch, 'patch');
    assertAllowedKeys(patch, TOPIC_KEYS);
    if (!Object.keys(patch).length) fail('patch');

    const out = {};
    if (hasOwn(patch, 'title')) {
        out.title = validateString(patch.title, 'title', LEARNING_IPC_LIMITS.MAX_TITLE_LENGTH, {
            trim: true,
            required: true,
        });
    }
    if (hasOwn(patch, 'subtitle')) {
        out.subtitle = validateString(
            patch.subtitle,
            'subtitle',
            LEARNING_IPC_LIMITS.MAX_SUBTITLE_LENGTH,
            { trim: true }
        );
    }
    if (hasOwn(patch, 'icon')) {
        out.icon = validateString(patch.icon, 'icon', LEARNING_IPC_LIMITS.MAX_ICON_LENGTH, {
            trim: true,
        });
    }
    if (hasOwn(patch, 'iconColor')) {
        out.iconColor = validateString(
            patch.iconColor,
            'iconColor',
            LEARNING_IPC_LIMITS.MAX_ICON_COLOR_LENGTH,
            { trim: true }
        );
    }
    if (hasOwn(patch, 'x')) out.x = validateNumber(patch.x, 'x');
    if (hasOwn(patch, 'y')) out.y = validateNumber(patch.y, 'y');
    if (hasOwn(patch, 'order')) out.order = validateOrder(patch.order, 'order');
    return { id, patch: out };
}

function parseChapterCreate(payload) {
    const p = requireObject(payload, 'payload');
    assertAllowedKeys(p, new Set(['nodeId', 'chapter']));
    const nodeId = validateId(p.nodeId, 'nodeId');
    const chapter = requireObject(p.chapter, 'chapter');
    assertAllowedKeys(chapter, CHAPTER_KEYS);

    const out = {
        title:
            chapter.title === undefined
                ? ''
                : validateString(chapter.title, 'title', LEARNING_IPC_LIMITS.MAX_TITLE_LENGTH, {
                      trim: true,
                  }),
        content:
            chapter.content === undefined
                ? ''
                : validateString(chapter.content, 'content', LEARNING_IPC_LIMITS.MAX_CONTENT_LENGTH),
        done: chapter.done === undefined ? false : validateBoolean(chapter.done, 'done'),
    };
    if (chapter.order !== undefined) out.order = validateOrder(chapter.order, 'order');
    return { nodeId, chapter: out };
}

function parseChapterPatch(payload) {
    const p = requireObject(payload, 'payload');
    assertAllowedKeys(p, new Set(['nodeId', 'chapterId', 'patch']));
    const nodeId = validateId(p.nodeId, 'nodeId');
    const chapterId = validateId(p.chapterId, 'chapterId');
    const patch = requireObject(p.patch, 'patch');
    assertAllowedKeys(patch, CHAPTER_KEYS);
    if (!Object.keys(patch).length) fail('patch');

    const out = {};
    if (hasOwn(patch, 'title')) {
        out.title = validateString(patch.title, 'title', LEARNING_IPC_LIMITS.MAX_TITLE_LENGTH, {
            trim: true,
        });
    }
    if (hasOwn(patch, 'content')) {
        out.content = validateString(
            patch.content,
            'content',
            LEARNING_IPC_LIMITS.MAX_CONTENT_LENGTH
        );
    }
    if (hasOwn(patch, 'done')) out.done = validateBoolean(patch.done, 'done');
    if (hasOwn(patch, 'order')) out.order = validateOrder(patch.order, 'order');
    return { nodeId, chapterId, patch: out };
}

function generateId(prefix) {
    return `${prefix}_${crypto.randomBytes(16).toString('hex')}`;
}

function parseEntityLinkCreate(payload) {
    const p = requireObject(payload, 'payload');
    assertAllowedKeys(p, new Set(['nodeId', 'chapterId', 'targetType', 'targetId', 'linkType']));
    const nodeId = validateId(p.nodeId, 'nodeId');
    let chapterId = null;
    if (p.chapterId !== undefined && p.chapterId !== null && p.chapterId !== '') {
        chapterId = validateId(p.chapterId, 'chapterId');
    }
    if (p.targetType !== 'note' && p.targetType !== 'task') fail('targetType');
    const targetId = validateId(p.targetId, 'targetId');
    const linkType = validateString(
        p.linkType,
        'linkType',
        LEARNING_IPC_LIMITS.MAX_LINK_TYPE_LENGTH,
        { trim: true, required: true }
    );
    return { nodeId, chapterId, targetType: p.targetType, targetId, linkType };
}

function chapterOwnerId(nodeId, chapterId) {
    return `${nodeId}:${chapterId}`;
}

function extractAttachmentIds(content) {
    const ids = new Set();
    if (typeof content !== 'string' || !content) return [];
    ASSET_URL_RE.lastIndex = 0;
    let match;
    while ((match = ASSET_URL_RE.exec(content))) {
        ids.add(match[1].toLowerCase());
    }
    return Array.from(ids);
}

function validateContentAttachments(content, store) {
    const ids = extractAttachmentIds(content);
    if (!ids.length) return ids;
    if (!store || typeof store.getAttachment !== 'function') {
        throw new IpcError('no_storage');
    }
    for (const id of ids) {
        if (!store.getAttachment(id)) throw new IpcError('invalid_attachment', 'content');
    }
    return ids;
}

function replaceChapterReferences(db, store, nodeId, chapterId, attachmentIds) {
    const ownerId = chapterOwnerId(nodeId, chapterId);
    db.run(
        `DELETE FROM attachment_refs
         WHERE owner_type = ? AND owner_id = ? AND field = ?`,
        [CHAPTER_OWNER_TYPE, ownerId, CHAPTER_OWNER_FIELD]
    );
    if (!attachmentIds.length) return;
    if (!store || typeof store.addReference !== 'function') {
        throw new IpcError('no_storage');
    }
    for (const attachmentId of attachmentIds) {
        store.addReference(attachmentId, {
            ownerType: CHAPTER_OWNER_TYPE,
            ownerId,
            field: CHAPTER_OWNER_FIELD,
        });
    }
}

function removeChapterReferences(db, nodeId, chapterId) {
    db.run(
        `DELETE FROM attachment_refs
         WHERE owner_type = ? AND owner_id = ? AND field = ?`,
        [CHAPTER_OWNER_TYPE, chapterOwnerId(nodeId, chapterId), CHAPTER_OWNER_FIELD]
    );
}

function registerLearningIpc(deps) {
    const options = deps || {};
    const ipcMain = options.ipcMain;
    if (!ipcMain || typeof ipcMain.handle !== 'function') {
        throw new TypeError('registerLearningIpc requires ipcMain.handle');
    }

    const getDb =
        typeof options.getDb === 'function'
            ? options.getDb
            : () => (options.db ? options.db : null);
    const getAttachmentStore =
        typeof options.getAttachmentStore === 'function'
            ? options.getAttachmentStore
            : () => (options.attachmentStore ? options.attachmentStore : null);
    const showOpenDialog =
        typeof options.showOpenDialog === 'function' ? options.showOpenDialog : null;
    const getMainWindow =
        typeof options.getMainWindow === 'function' ? options.getMainWindow : () => undefined;
    const waitReady = typeof options.waitReady === 'function' ? options.waitReady : null;
    const logError = typeof options.logError === 'function' ? options.logError : () => {};
    const getMigrationStatus =
        typeof options.getMigrationStatus === 'function'
            ? options.getMigrationStatus
            : () => ({ state: 'pending', result: null, updatedAt: null });
    const retryMigration =
        typeof options.retryMigration === 'function' ? options.retryMigration : async () => {};
    const fetchImpl =
        typeof options.fetchImpl === 'function'
            ? options.fetchImpl
            : typeof fetch === 'function'
              ? fetch.bind(globalThis)
              : null;
    const maxExternalImageBytes =
        Number(options.maxExternalImageBytes) || DEFAULT_MAX_EXTERNAL_IMAGE_BYTES;
    const externalImageTimeoutMs = Number(options.externalImageTimeoutMs) || EXTERNAL_IMAGE_TIMEOUT_MS;
    const showSaveDialog =
        typeof options.showSaveDialog === 'function' ? options.showSaveDialog : null;
    const showMessageBox =
        typeof options.showMessageBox === 'function' ? options.showMessageBox : null;
    const createRecoveryPoint =
        typeof options.createRecoveryPoint === 'function' ? options.createRecoveryPoint : null;
    const getSeedFiles =
        typeof options.getSeedFiles === 'function' ? options.getSeedFiles : () => [];
    const openDataFolder =
        typeof options.openDataFolder === 'function' ? options.openDataFolder : null;
    const getDocumentsDir =
        typeof options.getDocumentsDir === 'function' ? options.getDocumentsDir : () => '';
    const now = typeof options.now === 'function' ? options.now : () => new Date();
    const transfer =
        options.transfer && typeof options.transfer === 'object'
            ? options.transfer
            : {
                  exportLearnNowJsonFile,
                  exportPortableBundleFile,
                  importLearnNowJsonFile,
                  importPortableBundleFile,
                  restoreSeedSet,
              };

    function safe(fn) {
        return async (event, payload) => {
            try {
                return await fn(event, payload);
            } catch (err) {
                if (err instanceof IpcError) {
                    const out = { ok: false, error: err.code };
                    if (err.field) out.field = err.field;
                    return out;
                }
                if (isAttachmentError(err)) {
                    return { ok: false, error: err.code, message: err.message };
                }
                if (isDomainError(err)) {
                    return { ok: false, error: err.code, message: err.message };
                }
                try {
                    logError(err);
                } catch (_) {}
                return { ok: false, error: 'internal_error' };
            }
        };
    }

    function withDb(handler) {
        return safe(async (event, payload) => {
            if (waitReady) await waitReady();
            const db = getDb();
            if (!db) return { ok: false, error: 'no_db' };
            return handler(db, payload);
        });
    }

    const getRepository = (db) => createLearningRepository(db);

    ipcMain.handle(
        LEARNING_CHANNELS.migrationStatus,
        safe(async () => ({ ok: true, ...getMigrationStatus() }))
    );
    ipcMain.handle(
        LEARNING_CHANNELS.retryMigration,
        safe(async () => {
            await retryMigration();
            return { ok: true, ...getMigrationStatus() };
        })
    );

    ipcMain.handle(
        LEARNING_CHANNELS.graphSummary,
        withDb((db) => {
            const summary = getRepository(db).getGraphSummary();
            return { ok: true, summary };
        })
    );

    ipcMain.handle(
        LEARNING_CHANNELS.getTopic,
        withDb((db, payload) => {
            const p = requireObject(payload, 'payload');
            assertAllowedKeys(p, new Set(['nodeId']));
            const nodeId = validateId(p.nodeId, 'nodeId');
            const topic = getRepository(db).getTopic(nodeId);
            if (!topic) return { ok: false, error: 'not_found' };
            return { ok: true, topic };
        })
    );

    ipcMain.handle(
        LEARNING_CHANNELS.createTopic,
        withDb((db, payload) => {
            const input = parseTopicCreate(payload);
            const node = getRepository(db).createNode({ ...input, id: generateId('n') });
            return { ok: true, node };
        })
    );

    ipcMain.handle(
        LEARNING_CHANNELS.updateTopic,
        withDb((db, payload) => {
            const { id, patch } = parseTopicPatch(payload);
            const repo = getRepository(db);
            if (!repo.getNode(id)) return { ok: false, error: 'not_found' };
            const node = repo.updateNode(id, patch);
            if (!node) return { ok: false, error: 'not_found' };
            return { ok: true, node };
        })
    );

    ipcMain.handle(
        LEARNING_CHANNELS.deleteTopic,
        withDb((db, payload) => {
            const p = requireObject(payload, 'payload');
            assertAllowedKeys(p, new Set(['id']));
            const id = validateId(p.id, 'id');
            const repo = getRepository(db);
            const topic = repo.getTopic(id);
            if (!topic) return { ok: false, error: 'not_found' };

            db.transaction(() => {
                for (const chapter of topic.chapters) {
                    removeChapterReferences(db, id, chapter.id);
                }
                repo.deleteNode(id);
            });
            return { ok: true };
        })
    );

    ipcMain.handle(
        LEARNING_CHANNELS.createLink,
        withDb((db, payload) => {
            const p = requireObject(payload, 'payload');
            assertAllowedKeys(p, new Set(['from', 'to']));
            const from = validateId(p.from, 'from');
            const to = validateId(p.to, 'to');
            if (from === to) fail('to');
            const repo = getRepository(db);
            if (!repo.getNode(from) || !repo.getNode(to)) {
                return { ok: false, error: 'not_found' };
            }
            const link = repo.createLink({ id: generateId('e'), from, to });
            return { ok: true, link };
        })
    );

    ipcMain.handle(
        LEARNING_CHANNELS.deleteLink,
        withDb((db, payload) => {
            const p = requireObject(payload, 'payload');
            assertAllowedKeys(p, new Set(['id']));
            const id = validateId(p.id, 'id');
            const deleted = getRepository(db).deleteLink(id);
            if (!deleted) return { ok: false, error: 'not_found' };
            return { ok: true };
        })
    );

    ipcMain.handle(
        LEARNING_CHANNELS.getEntityLinks,
        withDb((db, payload) => {
            const p = requireObject(payload, 'payload');
            assertAllowedKeys(p, new Set(['nodeId']));
            const nodeId = validateId(p.nodeId, 'nodeId');
            const repo = getRepository(db);
            if (!repo.getNode(nodeId)) return { ok: false, error: 'not_found' };
            return { ok: true, links: repo.listEntityLinks(nodeId) };
        })
    );

    ipcMain.handle(
        LEARNING_CHANNELS.getLinkTargets,
        withDb((db) => {
            return { ok: true, targets: getRepository(db).listLinkTargets() };
        })
    );

    ipcMain.handle(
        LEARNING_CHANNELS.createEntityLink,
        withDb((db, payload) => {
            const input = parseEntityLinkCreate(payload);
            const repo = getRepository(db);
            const topic = repo.getTopic(input.nodeId);
            if (!topic) return { ok: false, error: 'not_found' };
            if (input.chapterId && !topic.chapters.some((chapter) => chapter.id === input.chapterId)) {
                return { ok: false, error: 'not_found' };
            }
            const target = repo.resolveEntityTarget(input.targetType, input.targetId);
            if (!target.available) return { ok: false, error: 'not_found' };

            const link = repo.createEntityLink({ ...input, id: generateId('el') });
            return { ok: true, link };
        })
    );

    ipcMain.handle(
        LEARNING_CHANNELS.deleteEntityLink,
        withDb((db, payload) => {
            const p = requireObject(payload, 'payload');
            assertAllowedKeys(p, new Set(['id']));
            const id = validateId(p.id, 'id');
            const deleted = getRepository(db).deleteEntityLink(id);
            if (!deleted) return { ok: false, error: 'not_found' };
            return { ok: true };
        })
    );

    ipcMain.handle(
        LEARNING_CHANNELS.createChapter,
        withDb((db, payload) => {
            const { nodeId, chapter } = parseChapterCreate(payload);
            const repo = getRepository(db);
            if (!repo.getNode(nodeId)) return { ok: false, error: 'not_found' };

            const store = getAttachmentStore();
            const attachmentIds = validateContentAttachments(chapter.content, store);

            let created;
            db.transaction(() => {
                created = repo.createChapter(nodeId, {
                    ...chapter,
                    id: generateId('c'),
                });
                replaceChapterReferences(db, store, nodeId, created.id, attachmentIds);
            });
            return { ok: true, chapter: created };
        })
    );

    ipcMain.handle(
        LEARNING_CHANNELS.updateChapter,
        withDb((db, payload) => {
            const { nodeId, chapterId, patch } = parseChapterPatch(payload);
            const repo = getRepository(db);
            const topic = repo.getTopic(nodeId);
            if (!topic || !topic.chapters.some((chapter) => chapter.id === chapterId)) {
                return { ok: false, error: 'not_found' };
            }

            const contentChanged = hasOwn(patch, 'content');
            const store = getAttachmentStore();
            const attachmentIds = contentChanged
                ? validateContentAttachments(patch.content, store)
                : null;

            let updated;
            db.transaction(() => {
                updated = repo.updateChapter(nodeId, chapterId, patch);
                if (!updated) throw new Error('learning chapter update returned null');
                if (contentChanged) {
                    replaceChapterReferences(db, store, nodeId, chapterId, attachmentIds);
                }
            });
            return { ok: true, chapter: updated };
        })
    );

    ipcMain.handle(
        LEARNING_CHANNELS.deleteChapter,
        withDb((db, payload) => {
            const p = requireObject(payload, 'payload');
            assertAllowedKeys(p, new Set(['nodeId', 'chapterId']));
            const nodeId = validateId(p.nodeId, 'nodeId');
            const chapterId = validateId(p.chapterId, 'chapterId');
            const repo = getRepository(db);
            const topic = repo.getTopic(nodeId);
            if (!topic || !topic.chapters.some((chapter) => chapter.id === chapterId)) {
                return { ok: false, error: 'not_found' };
            }

            db.transaction(() => {
                removeChapterReferences(db, nodeId, chapterId);
                repo.deleteChapter(nodeId, chapterId);
            });
            return { ok: true };
        })
    );

    ipcMain.handle(
        LEARNING_CHANNELS.setChapterDone,
        withDb((db, payload) => {
            const p = requireObject(payload, 'payload');
            assertAllowedKeys(p, new Set(['nodeId', 'chapterId', 'done']));
            const nodeId = validateId(p.nodeId, 'nodeId');
            const chapterId = validateId(p.chapterId, 'chapterId');
            const done = validateBoolean(p.done, 'done');
            const chapter = getRepository(db).setChapterDone(nodeId, chapterId, done);
            if (!chapter) return { ok: false, error: 'not_found' };
            return { ok: true, chapter };
        })
    );

    ipcMain.handle(
        LEARNING_CHANNELS.addImage,
        safe(async () => {
            if (waitReady) await waitReady();
            const store = getAttachmentStore();
            if (!store || typeof store.importFile !== 'function') {
                return { ok: false, error: 'no_storage' };
            }
            if (!showOpenDialog) {
                throw new IpcError('dialog_unavailable');
            }

            let result;
            try {
                result = await showOpenDialog(getMainWindow(), {
                    title: 'Добавить изображение',
                    properties: ['openFile'],
                    filters: [
                        { name: 'Изображения', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] },
                    ],
                });
            } catch (err) {
                try {
                    logError(err);
                } catch (_) {}
                return { ok: false, error: 'dialog_failed' };
            }

            if (!result || result.canceled || !Array.isArray(result.filePaths) || !result.filePaths.length) {
                return { ok: true, canceled: true };
            }

            // Путь берётся только из результата native dialog, но не из аргументов renderer.
            const attachment = store.importFile(result.filePaths[0]);
            return {
                ok: true,
                canceled: false,
                attachment: {
                    id: attachment.id,
                    url: attachment.url,
                    mime: attachment.mime,
                    size: attachment.size,
                    originalName: attachment.originalName,
                    deduplicated: !!attachment.deduplicated,
                },
            };
        })
    );

    ipcMain.handle(
        LEARNING_CHANNELS.downloadImage,
        safe(async (event, payload) => {
            if (waitReady) await waitReady();
            const p = requireObject(payload, 'payload');
            assertAllowedKeys(p, new Set(['url']));
            if (
                typeof p.url !== 'string' ||
                !p.url.trim() ||
                p.url.length > EXTERNAL_IMAGE_URL_MAX_LENGTH
            ) {
                fail('url');
            }
            const store = getAttachmentStore();
            if (!store || typeof store.importBuffer !== 'function') {
                return { ok: false, error: 'no_storage' };
            }
            if (!fetchImpl) return { ok: false, error: 'network_unavailable' };

            const target = parseSafeExternalImageUrl(p.url);
            if (!target) return { ok: false, error: 'unsafe_url' };

            const fetched = await fetchExternalImage(
                fetchImpl,
                target,
                maxExternalImageBytes,
                externalImageTimeoutMs
            );
            if (!fetched.ok) return { ok: false, error: fetched.error };

            const attachment = store.importBuffer(fetched.buffer, {
                originalName: fetched.originalName,
            });
            return {
                ok: true,
                attachment: {
                    id: attachment.id,
                    url: attachment.url,
                    mime: attachment.mime,
                    size: attachment.size,
                    originalName: attachment.originalName,
                    deduplicated: !!attachment.deduplicated,
                },
            };
        })
    );

    async function chooseOpenFile(dialogOptions) {
        if (!showOpenDialog) return { unavailable: true };
        let result;
        try {
            result = await showOpenDialog(getMainWindow(), dialogOptions);
        } catch (err) {
            try {
                logError(err);
            } catch (_) {}
            return { error: 'dialog_failed' };
        }
        if (
            !result ||
            result.canceled ||
            !Array.isArray(result.filePaths) ||
            !result.filePaths.length ||
            typeof result.filePaths[0] !== 'string'
        ) {
            return { canceled: true };
        }
        return { canceled: false, filePath: result.filePaths[0] };
    }

    async function chooseSaveFile(dialogOptions) {
        if (!showSaveDialog) return { unavailable: true };
        let result;
        try {
            result = await showSaveDialog(getMainWindow(), dialogOptions);
        } catch (err) {
            try {
                logError(err);
            } catch (_) {}
            return { error: 'dialog_failed' };
        }
        if (!result || result.canceled || typeof result.filePath !== 'string' || !result.filePath) {
            return { canceled: true };
        }
        return { canceled: false, filePath: result.filePath };
    }

    function defaultDocumentPath(fileName) {
        let dir = '';
        try {
            dir = getDocumentsDir();
        } catch (_) {
            dir = '';
        }
        return typeof dir === 'string' && dir ? path.join(dir, fileName) : fileName;
    }

    async function confirmReplaceGraph(info) {
        if (!showMessageBox) return false;
        const action = info && typeof info.action === 'string' ? info.action : 'import';
        const existing = (info && info.existing) || {};
        const incoming = (info && info.incoming) || {};
        const isSeed = action === 'restore_seed';
        const isBundle = action === 'import_bundle';
        const existingText = `тем: ${existing.nodes || 0}, глав: ${existing.chapters || 0}, связей: ${existing.links || 0}`;
        const summaryIncoming =
            `тем: ${incoming.nodes || 0}, глав: ${incoming.chapters || 0}, связей: ${incoming.links || 0}` +
            (incoming.attachments ? `, вложений: ${incoming.attachments}` : '');
        const detail = isSeed
            ? `Текущий учебный граф (${existingText}) будет заменён поставляемым стартовым набором LearnNow (${summaryIncoming}). Пользовательские файлы LearnNow не изменяются. Перед заменой автоматически создаётся точка восстановления.`
            : `Текущий учебный граф (${existingText}) будет заменён импортируемым графом (${summaryIncoming}). Перед заменой автоматически создаётся точка восстановления.`;
        const res = await showMessageBox(getMainWindow(), {
            type: 'warning',
            buttons: ['Отмена', isSeed ? 'Вернуть стартовый набор' : 'Заменить граф'],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
            title: isSeed
                ? 'Возврат стартового набора'
                : isBundle
                  ? 'Импорт portable-архива обучения'
                  : 'Импорт обучения',
            message: isSeed
                ? 'Заменить текущий учебный граф стартовым набором?'
                : 'Заменить текущий учебный граф импортируемым?',
            detail,
        });
        return !!res && res.response === 1;
    }

    const recoveryFactory = createRecoveryPoint
        ? (info) => createRecoveryPoint((info && info.reason) || 'learning_import')
        : undefined;

    ipcMain.handle(
        LEARNING_CHANNELS.exportJson,
        safe(async () => {
            if (waitReady) await waitReady();
            const db = getDb();
            const store = getAttachmentStore();
            if (!db) return { ok: false, error: 'no_db' };
            if (!store) return { ok: false, error: 'no_storage' };
            const picked = await chooseSaveFile({
                title: 'Экспорт обучения (LearnNow JSON)',
                defaultPath: defaultDocumentPath('learnnow-roadmap.json'),
                filters: [{ name: 'LearnNow JSON', extensions: ['json'] }],
            });
            if (picked.unavailable) return { ok: false, error: 'dialog_unavailable' };
            if (picked.error) return { ok: false, error: picked.error };
            if (picked.canceled) return { ok: true, canceled: true };
            const result = await transfer.exportLearnNowJsonFile({
                db,
                attachmentStore: store,
                filePath: picked.filePath,
                now,
            });
            if (result.ok === false) return result;
            return { ...result, ok: true, canceled: false };
        })
    );

    ipcMain.handle(
        LEARNING_CHANNELS.importJson,
        safe(async () => {
            if (waitReady) await waitReady();
            const db = getDb();
            const store = getAttachmentStore();
            if (!db) return { ok: false, error: 'no_db' };
            if (!store || typeof store.importBuffer !== 'function') {
                return { ok: false, error: 'no_storage' };
            }
            const picked = await chooseOpenFile({
                title: 'Импорт обучения (LearnNow JSON)',
                properties: ['openFile'],
                filters: [
                    { name: 'LearnNow JSON / JS', extensions: ['json', 'js'] },
                    { name: 'Все файлы', extensions: ['*'] },
                ],
            });
            if (picked.unavailable) return { ok: false, error: 'dialog_unavailable' };
            if (picked.error) return { ok: false, error: picked.error };
            if (picked.canceled) return { ok: true, canceled: true };
            const result = await transfer.importLearnNowJsonFile({
                db,
                attachmentStore: store,
                filePath: picked.filePath,
                confirmReplace: confirmReplaceGraph,
                createRecoveryPoint: recoveryFactory,
                now,
            });
            if (result.ok === false) return result;
            return { ...result, ok: true };
        })
    );

    ipcMain.handle(
        LEARNING_CHANNELS.exportBundle,
        safe(async () => {
            if (waitReady) await waitReady();
            const db = getDb();
            const store = getAttachmentStore();
            if (!db) return { ok: false, error: 'no_db' };
            if (!store) return { ok: false, error: 'no_storage' };
            const picked = await chooseSaveFile({
                title: 'Экспорт обучения (portable-архив Monolith)',
                defaultPath: defaultDocumentPath('learning-bundle.monolith.zip'),
                filters: [{ name: 'Portable-архив Monolith', extensions: ['zip'] }],
            });
            if (picked.unavailable) return { ok: false, error: 'dialog_unavailable' };
            if (picked.error) return { ok: false, error: picked.error };
            if (picked.canceled) return { ok: true, canceled: true };
            const result = await transfer.exportPortableBundleFile({
                db,
                attachmentStore: store,
                filePath: picked.filePath,
                now,
            });
            if (result.ok === false) return result;
            return { ...result, ok: true, canceled: false };
        })
    );

    ipcMain.handle(
        LEARNING_CHANNELS.importBundle,
        safe(async () => {
            if (waitReady) await waitReady();
            const db = getDb();
            const store = getAttachmentStore();
            if (!db) return { ok: false, error: 'no_db' };
            if (!store || typeof store.importBuffer !== 'function') {
                return { ok: false, error: 'no_storage' };
            }
            const picked = await chooseOpenFile({
                title: 'Импорт обучения (portable-архив Monolith)',
                properties: ['openFile'],
                filters: [
                    { name: 'Portable-архив Monolith', extensions: ['zip'] },
                    { name: 'Все файлы', extensions: ['*'] },
                ],
            });
            if (picked.unavailable) return { ok: false, error: 'dialog_unavailable' };
            if (picked.error) return { ok: false, error: picked.error };
            if (picked.canceled) return { ok: true, canceled: true };
            const result = await transfer.importPortableBundleFile({
                db,
                attachmentStore: store,
                filePath: picked.filePath,
                confirmReplace: confirmReplaceGraph,
                createRecoveryPoint: recoveryFactory,
                now,
            });
            if (result.ok === false) return result;
            return { ...result, ok: true };
        })
    );

    ipcMain.handle(
        LEARNING_CHANNELS.restoreSeed,
        safe(async () => {
            if (waitReady) await waitReady();
            const db = getDb();
            const store = getAttachmentStore();
            if (!db) return { ok: false, error: 'no_db' };
            if (!store || typeof store.importBuffer !== 'function') {
                return { ok: false, error: 'no_storage' };
            }
            let seedFiles = [];
            try {
                seedFiles = getSeedFiles();
            } catch (_) {
                seedFiles = [];
            }
            const result = await transfer.restoreSeedSet({
                db,
                attachmentStore: store,
                seedFiles,
                confirmRestore: confirmReplaceGraph,
                createRecoveryPoint: recoveryFactory,
                now,
            });
            if (result.ok === false) return result;
            return { ...result, ok: true };
        })
    );

    ipcMain.handle(
        LEARNING_CHANNELS.openDataFolder,
        safe(async () => {
            if (waitReady) await waitReady();
            if (!openDataFolder) return { ok: false, error: 'unavailable' };
            const res = await openDataFolder();
            if (res && typeof res === 'object' && res.ok === false) {
                return { ok: false, error: typeof res.error === 'string' ? res.error : 'open_failed' };
            }
            return { ok: true };
        })
    );

    return { channels: LEARNING_CHANNELS };
}

module.exports = {
    LEARNING_CHANNELS,
    LEARNING_IPC_LIMITS,
    IpcError,
    registerLearningIpc,
};
