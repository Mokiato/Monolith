'use strict';

// Однократная миграция пользовательских данных LearnNow (roadmap.json) в SQLite Monolith.
// Модуль не зависит от Electron: пути источника и хранилище вложений передаёт main-процесс.
// Большой JSON читается потоково; base64-изображения сразу выгружаются во временные файлы
// и не удерживаются в памяти и не попадают в IPC/базу.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ensureLearningSchema, createLearningRepository } = require('../db/learning-repository');
const {
    AttachmentError,
    ensureAttachmentSchema,
    inspectImage,
} = require('../attachments/attachment-store');
const { StreamingJsonReader, JsonStreamError } = require('./streaming-json');

const MIGRATION_NAME = 'learnnow';
const LEARNOW_JS_PREFIX = 'window.__ROADMAP_SEED__ = ';

const MARKDOWN_IMAGE_RE = /!\[([^\]\r\n]*)\]\(\s*([^)\s]+)(\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
const HTML_IMG_QUOTED_RE = /(<img\b[^>]*?\bsrc\s*=\s*)(["'])(data:image\/[^"']+)\2/gi;
const HTML_IMG_UNQUOTED_RE = /(<img\b[^>]*?\bsrc\s*=\s*)(data:image\/[^\s>]+)/gi;
const DATA_URI_RE = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

class MigrationError extends Error {
    constructor(code, message, details) {
        super(message);
        this.name = 'MigrationError';
        this.code = code;
        this.details = details || {};
    }
}

class SourceError extends MigrationError {
    constructor(code, message, details) {
        super(code, message, details);
        this.name = 'SourceError';
    }
}

function ensureMigrationSchema(db) {
    if (!db || typeof db.run !== 'function' || typeof db.transaction !== 'function') {
        throw new Error('migration schema requires a database adapter');
    }

    db.transaction(() => {
        db.run(`
            CREATE TABLE IF NOT EXISTS learning_migrations (
                name TEXT PRIMARY KEY,
                status TEXT NOT NULL,
                source_kind TEXT NOT NULL,
                source_file TEXT,
                source_sha256 TEXT NOT NULL,
                source_size INTEGER NOT NULL DEFAULT 0,
                node_count INTEGER NOT NULL DEFAULT 0,
                link_count INTEGER NOT NULL DEFAULT 0,
                chapter_count INTEGER NOT NULL DEFAULT 0,
                attachment_count INTEGER NOT NULL DEFAULT 0,
                completed_at TEXT NOT NULL,
                details_json TEXT NOT NULL DEFAULT '{}'
            )
        `);
    });
}

function isObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
}

function setOwn(obj, key, value) {
    if (key === '__proto__') {
        Object.defineProperty(obj, key, {
            value,
            enumerable: true,
            writable: true,
            configurable: true,
        });
    } else {
        obj[key] = value;
    }
}

function parseJsonObjectResult(value) {
    if (value === null || value === undefined) return { value: {}, corrupted: false };
    if (typeof value === 'string' && value.trim() === '') return { value: {}, corrupted: false };
    try {
        const parsed = typeof value === 'string' ? JSON.parse(value) : value;
        if (!isObject(parsed)) return { value: {}, corrupted: true };
        return { value: parsed, corrupted: false };
    } catch (_) {
        return { value: {}, corrupted: true };
    }
}

function parseJsonObject(value) {
    return parseJsonObjectResult(value).value;
}

function mapMarker(row) {
    if (!row) return null;
    const detailsResult = parseJsonObjectResult(row.details_json);
    const marker = {
        name: row.name,
        status: row.status,
        sourceKind: row.source_kind,
        sourceFile: row.source_file,
        sourceHash: row.source_sha256,
        sourceSize: row.source_size,
        counts: {
            nodes: row.node_count,
            links: row.link_count,
            chapters: row.chapter_count,
            attachments: row.attachment_count,
        },
        completedAt: row.completed_at,
        details: detailsResult.value,
    };
    if (detailsResult.corrupted) marker.detailsCorrupted = true;
    return marker;
}

function getMigrationMarker(db) {
    if (!db || typeof db.get !== 'function') return null;
    return mapMarker(db.get('SELECT * FROM learning_migrations WHERE name = ?', [MIGRATION_NAME]));
}

function graphCounts(db) {
    const nodes = Number(db.get('SELECT COUNT(*) AS count FROM learning_nodes').count);
    const links = Number(db.get('SELECT COUNT(*) AS count FROM learning_links').count);
    const chapters = Number(db.get('SELECT COUNT(*) AS count FROM learning_chapters').count);
    return { nodes, links, chapters };
}

function isExistingFile(filePath) {
    try {
        return fs.statSync(filePath).isFile();
    } catch (_) {
        return false;
    }
}

function findUserCandidate(userDataDirs) {
    for (const dir of userDataDirs) {
        if (!dir) continue;
        const mainPath = path.join(dir, 'roadmap.json');
        const backupPath = path.join(dir, 'roadmap.backup.json');
        const hasMain = isExistingFile(mainPath);
        const hasBackup = isExistingFile(backupPath);
        if (hasMain || hasBackup) {
            return { mainPath, backupPath, hasMain, hasBackup };
        }
    }
    return null;
}

function createParseContext(stagingDir, parseOptions) {
    const images = [];
    const imageBySha = new Map();
    const nonce = crypto.randomBytes(8).toString('hex');
    const tokenRegex = new RegExp(`\\u0000MONOIMG-${nonce}-([a-f0-9]{64})\\u0000`, 'g');
    const assetImages =
        parseOptions && parseOptions.assetImages instanceof Map ? parseOptions.assetImages : null;

    function tokenFor(sha256) {
        return `\u0000MONOIMG-${nonce}-${sha256}\u0000`;
    }

    function registerAssetUrl(assetId) {
        const id = String(assetId || '').toLowerCase();
        const entry = assetImages ? assetImages.get(id) : null;
        if (!entry || typeof entry.sha256 !== 'string' || typeof entry.tempPath !== 'string') {
            throw new SourceError(
                'source_invalid',
                `Ссылка на вложение ${id || '(без id)'} отсутствует в описании импорта`,
                { reason: 'missing_attachment' }
            );
        }
        context.imageOccurrences += 1;
        if (!imageBySha.has(entry.sha256)) {
            const stored = {
                sha256: entry.sha256,
                tempPath: entry.tempPath,
                size: entry.size,
                mime: entry.mime,
                ext: entry.ext,
                originalName: entry.originalName,
            };
            images.push(stored);
            imageBySha.set(entry.sha256, stored);
        }
        return tokenFor(entry.sha256);
    }

    function registerDataUri(uri) {
        const match = DATA_URI_RE.exec(String(uri).trim());
        if (!match) {
            throw new SourceError('source_invalid', 'Встроенное изображение имеет некорректный data:image URI', {
                reason: 'embedded_image_invalid',
            });
        }
        const declaredMime = match[1].toLowerCase();
        const b64 = match[2];
        if (!b64 || b64.length % 4 !== 0 || !BASE64_RE.test(b64)) {
            throw new SourceError('source_invalid', 'Встроенное изображение содержит некорректный base64', {
                reason: 'embedded_image_invalid',
            });
        }

        const buffer = Buffer.from(b64, 'base64');
        if (!buffer.length) {
            throw new SourceError('source_invalid', 'Встроенное изображение пусто', {
                reason: 'embedded_image_invalid',
            });
        }

        const info = inspectImage(buffer);
        if (info && info.corrupted) {
            throw new SourceError('source_invalid', 'Встроенное изображение повреждено', {
                reason: 'embedded_image_corrupted',
            });
        }
        if (!info) {
            throw new SourceError(
                'source_invalid',
                `Встроенный формат изображения не поддерживается хранилищем вложений (${declaredMime})`,
                { reason: 'embedded_image_unsupported' }
            );
        }

        const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
        context.imageOccurrences += 1;

        if (!imageBySha.has(sha256)) {
            const seq = images.length + 1;
            const tempPath = path.join(
                stagingDir,
                `img-${String(seq).padStart(4, '0')}${info.ext}`
            );
            try {
                fs.writeFileSync(tempPath, buffer, { flag: 'wx', mode: 0o600 });
            } catch (err) {
                throw new MigrationError(
                    'staging_failed',
                    'Не удалось подготовить временный файл вложения для миграции',
                    { cause: err && err.message ? err.message : String(err) }
                );
            }
            const entry = {
                sha256,
                tempPath,
                size: buffer.length,
                mime: info.mime,
                ext: info.ext,
                originalName: `learnnow-image-${seq}${info.ext}`,
            };
            images.push(entry);
            imageBySha.set(sha256, entry);
        }

        return tokenFor(sha256);
    }

    const context = {
        stagingDir,
        images,
        imageBySha,
        tokenRegex,
        imageOccurrences: 0,
        assetImages,
        rewriteAssetUrls: !!assetImages,
        registerDataUri,
        registerAssetUrl,
        tokenFor,
    };
    return context;
}

function rewriteChapterContent(content, ctx) {
    if (typeof content !== 'string') return content;
    let out = content;

    // Портативный bundle Monolith ссылается на бинарные вложения из архива
    // через monolith-asset://att-...; заменяем их теми же токенами, что и data:image.
    if (ctx.rewriteAssetUrls && /monolith-asset:/i.test(out)) {
        out = out.replace(/monolith-asset:\/\/(att-[a-f0-9]{32})/gi, (_match, assetId) =>
            ctx.registerAssetUrl(assetId)
        );
        if (/monolith-asset:/i.test(out)) {
            throw new SourceError('source_invalid', 'Глава содержит некорректную ссылку на вложение', {
                reason: 'invalid_attachment_url',
            });
        }
    }

    if (!/data:image\//i.test(out)) return out;

    out = out.replace(MARKDOWN_IMAGE_RE, (match, alt, uri, title) => {
        if (!/^data:image\//i.test(uri)) return match;
        const token = ctx.registerDataUri(uri);
        return `![${alt}](${token}${title || ''})`;
    });

    if (/data:image\//i.test(out)) {
        out = out.replace(HTML_IMG_QUOTED_RE, (_match, prefix, quote, uri) => {
            const token = ctx.registerDataUri(uri);
            return `${prefix}${quote}${token}${quote}`;
        });
        out = out.replace(HTML_IMG_UNQUOTED_RE, (_match, prefix, uri) => {
            const token = ctx.registerDataUri(uri);
            return `${prefix}${token}`;
        });
    }

    return out;
}

async function streamArray(reader, itemDepth, readItem, onItem) {
    await reader.expect('[');
    if ((await reader.peekNonWs()) === ']') {
        await reader.expect(']');
        return;
    }

    let index = 0;
    for (;;) {
        const item = await readItem(itemDepth, index);
        onItem(item, index);
        index += 1;

        const sep = await reader.peekNonWs();
        if (sep === ',') {
            await reader.expect(',');
            continue;
        }
        if (sep === ']') {
            await reader.expect(']');
            return;
        }
        throw new SourceError('source_invalid', 'Некорректный массив в файле LearnNow', {
            reason: 'invalid_structure',
        });
    }
}

function normalizeChapterForParse(raw, ctx) {
    if (!isObject(raw)) {
        throw new SourceError('source_invalid', 'Глава в файле LearnNow должна быть объектом', {
            reason: 'invalid_structure',
        });
    }
    const chapter = { ...raw };
    if (typeof chapter.content === 'string') {
        chapter.content = rewriteChapterContent(chapter.content, ctx);
    }
    return chapter;
}

async function parseNodeObject(reader, depth, ctx) {
    await reader.expect('{');

    const node = {};
    let chapters = null;

    if ((await reader.peekNonWs()) === '}') {
        await reader.expect('}');
        node.chapters = [];
        return node;
    }

    for (;;) {
        const key = await reader.readKey();

        if (key === 'chapters') {
            if (chapters !== null) {
                throw new SourceError('source_invalid', 'Поле chapters встречается в вершине повторно', {
                    reason: 'invalid_structure',
                });
            }
            if ((await reader.peekNonWs()) !== '[') {
                throw new SourceError('source_invalid', 'Поле chapters должно быть массивом', {
                    reason: 'invalid_structure',
                });
            }
            chapters = [];
            await streamArray(
                reader,
                depth + 1,
                (itemDepth) => reader.parseValue(itemDepth),
                (rawChapter) => {
                    chapters.push(normalizeChapterForParse(rawChapter, ctx));
                }
            );
        } else {
            setOwn(node, key, await reader.parseValue(depth + 1));
        }

        const sep = await reader.peekNonWs();
        if (sep === ',') {
            await reader.expect(',');
            continue;
        }
        if (sep === '}') {
            await reader.expect('}');
            break;
        }
        throw new SourceError('source_invalid', 'Некорректный объект вершины в файле LearnNow', {
            reason: 'invalid_structure',
        });
    }

    node.chapters = chapters || [];
    return node;
}

function finalizeParsedGraph(parsed) {
    if (
        isObject(parsed.root) &&
        hasOwn(parsed.root, 'version') &&
        parsed.root.version !== undefined &&
        parsed.root.version !== null &&
        Number(parsed.root.version) !== 1
    ) {
        throw new SourceError('unsupported_version', 'Поддерживается только формат LearnNow JSON версии 1', {
            reason: 'unsupported_version',
        });
    }

    const nodeIds = new Set();
    let chapterCount = 0;

    parsed.nodes.forEach((node, nodeIndex) => {
        const rawId = node.id;
        const id = rawId === undefined || rawId === null || String(rawId) === ''
            ? `n_import_${nodeIndex}`
            : String(rawId);
        if (nodeIds.has(id)) {
            throw new SourceError('source_invalid', `Повторяющийся ID вершины: ${id}`, {
                reason: 'duplicate_node_id',
            });
        }
        nodeIds.add(id);
        node.id = id;

        if (!Array.isArray(node.chapters)) {
            throw new SourceError('source_invalid', `Поле chapters вершины ${id} должно быть массивом`, {
                reason: 'invalid_structure',
            });
        }

        const chapterIds = new Set();
        node.chapters.forEach((chapter, chapterIndex) => {
            if (!isObject(chapter)) {
                throw new SourceError('source_invalid', `Глава вершины ${id} должна быть объектом`, {
                    reason: 'invalid_structure',
                });
            }
            const rawChapterId = chapter.id;
            const chapterId = rawChapterId === undefined || rawChapterId === null || String(rawChapterId) === ''
                ? `c_import_${nodeIndex}_${chapterIndex}`
                : String(rawChapterId);
            if (chapterIds.has(chapterId)) {
                throw new SourceError(
                    'source_invalid',
                    `Повторяющийся ID главы ${chapterId} в вершине ${id}`,
                    { reason: 'duplicate_chapter_id' }
                );
            }
            chapterIds.add(chapterId);
            chapter.id = chapterId;
            chapterCount += 1;
        });
    });

    const linkIds = new Set();
    parsed.links.forEach((link, index) => {
        if (!isObject(link)) {
            throw new SourceError('source_invalid', 'Связь в файле LearnNow должна быть объектом', {
                reason: 'invalid_structure',
            });
        }
        const rawId = link.id;
        const id = rawId === undefined || rawId === null || String(rawId) === ''
            ? `e_import_${index}`
            : String(rawId);
        if (linkIds.has(id)) {
            throw new SourceError('source_invalid', `Повторяющийся ID связи: ${id}`, {
                reason: 'duplicate_link_id',
            });
        }
        linkIds.add(id);
        link.id = id;

        const rawFrom = hasOwn(link, 'from') ? link.from : link.fromNodeId;
        const rawTo = hasOwn(link, 'to') ? link.to : link.toNodeId;
        const from = rawFrom === undefined || rawFrom === null ? '' : String(rawFrom);
        const to = rawTo === undefined || rawTo === null ? '' : String(rawTo);
        if (!from || !to) {
            throw new SourceError('source_invalid', `Связь ${id} не содержит from/to`, {
                reason: 'invalid_link',
            });
        }
        if (!nodeIds.has(from)) {
            throw new SourceError('source_invalid', `Связь ${id} ссылается на отсутствующую вершину ${from}`, {
                reason: 'invalid_link',
            });
        }
        if (!nodeIds.has(to)) {
            throw new SourceError('source_invalid', `Связь ${id} ссылается на отсутствующую вершину ${to}`, {
                reason: 'invalid_link',
            });
        }
    });

    parsed.counts = {
        nodes: parsed.nodes.length,
        links: parsed.links.length,
        chapters: chapterCount,
    };
}

async function parseRoadmapFile(filePath, options) {
    const label = options.label || path.basename(filePath);
    const stream = fs.createReadStream(filePath);
    const reader = new StreamingJsonReader(stream, {
        hash: crypto.createHash('sha256'),
        stripPrefix: options.stripPrefix || null,
    });
    const ctx = createParseContext(options.stagingDir, { assetImages: options.assetImages });
    const root = {};
    const nodes = [];
    const links = [];
    let sawNodes = false;
    let sawLinks = false;

    try {
        await reader.expect('{');

        if ((await reader.peekNonWs()) !== '}') {
            for (;;) {
                const key = await reader.readKey();
                if (key === 'nodes' || key === 'links') {
                    if (key === 'nodes' && sawNodes) {
                        throw new SourceError('source_invalid', 'Поле nodes встречается повторно', {
                            reason: 'invalid_structure',
                        });
                    }
                    if (key === 'links' && sawLinks) {
                        throw new SourceError('source_invalid', 'Поле links встречается повторно', {
                            reason: 'invalid_structure',
                        });
                    }
                    if ((await reader.peekNonWs()) !== '[') {
                        throw new SourceError('source_invalid', `Поле ${key} должно быть массивом`, {
                            reason: 'invalid_structure',
                        });
                    }

                    if (key === 'nodes') {
                        sawNodes = true;
                        await streamArray(
                            reader,
                            2,
                            (itemDepth) => parseNodeObject(reader, itemDepth, ctx),
                            (node) => {
                                nodes.push(node);
                            }
                        );
                    } else {
                        sawLinks = true;
                        await streamArray(
                            reader,
                            2,
                            (itemDepth) => reader.parseValue(itemDepth),
                            (link) => {
                                links.push(link);
                            }
                        );
                    }
                } else {
                    setOwn(root, key, await reader.parseValue(1));
                }

                const sep = await reader.peekNonWs();
                if (sep === ',') {
                    await reader.expect(',');
                    continue;
                }
                if (sep === '}') {
                    await reader.expect('}');
                    break;
                }
                throw new SourceError('source_invalid', 'Некорректная структура корневого объекта roadmap', {
                    reason: 'invalid_structure',
                });
            }
        } else {
            await reader.expect('}');
        }

        if (!sawNodes || !sawLinks) {
            throw new SourceError('source_invalid', 'Файл roadmap не содержит массивов nodes и links', {
                reason: 'invalid_structure',
            });
        }
        if (options.allowTrailingSemicolon) await reader.consumeOptionalSemicolon();
        await reader.expectEnd();

        const sourceHash = reader.hash.digest('hex');
        const sourceSize = reader.bytesRead;
        const parsed = {
            root,
            nodes,
            links,
            images: ctx.images,
            imageBySha: ctx.imageBySha,
            tokenRegex: ctx.tokenRegex,
            tokenFor: ctx.tokenFor,
            imageOccurrences: ctx.imageOccurrences,
            sourceHash,
            sourceSize,
        };
        finalizeParsedGraph(parsed);
        return parsed;
    } catch (err) {
        reader.destroy();
        if (err instanceof MigrationError) throw err;
        if (err instanceof JsonStreamError) {
            throw new SourceError('source_invalid', `Файл ${label} повреждён: некорректный JSON`, {
                reason: 'invalid_json',
                detail: err.message,
            });
        }
        throw new SourceError('source_invalid', `Не удалось прочитать файл ${label}`, {
            reason: 'read_error',
            detail: err && err.message ? err.message : String(err),
        });
    } finally {
        try {
            stream.destroy();
        } catch (_) {}
    }
}

async function parseSourceAttempt(attempt, stagingRoot) {
    const dir = fs.mkdtempSync(path.join(stagingRoot, 'attempt-'));
    try {
        return await parseRoadmapFile(attempt.filePath, {
            label: attempt.label,
            stagingDir: dir,
            stripPrefix: attempt.isJs ? LEARNOW_JS_PREFIX : null,
            allowTrailingSemicolon: !!attempt.isJs,
        });
    } catch (err) {
        fs.rmSync(dir, { recursive: true, force: true });
        throw err;
    }
}

function chapterOwnerId(nodeId, chapterId) {
    return `${nodeId}:${chapterId}`;
}

function cleanupCreatedFiles(db, attachmentStore, storageKeys) {
    for (const storageKey of storageKeys) {
        try {
            const row = db.get('SELECT 1 AS present FROM attachments WHERE storage_key = ?', [storageKey]);
            if (row) continue;
            const filePath = attachmentStore.resolveStoragePath(storageKey);
            if (!filePath) continue;
            fs.rmSync(filePath, { force: true });
            try {
                fs.rmdirSync(path.dirname(filePath));
            } catch (_) {}
        } catch (_) {}
    }
}

function commitParsed(options) {
    const { db, attachmentStore, parsed, nowIso } = options;
    const repo = createLearningRepository(db);
    const createdFiles = [];
    const urlBySha = new Map();
    let deduplicatedAttachments = 0;

    try {
        db.transaction(() => {
            for (const image of parsed.images) {
                let buffer;
                try {
                    buffer = fs.readFileSync(image.tempPath);
                } catch (err) {
                    throw new MigrationError(
                        'staging_failed',
                        'Не удалось прочитать подготовленное изображение для миграции',
                        { cause: err && err.message ? err.message : String(err) }
                    );
                }

                const attachment = attachmentStore.importBuffer(buffer, {
                    originalName: image.originalName,
                });
                if (attachment.deduplicated) deduplicatedAttachments += 1;
                else createdFiles.push(attachment.storageKey);

                image.attachmentId = attachment.id;
                urlBySha.set(image.sha256, attachment.url);
            }

            const metaInput = {
                ...parsed.root,
                sourceFormat: parsed.sourceFormat || 'learnnow-json',
                importedAt: nowIso,
            };
            repo.setMeta(metaInput);

            for (const node of parsed.nodes) {
                const { chapters, ...nodeInput } = node;
                repo.createNode(nodeInput);

                for (const chapter of chapters) {
                    const usedShas = new Set();
                    const chapterInput = { ...chapter };

                    if (typeof chapterInput.content === 'string' && chapterInput.content.includes('\u0000MONOIMG-')) {
                        chapterInput.content = chapterInput.content.replace(parsed.tokenRegex, (_token, sha256) => {
                            const url = urlBySha.get(sha256);
                            if (!url) {
                                throw new MigrationError(
                                    'missing_attachment',
                                    'В содержимом главы осталась ссылка на не перенесённое изображение'
                                );
                            }
                            usedShas.add(sha256);
                            return url;
                        });
                    }

                    const inserted = repo.createChapter(node.id, chapterInput);
                    for (const sha256 of usedShas) {
                        const image = parsed.imageBySha.get(sha256);
                        attachmentStore.addReference(image.attachmentId, {
                            ownerType: 'learning_chapter',
                            ownerId: chapterOwnerId(node.id, inserted.id),
                            field: 'content',
                        });
                    }
                }
            }

            for (const link of parsed.links) {
                repo.createLink(link);
            }

            const details = {
                imageOccurrences: parsed.imageOccurrences,
                uniqueImages: parsed.images.length,
                deduplicatedAttachments,
                ...(isObject(parsed.detailsExtra) ? parsed.detailsExtra : {}),
            };
            if (parsed.fallbackFailures && parsed.fallbackFailures.length) {
                details.fallbackFailures = parsed.fallbackFailures;
            }

            db.run(
                `INSERT INTO learning_migrations
                    (name, status, source_kind, source_file, source_sha256, source_size,
                     node_count, link_count, chapter_count, attachment_count, completed_at, details_json)
                 VALUES (?, 'completed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(name) DO UPDATE SET
                    status = excluded.status,
                    source_kind = excluded.source_kind,
                    source_file = excluded.source_file,
                    source_sha256 = excluded.source_sha256,
                    source_size = excluded.source_size,
                    node_count = excluded.node_count,
                    link_count = excluded.link_count,
                    chapter_count = excluded.chapter_count,
                    attachment_count = excluded.attachment_count,
                    completed_at = excluded.completed_at,
                    details_json = excluded.details_json`,
                [
                    MIGRATION_NAME,
                    parsed.sourceKind,
                    parsed.sourceLabel,
                    parsed.sourceHash,
                    parsed.sourceSize,
                    parsed.counts.nodes,
                    parsed.counts.links,
                    parsed.counts.chapters,
                    parsed.images.length,
                    nowIso,
                    JSON.stringify(details),
                ]
            );
        });
    } catch (err) {
        cleanupCreatedFiles(db, attachmentStore, createdFiles);
        throw err;
    }

    return {
        counts: {
            nodes: parsed.counts.nodes,
            links: parsed.counts.links,
            chapters: parsed.counts.chapters,
            attachments: parsed.images.length,
        },
    };
}

/**
 * Выполняет однократную миграцию LearnNow.
 * Возвращает статус (не бросает ожидаемые ошибки источника/импорта):
 * migrated | already_migrated | conflict | no_source | error.
 */
async function runLearnNowMigration(options) {
    const opts = options || {};
    const db = opts.db;
    const attachmentStore = opts.attachmentStore;

    if (!db || typeof db.get !== 'function' || typeof db.all !== 'function' || typeof db.run !== 'function') {
        throw new TypeError('learnnow migration requires a database adapter');
    }
    if (!attachmentStore || typeof attachmentStore.importBuffer !== 'function') {
        throw new TypeError('learnnow migration requires an attachment store');
    }

    ensureLearningSchema(db);
    ensureAttachmentSchema(db);
    ensureMigrationSchema(db);

    const marker = getMigrationMarker(db);
    if (marker) {
        return {
            status: 'already_migrated',
            marker,
            sourceKind: marker.sourceKind,
            sourceFile: marker.sourceFile,
            sourceHash: marker.sourceHash,
            counts: marker.counts,
        };
    }

    const userDataDirs = Array.isArray(opts.userDataDirs) ? opts.userDataDirs.filter(Boolean) : [];
    const seedFiles = Array.isArray(opts.seedFiles) ? opts.seedFiles.filter(Boolean) : [];
    const userCandidate = findUserCandidate(userDataDirs);
    const existingSeedFiles = userCandidate ? [] : seedFiles.filter(isExistingFile);

    if (!userCandidate && existingSeedFiles.length === 0) {
        return {
            status: 'no_source',
            message: 'Пользовательские данные LearnNow и поставляемый стартовый набор не найдены',
        };
    }

    const existingGraph = graphCounts(db);
    if (existingGraph.nodes + existingGraph.links + existingGraph.chapters > 0) {
        return {
            status: 'conflict',
            message: 'В базе Monolith уже есть учебный граф. Автоматическая миграция остановлена, данные не изменены.',
            counts: existingGraph,
        };
    }

    const nowValue = typeof opts.now === 'function' ? opts.now() : new Date();
    const nowIso = nowValue instanceof Date ? nowValue.toISOString() : String(nowValue);

    let stagingRoot;
    try {
        stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'monolith-learnnow-'));
    } catch (err) {
        return {
            status: 'error',
            code: 'staging_failed',
            message: 'Не удалось создать временный каталог для миграции LearnNow',
            details: { cause: err && err.message ? err.message : String(err) },
        };
    }

    try {
        const failures = [];
        let parsed = null;

        if (userCandidate) {
            const attempts = [];
            if (userCandidate.hasMain) {
                attempts.push({ filePath: userCandidate.mainPath, kind: 'user_main', label: 'roadmap.json', isJs: false });
            }
            if (userCandidate.hasBackup) {
                attempts.push({
                    filePath: userCandidate.backupPath,
                    kind: 'user_backup',
                    label: 'roadmap.backup.json',
                    isJs: false,
                });
            }

            for (const attempt of attempts) {
                try {
                    parsed = await parseSourceAttempt(attempt, stagingRoot);
                    parsed.sourceKind = attempt.kind;
                    parsed.sourceLabel = attempt.label;
                    parsed.fallbackFailures = failures.slice();
                    break;
                } catch (err) {
                    if (!(err instanceof SourceError)) throw err;
                    failures.push({
                        source: attempt.label,
                        reason: err.details && err.details.reason ? err.details.reason : 'source_invalid',
                        message: err.message,
                    });
                }
            }

            if (!parsed) {
                return {
                    status: 'error',
                    code: 'source_invalid',
                    message: 'Не удалось импортировать пользовательские данные LearnNow. Исходные файлы не изменены; исправьте файл или восстановите резервную копию и повторите миграцию.',
                    details: { failures },
                };
            }
        } else {
            for (const seedFile of existingSeedFiles) {
                const isJs = !/\.json$/i.test(seedFile);
                const attempt = {
                    filePath: seedFile,
                    kind: 'bundled_seed',
                    label: path.basename(seedFile),
                    isJs,
                };
                try {
                    parsed = await parseSourceAttempt(attempt, stagingRoot);
                    parsed.sourceKind = attempt.kind;
                    parsed.sourceLabel = attempt.label;
                    parsed.fallbackFailures = failures.slice();
                    break;
                } catch (err) {
                    if (!(err instanceof SourceError)) throw err;
                    failures.push({
                        source: attempt.label,
                        reason: err.details && err.details.reason ? err.details.reason : 'source_invalid',
                        message: err.message,
                    });
                }
            }

            if (!parsed) {
                return {
                    status: 'error',
                    code: 'seed_invalid',
                    message: 'Поставляемый стартовый набор LearnNow повреждён и не может быть импортирован.',
                    details: { failures },
                };
            }
        }

        commitParsed({ db, attachmentStore, parsed, nowIso });
        const committedMarker = getMigrationMarker(db);
        return {
            status: 'migrated',
            marker: committedMarker,
            sourceKind: parsed.sourceKind,
            sourceFile: parsed.sourceLabel,
            sourceHash: parsed.sourceHash,
            counts: committedMarker ? committedMarker.counts : null,
        };
    } catch (err) {
        if (err instanceof AttachmentError) {
            return {
                status: 'error',
                code: err.code,
                message: err.message,
                details: { stage: 'attachments' },
            };
        }
        if (err instanceof MigrationError) {
            return {
                status: 'error',
                code: err.code,
                message: err.message,
                details: err.details,
            };
        }
        return {
            status: 'error',
            code: 'import_failed',
            message: `Не удалось импортировать данные LearnNow: ${err && err.message ? err.message : String(err)}`,
            details: { stage: 'import' },
        };
    } finally {
        fs.rmSync(stagingRoot, { recursive: true, force: true });
    }
}

function clearLearningGraph(db) {
    // Явно удаляем связанные таблицы: foreign_keys в унаследованной базе может быть выключен.
    db.run("DELETE FROM attachment_refs WHERE owner_type = 'learning_chapter'");
    db.run('DELETE FROM learning_entity_links');
    db.run('DELETE FROM learning_links');
    db.run('DELETE FROM learning_chapters');
    db.run('DELETE FROM learning_nodes');
    db.run('DELETE FROM learning_meta WHERE id = 1');
}

/**
 * Явная замена учебного графа подготовленным (распарсенным/провалидированным) импортом.
 * Используется только после подтверждения пользователя и создания точки восстановления.
 */
function replaceParsedGraph(options) {
    const { db, attachmentStore, parsed, nowIso } = options;
    if (!db || typeof db.transaction !== 'function') {
        throw new TypeError('replaceParsedGraph requires a database adapter');
    }
    ensureLearningSchema(db);
    ensureAttachmentSchema(db);
    ensureMigrationSchema(db);

    let result;

    db.transaction(() => {
        clearLearningGraph(db);
        result = commitParsed({ db, attachmentStore, parsed, nowIso });
    });
    return result;
}

module.exports = {
    MIGRATION_NAME,
    LEARNOW_JS_PREFIX,
    MigrationError,
    SourceError,
    AttachmentError,
    ensureMigrationSchema,
    getMigrationMarker,
    createParseContext,
    parseRoadmapFile,
    finalizeParsedGraph,
    commitParsed,
    clearLearningGraph,
    replaceParsedGraph,
    runLearnNowMigration,
};
