'use strict';

// Экспорт/импорт учебного графа Monolith:
//  - LearnNow JSON v1 (совместимость со старым приложением, data:image);
//  - портативный bundle Monolith (ZIP: manifest.json + roadmap.json + бинарные вложения).
// Файловые диалоги и пути остаются в main-процессе; модуль получает уже выбранный путь.
// Импорт переиспользует общий мигратор learnnow-migration.js (parseRoadmapFile,
// finalizeParsedGraph, replaceParsedGraph) и хранилище вложений без дублирования логики.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const yauzl = require('yauzl');
const yazl = require('yazl');

const { AttachmentError, inspectImage } = require('../attachments/attachment-store');
const { createLearningRepository } = require('../db/learning-repository');
const {
    LEARNOW_JS_PREFIX,
    MigrationError,
    SourceError,
    parseRoadmapFile,
    replaceParsedGraph,
} = require('./learnnow-migration');

const LEARNOW_JSON_VERSION = 1;
const BUNDLE_FORMAT = 'monolith-learning-bundle';
const BUNDLE_VERSION = 1;
const MANIFEST_NAME = 'manifest.json';
const BUNDLE_ROADMAP_NAME = 'roadmap.json';
const ASSET_ID_RE = /^att-[a-f0-9]{32}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const MIME_TO_EXT = Object.freeze({
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
});

const BUNDLE_LIMITS = Object.freeze({
    archiveBytes: 512 * 1024 * 1024,
    uncompressedBytes: 512 * 1024 * 1024,
    entries: 5000,
    manifestBytes: 2 * 1024 * 1024,
    roadmapBytes: 128 * 1024 * 1024,
    attachmentBytes: 20 * 1024 * 1024,
    attachments: 2000,
    entryNameLength: 512,
});

class TransferError extends Error {
    constructor(code, message, details) {
        super(message);
        this.name = 'TransferError';
        this.code = code;
        this.details = details || {};
    }
}

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function hasControlCharsInName(value) {
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code < 32 || code === 127) return true;
    }
    return false;
}

function nowIsoOf(now) {
    const value = typeof now === 'function' ? now() : now === undefined ? new Date() : now;
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return new Date().toISOString();
    return date.toISOString();
}

function fsyncFile(filePath) {
    let fd = null;
    try {
        fd = fs.openSync(filePath, 'r');
        fs.fsyncSync(fd);
    } catch (_) {
    } finally {
        if (fd !== null) {
            try {
                fs.closeSync(fd);
            } catch (_) {}
        }
    }
}

function renameReplacing(from, to) {
    try {
        fs.renameSync(from, to);
    } catch (err) {
        if (err && (err.code === 'EEXIST' || err.code === 'EPERM')) {
            try {
                fs.rmSync(to, { force: true });
            } catch (_) {}
            fs.renameSync(from, to);
            return;
        }
        throw err;
    }
}

function writeFileAtomic(filePath, data, encoding) {
    const target = path.resolve(String(filePath || ''));
    if (!target) throw new TransferError('write_failed', 'Не указан путь для сохранения файла');
    const dir = path.dirname(target);
    const temp = path.join(
        dir,
        `.${path.basename(target)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
    );
    try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(temp, data, { encoding: encoding || 'utf8', mode: 0o600, flag: 'wx' });
        fsyncFile(temp);
        renameReplacing(temp, target);
    } catch (err) {
        try {
            fs.rmSync(temp, { force: true });
        } catch (_) {}
        if (err instanceof TransferError) throw err;
        throw new TransferError(
            'write_failed',
            `Не удалось сохранить файл: ${err && err.message ? err.message : String(err)}`
        );
    }
}

function hashFile(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const stream = fs.createReadStream(filePath);
        stream.on('error', reject);
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('end', () => resolve(hash.digest('hex')));
    });
}

function countGraph(document) {
    let chapters = 0;
    for (const node of document.nodes) {
        chapters += Array.isArray(node.chapters) ? node.chapters.length : 0;
    }
    return { nodes: document.nodes.length, links: document.links.length, chapters };
}

function buildLearnNowDocument(repo, options) {
    const opts = options || {};
    const transformContent =
        typeof opts.transformContent === 'function' ? opts.transformContent : (content) => content;
    const summary = repo.getGraphSummary();
    const meta = repo.getMeta();

    const nodes = summary.nodes.map((node) => {
        const topic = repo.getTopic(node.id);
        const chapters = (topic ? topic.chapters : []).map((chapter) => ({
            ...(isPlainObject(chapter.extra) ? chapter.extra : {}),
            id: chapter.id,
            title: chapter.title,
            done: !!chapter.done,
            content: transformContent(chapter.content || '', chapter, node),
        }));
        return {
            ...(isPlainObject(node.extra) ? node.extra : {}),
            id: node.id,
            title: node.title,
            subtitle: node.subtitle,
            icon: node.icon,
            iconColor: node.iconColor,
            x: node.x,
            y: node.y,
            chapters,
        };
    });

    const links = summary.links.map((link) => ({
        ...(isPlainObject(link.extra) ? link.extra : {}),
        id: link.id,
        from: link.from,
        to: link.to,
    }));

    const document = {
        ...(isPlainObject(meta.extra) ? meta.extra : {}),
        version: LEARNOW_JSON_VERSION,
        updatedAt: meta.updatedAt || opts.nowIso || new Date().toISOString(),
        nodes,
        links,
    };
    if (meta.theme !== undefined && meta.theme !== null) document.theme = meta.theme;
    return document;
}

function replaceAssetUrlsWithDataUris(content, attachmentStore) {
    if (typeof content !== 'string' || !/monolith-asset:/i.test(content)) return content;
    return content.replace(/monolith-asset:\/\/(att-[a-f0-9]{32})/gi, (_match, rawId) => {
        const id = String(rawId).toLowerCase();
        const resolved =
            attachmentStore && typeof attachmentStore.readAsDataUrl === 'function'
                ? attachmentStore.readAsDataUrl(id)
                : null;
        if (!resolved || typeof resolved.dataUrl !== 'string') {
            throw new TransferError(
                'missing_attachment',
                `Вложение ${id} не найдено в хранилище; экспорт невозможен`
            );
        }
        return resolved.dataUrl;
    });
}

function collectReferencedAssetIds(document) {
    const ids = [];
    const seen = new Set();
    const re = /monolith-asset:\/\/(att-[a-f0-9]{32})/gi;
    for (const node of document.nodes) {
        for (const chapter of node.chapters || []) {
            if (typeof chapter.content !== 'string' || !/monolith-asset:/i.test(chapter.content)) continue;
            re.lastIndex = 0;
            let match;
            while ((match = re.exec(chapter.content))) {
                const id = String(match[1]).toLowerCase();
                if (seen.has(id)) continue;
                seen.add(id);
                ids.push(id);
            }
        }
    }
    return ids;
}

async function exportLearnNowJsonFile(options) {
    const opts = options || {};
    const db = opts.db;
    const attachmentStore = opts.attachmentStore;
    if (!db) throw new TypeError('exportLearnNowJsonFile requires db');
    if (!attachmentStore) throw new TypeError('exportLearnNowJsonFile requires attachmentStore');
    if (!opts.filePath) throw new TransferError('write_failed', 'Не указан путь для экспорта');

    const nowIso = nowIsoOf(opts.now);
    const repo = createLearningRepository(db);
    const document = buildLearnNowDocument(repo, {
        nowIso,
        transformContent: (content) => replaceAssetUrlsWithDataUris(content, attachmentStore),
    });
    const text = JSON.stringify(document, null, 2);
    writeFileAtomic(opts.filePath, text, 'utf8');
    return {
        ok: true,
        fileName: path.basename(opts.filePath),
        counts: countGraph(document),
        bytes: Buffer.byteLength(text, 'utf8'),
    };
}

async function exportPortableBundleFile(options) {
    const opts = options || {};
    const db = opts.db;
    const attachmentStore = opts.attachmentStore;
    if (!db) throw new TypeError('exportPortableBundleFile requires db');
    if (!attachmentStore) throw new TypeError('exportPortableBundleFile requires attachmentStore');
    if (!opts.filePath) throw new TransferError('write_failed', 'Не указан путь для экспорта');
    const limits = { ...BUNDLE_LIMITS, ...(opts.limits || {}) };

    const nowIso = nowIsoOf(opts.now);
    const repo = createLearningRepository(db);
    const document = buildLearnNowDocument(repo, { nowIso });
    const referencedIds = collectReferencedAssetIds(document);

    if (referencedIds.length > limits.attachments) {
        throw new TransferError('too_many_attachments', 'В графе слишком много вложений для portable-архива');
    }

    const manifestAttachments = [];
    const fileEntries = [];
    const seenPaths = new Set();

    for (const id of referencedIds) {
        const row = attachmentStore.getAttachment(id);
        if (!row) {
            throw new TransferError('missing_attachment', `Вложение ${id} не найдено в хранилище`);
        }
        const sha256 = String(row.sha256 || '').toLowerCase();
        const mime = String(row.mime || '').toLowerCase();
        const ext = MIME_TO_EXT[mime];
        if (!SHA256_RE.test(sha256) || !ext) {
            throw new TransferError('unsupported_mime', `Вложение ${id} имеет неподдерживаемый формат`);
        }
        if (!Number.isSafeInteger(row.size) || row.size <= 0 || row.size > limits.attachmentBytes) {
            throw new TransferError('too_large', `Вложение ${id} имеет недопустимый размер`);
        }
        const entryPath = `attachments/${sha256.slice(0, 2)}/${sha256}${ext}`;
        if (seenPaths.has(entryPath)) {
            throw new TransferError('attachment_conflict', 'Дублирующийся путь вложения в архиве');
        }
        seenPaths.add(entryPath);

        let filePath = null;
        try {
            filePath =
                typeof attachmentStore.resolveStoragePath === 'function'
                    ? attachmentStore.resolveStoragePath(row.storageKey)
                    : null;
        } catch (_) {
            filePath = null;
        }
        if (!filePath) {
            throw new TransferError('missing_attachment', `Файл вложения ${id} не найден`);
        }
        let stat;
        try {
            stat = fs.statSync(filePath);
        } catch (_) {
            throw new TransferError('missing_attachment', `Файл вложения ${id} не найден`);
        }
        if (!stat.isFile() || stat.size !== row.size) {
            throw new TransferError('attachment_corrupt', `Файл вложения ${id} не совпадает по размеру`);
        }
        const actualSha = await hashFile(filePath);
        if (actualSha !== sha256) {
            throw new TransferError('attachment_corrupt', `Файл вложения ${id} повреждён (sha256)`);
        }

        manifestAttachments.push({
            id,
            url: `monolith-asset://${id}`,
            sha256,
            mime,
            size: row.size,
            path: entryPath,
            originalName: row.originalName || null,
        });
        fileEntries.push({ filePath, entryPath });
    }

    const manifest = {
        format: BUNDLE_FORMAT,
        version: BUNDLE_VERSION,
        createdAt: nowIso,
        roadmap: BUNDLE_ROADMAP_NAME,
        attachments: manifestAttachments,
    };

    const target = path.resolve(String(opts.filePath));
    const dir = path.dirname(target);
    const temp = path.join(
        dir,
        `.${path.basename(target)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
    );

    try {
        fs.mkdirSync(dir, { recursive: true });
        const zip = new yazl.ZipFile();
        zip.addBuffer(Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'), MANIFEST_NAME, {
            compress: true,
        });
        zip.addBuffer(Buffer.from(JSON.stringify(document, null, 2), 'utf8'), BUNDLE_ROADMAP_NAME, {
            compress: true,
        });
        for (const entry of fileEntries) {
            // Изображения уже сжаты — кладём их без повторного deflate.
            zip.addFile(entry.filePath, entry.entryPath, { compress: false });
        }
        zip.end();

        await new Promise((resolve, reject) => {
            let settled = false;
            const fail = (err) => {
                if (settled) return;
                settled = true;
                try {
                    out.destroy();
                } catch (_) {}
                reject(err);
            };
            const out = fs.createWriteStream(temp, { flags: 'wx', mode: 0o600 });
            out.on('error', fail);
            zip.outputStream.on('error', fail);
            if (typeof zip.on === 'function') zip.on('error', fail);
            out.on('close', () => {
                if (settled) return;
                settled = true;
                resolve(undefined);
            });
            zip.outputStream.pipe(out);
        });
        fsyncFile(temp);
        renameReplacing(temp, target);
    } catch (err) {
        try {
            fs.rmSync(temp, { force: true });
        } catch (_) {}
        if (err instanceof TransferError) throw err;
        throw new TransferError(
            'write_failed',
            `Не удалось сохранить portable-архив: ${err && err.message ? err.message : String(err)}`
        );
    }

    return {
        ok: true,
        fileName: path.basename(target),
        counts: { ...countGraph(document), attachments: manifestAttachments.length },
    };
}

function wrapParseError(err) {
    if (err instanceof TransferError) return err;
    if (err instanceof AttachmentError) return new TransferError(err.code, err.message);
    if (err instanceof MigrationError) return new TransferError(err.code, err.message, err.details);
    return new TransferError(
        'import_failed',
        `Не удалось импортировать учебный граф: ${err && err.message ? err.message : String(err)}`
    );
}

function assertNoDanglingAssetUrls(parsed) {
    for (const node of parsed.nodes) {
        for (const chapter of node.chapters || []) {
            if (typeof chapter.content === 'string' && /monolith-asset:/i.test(chapter.content)) {
                throw new TransferError(
                    'source_invalid',
                    'Файл LearnNow JSON содержит ссылку monolith-asset://, которая не поддерживается этим форматом'
                );
            }
        }
    }
}

async function prepareLearnNowJson(filePath, stagingDir) {
    let stat;
    try {
        stat = fs.statSync(filePath);
    } catch (_) {
        throw new TransferError('read_failed', 'Не удалось прочитать выбранный файл');
    }
    if (!stat.isFile()) throw new TransferError('read_failed', 'Выбранный путь не является файлом');

    let parsed;
    try {
        parsed = await parseRoadmapFile(filePath, {
            label: path.basename(filePath),
            stagingDir,
        });
    } catch (err) {
        throw wrapParseError(err);
    }
    parsed.sourceKind = 'import_json';
    parsed.sourceLabel = path.basename(filePath);
    parsed.sourceFormat = 'learnnow-json';
    assertNoDanglingAssetUrls(parsed);
    return parsed;
}

function isSafeEntryName(name, limits) {
    if (typeof name !== 'string' || !name || name.length > limits.entryNameLength) return false;
    if (name.includes('\\') || name.includes('\u0000') || name.includes(':')) return false;
    if (name.startsWith('/') || name.endsWith('/')) return false;
    const parts = name.split('/');
    if (!parts.length) return false;
    for (const part of parts) {
        if (!part || part === '.' || part === '..') return false;
        if (!/^[A-Za-z0-9._-]+$/.test(part)) return false;
    }
    return true;
}

function resolveInside(rootDir, relativeName) {
    const root = path.resolve(rootDir);
    const absolute = path.resolve(root, ...relativeName.split('/'));
    if (absolute === root || !absolute.startsWith(root + path.sep)) return null;
    return absolute;
}

/**
 * Потоково распаковывает ZIP-архив в staging-каталог, проверяя имена путей,
 * количество записей, размеры и фактические байты (защита от path traversal/zip-bomb).
 */
function extractBundleZip(zipPath, extractDir, limits) {
    return new Promise((resolve, reject) => {
        let settled = false;
        let zipfile = null;

        const fail = (err) => {
            if (settled) return;
            settled = true;
            if (zipfile) {
                try {
                    zipfile.close();
                } catch (_) {}
            }
            reject(err instanceof TransferError ? err : new TransferError('archive_invalid', 'Архив повреждён', {
                cause: err && err.message ? err.message : String(err),
            }));
        };

        const finish = (files) => {
            if (settled) return;
            settled = true;
            resolve(files);
        };

        try {
            fs.mkdirSync(extractDir, { recursive: true, mode: 0o700 });
        } catch (err) {
            reject(new TransferError('staging_failed', 'Не удалось подготовить каталог для импорта'));
            return;
        }

        yauzl.open(
            zipPath,
            { lazyEntries: true, autoClose: true, decodeStrings: true, validateEntrySizes: true },
            (openErr, zip) => {
                if (openErr || !zip) {
                    fail(new TransferError('archive_invalid', 'Не удалось открыть ZIP-архив'));
                    return;
                }
                zipfile = zip;

                const files = new Map();
                let totalDeclared = 0;
                let entryCount = 0;

                zip.on('error', (err) => {
                    const msg = err && err.message ? String(err.message) : '';
                    if (
                        /relative path|absolute path|invalid characters in file ?name/i.test(msg) ||
                        msg.includes('\\')
                    ) {
                        fail(new TransferError('unsafe_path', 'Архив содержит недопустимый путь записи'));
                        return;
                    }
                    fail(err);
                });
                zip.on('end', () => finish(files));

                zip.on('entry', (entry) => {
                    (async () => {
                        try {
                            if (settled) return;
                            entryCount += 1;
                            if (entryCount > limits.entries) {
                                throw new TransferError('archive_too_large', 'В архиве слишком много файлов');
                            }
                            const fileName = entry.fileName;
                            if (!isSafeEntryName(fileName, limits)) {
                                throw new TransferError(
                                    'unsafe_path',
                                    `Недопустимый путь в архиве: ${String(fileName).slice(0, 120)}`
                                );
                            }
                            if (entry.generalPurposeBitFlag & 0x1) {
                                throw new TransferError('archive_invalid', 'Зашифрованные записи архива не поддерживаются');
                            }
                            const unixMode = (entry.externalFileAttributes >>> 16) & 0xf000;
                            if (unixMode === 0xa000) {
                                throw new TransferError('unsafe_path', 'Символические ссылки в архиве запрещены');
                            }
                            if (files.has(fileName)) {
                                throw new TransferError('archive_invalid', 'Архив содержит повторяющиеся записи');
                            }

                            const declared = Number(entry.uncompressedSize);
                            if (!Number.isFinite(declared) || declared < 0) {
                                throw new TransferError('archive_invalid', 'Некорректный размер записи архива');
                            }
                            const perEntryLimit =
                                fileName === MANIFEST_NAME
                                    ? limits.manifestBytes
                                    : fileName.startsWith('attachments/')
                                      ? limits.attachmentBytes
                                      : fileName.endsWith('.json')
                                        ? limits.roadmapBytes
                                        : Math.max(limits.attachmentBytes, limits.roadmapBytes);
                            if (declared > perEntryLimit) {
                                throw new TransferError('archive_too_large', 'Файл архива слишком большой');
                            }
                            if (declared > limits.uncompressedBytes - totalDeclared) {
                                throw new TransferError('archive_too_large', 'Архив слишком большой после распаковки');
                            }
                            totalDeclared += declared;

                            const dest = resolveInside(extractDir, fileName);
                            if (!dest) {
                                throw new TransferError('unsafe_path', 'Путь файла выходит за каталог импорта');
                            }
                            fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });

                            await new Promise((res2, rej2) => {
                                zip.openReadStream(entry, (streamErr, readStream) => {
                                    if (streamErr || !readStream) {
                                        rej2(streamErr || new Error('open stream failed'));
                                        return;
                                    }
                                    const writeStream = fs.createWriteStream(dest, {
                                        flags: 'wx',
                                        mode: 0o600,
                                    });
                                    let actual = 0;
                                    let done = false;
                                    const streamFail = (e) => {
                                        if (done) return;
                                        done = true;
                                        try {
                                            readStream.destroy();
                                        } catch (_) {}
                                        try {
                                            writeStream.destroy();
                                        } catch (_) {}
                                        try {
                                            fs.rmSync(dest, { force: true });
                                        } catch (_) {}
                                        rej2(e);
                                    };
                                    readStream.on('data', (chunk) => {
                                        actual += chunk.length;
                                        if (actual > perEntryLimit) {
                                            streamFail(
                                                new TransferError('archive_too_large', 'Файл архива слишком большой')
                                            );
                                        }
                                    });
                                    readStream.on('error', streamFail);
                                    writeStream.on('error', streamFail);
                                    writeStream.on('finish', () => {
                                        if (done) return;
                                        done = true;
                                        res2(actual);
                                    });
                                    readStream.pipe(writeStream);
                                });
                            }).then((actual) => {
                                const actualBytes = Number(actual);
                                if (actualBytes !== declared) {
                                    throw new TransferError('archive_invalid', 'Размер записи архива не совпадает');
                                }
                                files.set(fileName, { path: dest, size: actualBytes });
                            });

                            zip.readEntry();
                        } catch (err) {
                            fail(err);
                        }
                    })();
                });

                zip.readEntry();
            }
        );
    });
}

function validateBundleAttachment(raw, files, limits, seen) {
    if (!isPlainObject(raw)) {
        throw new TransferError('bundle_invalid', 'Некорректное описание вложения в manifest');
    }
    const id = raw.id;
    if (typeof id !== 'string' || !ASSET_ID_RE.test(id)) {
        throw new TransferError('bundle_invalid', 'Некорректный ID вложения в manifest');
    }
    if (raw.url !== `monolith-asset://${id}`) {
        throw new TransferError('bundle_invalid', `Некорректная ссылка вложения ${id} в manifest`);
    }
    if (seen.ids.has(id)) {
        throw new TransferError('bundle_invalid', 'Повторяющийся ID вложения в manifest');
    }
    seen.ids.add(id);

    const sha256 = typeof raw.sha256 === 'string' ? raw.sha256.toLowerCase() : '';
    if (!SHA256_RE.test(sha256)) {
        throw new TransferError('bundle_invalid', 'Некорректная контрольная сумма вложения в manifest');
    }
    if (seen.shas.has(sha256)) {
        throw new TransferError('bundle_invalid', 'Повторяющееся содержимое вложения в manifest');
    }
    seen.shas.add(sha256);

    const mime = typeof raw.mime === 'string' ? raw.mime.toLowerCase() : '';
    const ext = MIME_TO_EXT[mime];
    if (!ext) {
        throw new TransferError('unsupported_mime', `Неподдерживаемый MIME вложения ${id}: ${mime || '—'}`);
    }
    if (!Number.isSafeInteger(raw.size) || raw.size <= 0 || raw.size > limits.attachmentBytes) {
        throw new TransferError('bundle_invalid', `Некорректный размер вложения ${id}`);
    }
    const expectedPath = `attachments/${sha256.slice(0, 2)}/${sha256}${ext}`;
    if (raw.path !== expectedPath) {
        throw new TransferError('bundle_invalid', `Некорректный путь вложения ${id} в manifest`);
    }
    if (seen.paths.has(raw.path)) {
        throw new TransferError('bundle_invalid', 'Повторяющийся путь вложения в manifest');
    }
    seen.paths.add(raw.path);

    let originalName = null;
    if (raw.originalName !== undefined && raw.originalName !== null) {
        if (
            typeof raw.originalName !== 'string' ||
            raw.originalName.length > 255 ||
            hasControlCharsInName(raw.originalName)
        ) {
            throw new TransferError('bundle_invalid', `Некорректное имя вложения ${id}`);
        }
        originalName = raw.originalName;
    }

    const extracted = files.get(raw.path);
    if (!extracted) {
        throw new TransferError('bundle_invalid', `В архиве отсутствует файл вложения ${id}`);
    }
    let stat;
    try {
        stat = fs.statSync(extracted.path);
    } catch (_) {
        throw new TransferError('bundle_invalid', `Не удалось прочитать вложение ${id} из архива`);
    }
    if (!stat.isFile() || stat.size !== raw.size) {
        throw new TransferError('bundle_invalid', `Размер вложения ${id} не совпадает с manifest`);
    }
    const actualSha = sha256FileSync(extracted.path);
    if (actualSha !== sha256) {
        throw new TransferError('bundle_invalid', `Контрольная сумма вложения ${id} не совпадает с manifest`);
    }
    let buffer;
    try {
        buffer = fs.readFileSync(extracted.path);
    } catch (_) {
        throw new TransferError('bundle_invalid', `Не удалось проверить изображение ${id}`);
    }
    const info = inspectImage(buffer);
    if (!info || info.corrupted) {
        throw new TransferError('bundle_invalid', `Вложение ${id} не является корректным изображением`);
    }
    if (info.mime !== mime || info.ext !== ext) {
        throw new TransferError('bundle_invalid', `MIME вложения ${id} не совпадает с manifest`);
    }

    return {
        id,
        sha256,
        tempPath: extracted.path,
        size: raw.size,
        mime,
        ext,
        originalName: originalName || `bundle-image-${sha256.slice(0, 12)}${ext}`,
    };
}

function sha256FileSync(filePath) {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

async function preparePortableBundle(zipPath, stagingDir, options) {
    const limits = { ...BUNDLE_LIMITS, ...((options && options.limits) || {}) };
    let stat;
    try {
        stat = fs.statSync(zipPath);
    } catch (_) {
        throw new TransferError('read_failed', 'Не удалось прочитать выбранный архив');
    }
    if (!stat.isFile()) throw new TransferError('read_failed', 'Выбранный путь не является файлом');
    if (stat.size <= 0) throw new TransferError('archive_invalid', 'Архив пуст');
    if (stat.size > limits.archiveBytes) {
        throw new TransferError('archive_too_large', 'Архив превышает допустимый размер');
    }

    const extractDir = path.join(stagingDir, 'bundle');
    const files = await extractBundleZip(zipPath, extractDir, limits);

    const manifestFile = files.get(MANIFEST_NAME);
    if (!manifestFile) {
        throw new TransferError('bundle_invalid', 'В архиве отсутствует manifest.json');
    }
    let manifest;
    try {
        const manifestStat = fs.statSync(manifestFile.path);
        if (!manifestStat.isFile() || manifestStat.size > limits.manifestBytes) {
            throw new Error('manifest too big');
        }
        manifest = JSON.parse(fs.readFileSync(manifestFile.path, 'utf8'));
    } catch (_) {
        throw new TransferError('bundle_invalid', 'manifest.json повреждён или имеет неверный формат');
    }

    if (!isPlainObject(manifest)) {
        throw new TransferError('bundle_invalid', 'manifest.json должен быть объектом');
    }
    if (manifest.format !== BUNDLE_FORMAT) {
        throw new TransferError('bundle_invalid', 'Неизвестный формат portable-архива');
    }
    if (manifest.version !== BUNDLE_VERSION) {
        throw new TransferError('unsupported_version', 'Поддерживается только portable-архив версии 1');
    }
    if (typeof manifest.createdAt !== 'string' || !manifest.createdAt) {
        throw new TransferError('bundle_invalid', 'В manifest не указана дата создания');
    }
    const roadmapPath = manifest.roadmap;
    if (typeof roadmapPath !== 'string' || !isSafeEntryName(roadmapPath, limits) || roadmapPath === MANIFEST_NAME) {
        throw new TransferError('bundle_invalid', 'Некорректный путь roadmap в manifest');
    }
    const roadmapFile = files.get(roadmapPath);
    if (!roadmapFile) {
        throw new TransferError('bundle_invalid', 'В архиве отсутствует файл учебного графа');
    }
    if (!Array.isArray(manifest.attachments)) {
        throw new TransferError('bundle_invalid', 'Поле attachments в manifest должно быть массивом');
    }
    if (manifest.attachments.length > limits.attachments) {
        throw new TransferError('too_many_attachments', 'В архиве слишком много вложений');
    }

    const seen = { ids: new Set(), shas: new Set(), paths: new Set() };
    const assetImages = new Map();
    for (const raw of manifest.attachments) {
        const entry = validateBundleAttachment(raw, files, limits, seen);
        assetImages.set(entry.id, entry);
    }

    // В архиве не должно быть посторонних файлов, не описанных manifest.
    const expectedFiles = new Set([MANIFEST_NAME, roadmapPath]);
    for (const pathName of seen.paths) expectedFiles.add(pathName);
    for (const name of files.keys()) {
        if (!expectedFiles.has(name)) {
            throw new TransferError('bundle_invalid', `Архив содержит неожиданный файл: ${name.slice(0, 120)}`);
        }
    }

    const parseDir = path.join(stagingDir, 'parse');
    fs.mkdirSync(parseDir, { recursive: true, mode: 0o700 });
    let parsed;
    try {
        parsed = await parseRoadmapFile(roadmapFile.path, {
            label: BUNDLE_ROADMAP_NAME,
            stagingDir: parseDir,
            assetImages,
        });
    } catch (err) {
        throw wrapParseError(err);
    }
    parsed.sourceKind = 'import_bundle';
    parsed.sourceLabel = path.basename(zipPath);
    parsed.sourceFormat = 'monolith-bundle';
    return { parsed, manifest };
}

function getExistingCounts(db) {
    const summary = createLearningRepository(db).getGraphSummary();
    let chapters = 0;
    for (const node of summary.nodes) chapters += Number(node.chapterCount) || 0;
    return { nodes: summary.nodes.length, links: summary.links.length, chapters };
}

function countsOfParsed(parsed) {
    return {
        nodes: parsed.counts.nodes,
        links: parsed.counts.links,
        chapters: parsed.counts.chapters,
        attachments: parsed.images.length,
    };
}

async function finalizeImport(options) {
    const {
        db,
        attachmentStore,
        parsed,
        action,
        confirmReplace,
        createRecoveryPoint,
        now,
        alwaysConfirm,
    } = options;

    const existing = getExistingCounts(db);
    const incoming = countsOfParsed(parsed);
    const hasExisting = existing.nodes + existing.links + existing.chapters > 0;

    if (alwaysConfirm || hasExisting) {
        if (typeof confirmReplace !== 'function') {
            throw new TransferError('confirmation_required', 'Нужно явное подтверждение замены графа');
        }
        const approved = await confirmReplace({ action, existing, incoming, hasExisting });
        if (!approved) {
            return { ok: true, canceled: true };
        }
    }

    const hasContent = hasExisting || alwaysConfirm;

    // Точка восстановления создаётся до любых изменений БД/вложений. Для пустого
    // графа без принудительного подтверждения заменять нечего, поэтому она не нужна.
    let backup = null;
    if (hasContent) {
        if (typeof createRecoveryPoint !== 'function') {
            throw new TransferError('backup_unavailable', 'Не удалось создать точку восстановления перед импортом');
        }
        try {
            backup = await createRecoveryPoint({ action, reason: action });
        } catch (err) {
            if (err instanceof TransferError) throw err;
            throw new TransferError(
                err && typeof err.code === 'string' ? err.code : 'backup_failed',
                `Не удалось создать точку восстановления: ${err && err.message ? err.message : String(err)}`
            );
        }
        if (!backup || backup.ok === false) {
            throw new TransferError('backup_failed', 'Не удалось создать точку восстановления перед импортом');
        }
    }

    let result;
    try {
        result = replaceParsedGraph({
            db,
            attachmentStore,
            parsed,
            nowIso: nowIsoOf(now),
        });
    } catch (err) {
        throw wrapParseError(err);
    }

    const backupName =
        (backup && typeof backup.name === 'string' && backup.name) ||
        (backup && backup.manifest && typeof backup.manifest.name === 'string' && backup.manifest.name) ||
        null;
    const backupCreatedAt =
        (backup && typeof backup.createdAt === 'string' && backup.createdAt) ||
        (backup && backup.manifest && typeof backup.manifest.createdAt === 'string' && backup.manifest.createdAt) ||
        null;

    return {
        ok: true,
        canceled: false,
        action,
        counts: result.counts,
        backup: { name: backupName, createdAt: backupCreatedAt },
    };
}

async function importLearnNowJsonFile(options) {
    const opts = options || {};
    if (!opts.db) throw new TypeError('importLearnNowJsonFile requires db');
    if (!opts.attachmentStore) throw new TypeError('importLearnNowJsonFile requires attachmentStore');
    const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-learning-import-'));
    try {
        const stagingDir = path.join(stagingRoot, 'json');
        fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
        const parsed = await prepareLearnNowJson(opts.filePath, stagingDir);
        return await finalizeImport({
            db: opts.db,
            attachmentStore: opts.attachmentStore,
            parsed,
            action: 'import_json',
            confirmReplace: opts.confirmReplace,
            createRecoveryPoint: opts.createRecoveryPoint,
            now: opts.now,
            alwaysConfirm: false,
        });
    } finally {
        fs.rmSync(stagingRoot, { recursive: true, force: true });
    }
}

async function importPortableBundleFile(options) {
    const opts = options || {};
    if (!opts.db) throw new TypeError('importPortableBundleFile requires db');
    if (!opts.attachmentStore) throw new TypeError('importPortableBundleFile requires attachmentStore');
    const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-learning-import-'));
    try {
        const { parsed } = await preparePortableBundle(opts.filePath, stagingRoot, {
            limits: opts.limits,
        });
        return await finalizeImport({
            db: opts.db,
            attachmentStore: opts.attachmentStore,
            parsed,
            action: 'import_bundle',
            confirmReplace: opts.confirmReplace,
            createRecoveryPoint: opts.createRecoveryPoint,
            now: opts.now,
            alwaysConfirm: false,
        });
    } finally {
        fs.rmSync(stagingRoot, { recursive: true, force: true });
    }
}

/**
 * Возврат поставляемого стартового набора LearnNow.
 * Пользовательские файлы LearnNow не читаются и не изменяются; замена текущего
 * графа выполняется только после подтверждения и создания точки восстановления.
 */
async function restoreSeedSet(options) {
    const opts = options || {};
    if (!opts.db) throw new TypeError('restoreSeedSet requires db');
    if (!opts.attachmentStore) throw new TypeError('restoreSeedSet requires attachmentStore');
    const candidates = (Array.isArray(opts.seedFiles) ? opts.seedFiles : []).filter(
        (value) => typeof value === 'string' && value
    );
    const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-learning-seed-'));
    try {
        const failures = [];
        let parsed = null;

        for (let i = 0; i < candidates.length; i += 1) {
            const seedFile = candidates[i];
            let stat;
            try {
                stat = fs.statSync(seedFile);
            } catch (_) {
                continue;
            }
            if (!stat.isFile()) continue;

            const isJs = !/\.json$/i.test(seedFile);
            const attemptDir = path.join(stagingRoot, `seed-${i}`);
            fs.mkdirSync(attemptDir, { recursive: true, mode: 0o700 });
            try {
                parsed = await parseRoadmapFile(seedFile, {
                    label: path.basename(seedFile),
                    stagingDir: attemptDir,
                    stripPrefix: isJs ? LEARNOW_JS_PREFIX : null,
                    allowTrailingSemicolon: isJs,
                });
                parsed.sourceKind = 'seed_restore';
                parsed.sourceLabel = path.basename(seedFile);
                parsed.sourceFormat = isJs ? 'learnnow-js' : 'learnnow-json';
                break;
            } catch (err) {
                if (!(err instanceof SourceError) && !(err instanceof MigrationError)) throw wrapParseError(err);
                failures.push({
                    source: path.basename(seedFile),
                    reason: err.details && err.details.reason ? err.details.reason : 'source_invalid',
                    message: err.message,
                });
            }
        }

        if (!parsed) {
            if (failures.length) {
                throw new TransferError('seed_invalid', 'Стартовый набор повреждён и не может быть импортирован', {
                    failures,
                });
            }
            throw new TransferError('no_seed', 'Поставляемый стартовый набор LearnNow не найден');
        }

        assertNoDanglingAssetUrls(parsed);
        return await finalizeImport({
            db: opts.db,
            attachmentStore: opts.attachmentStore,
            parsed,
            action: 'restore_seed',
            confirmReplace: opts.confirmRestore || opts.confirmReplace,
            createRecoveryPoint: opts.createRecoveryPoint,
            now: opts.now,
            alwaysConfirm: true,
        });
    } finally {
        fs.rmSync(stagingRoot, { recursive: true, force: true });
    }
}

module.exports = {
    BUNDLE_FORMAT,
    BUNDLE_VERSION,
    BUNDLE_LIMITS,
    MANIFEST_NAME,
    BUNDLE_ROADMAP_NAME,
    LEARNOW_JSON_VERSION,
    TransferError,
    exportLearnNowJsonFile,
    exportPortableBundleFile,
    importLearnNowJsonFile,
    importPortableBundleFile,
    restoreSeedSet,
    replaceAssetUrlsWithDataUris,
};
