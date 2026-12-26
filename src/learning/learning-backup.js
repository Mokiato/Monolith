'use strict';

// Атомарные точки восстановления Monolith с учебным графом и вложениями.
// Модуль не зависит от Electron: пути, адаптер БД и хранилище вложений передаёт main-процесс.
// Снимок создаётся во временном каталоге .tmp-*, проверяется (БД через quick_check,
// вложения по размеру и sha256) и только после этого атомарно переименовывается в
// готовый backup-* с manifest.json со статусом ready.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const BACKUP_FORMAT = 'monolith-learning-backup';
const BACKUP_VERSION = 1;
const READY_STATUS = 'ready';
const DB_FILE_NAME = 'monolith.db';
const MANIFEST_FILE_NAME = 'manifest.json';
const TEMP_PREFIX = '.tmp-';
const DEFAULT_KEEP = 10;
const STALE_TEMP_MS = 60 * 60 * 1000;

class BackupError extends Error {
    constructor(code, message, details) {
        super(message);
        this.name = 'BackupError';
        this.code = code;
        this.details = details || {};
    }
}

function sha256File(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const stream = fs.createReadStream(filePath);
        stream.on('error', reject);
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('end', () => resolve(hash.digest('hex')));
    });
}

function fsyncFile(filePath) {
    let fd = null;
    try {
        fd = fs.openSync(filePath, 'r');
        fs.fsyncSync(fd);
    } catch (_) {
        // На Windows/некоторых ФС fsync файла может быть недоступен; атомарность
        // обеспечивается записью во временный файл и переименованием.
    } finally {
        if (fd !== null) {
            try {
                fs.closeSync(fd);
            } catch (_) {}
        }
    }
}

function copyFileDurable(src, dest) {
    fs.copyFileSync(src, dest);
    fsyncFile(dest);
}

function isSafeRelativePath(value) {
    if (typeof value !== 'string' || !value || value.length > 512) return false;
    if (value.includes('\\') || value.includes('\u0000') || value.includes(':')) return false;
    if (value.startsWith('/') || value.endsWith('/')) return false;
    const parts = value.split('/');
    if (!parts.length) return false;
    for (const part of parts) {
        if (!part || part === '.' || part === '..') return false;
        if (!/^[A-Za-z0-9._-]+$/.test(part)) return false;
    }
    return true;
}

function isSafeExtraPath(value) {
    if (typeof value !== 'string' || !value || value.length > 1024) return false;
    if (value.includes('\\') || value.includes('\u0000') || value.includes(':')) return false;
    if (value.startsWith('/') || value.endsWith('/')) return false;
    const parts = value.split('/');
    if (!parts.length) return false;
    for (const part of parts) {
        if (!part || part === '.' || part === '..') return false;
        for (let i = 0; i < part.length; i += 1) {
            const code = part.charCodeAt(i);
            if (code < 32 || code === 127) return false;
        }
    }
    return true;
}

function resolveUnder(rootDir, relativePath, allowExtraPath) {
    const safe = allowExtraPath ? isSafeExtraPath(relativePath) : isSafeRelativePath(relativePath);
    if (!safe) return null;
    const root = path.resolve(rootDir);
    const absolute = path.resolve(root, ...relativePath.split('/'));
    if (absolute === root || !absolute.startsWith(root + path.sep)) return null;
    return absolute;
}

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizeIsoDate(value) {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) {
        throw new BackupError('backup_failed', 'Некорректная дата точки восстановления');
    }
    return date.toISOString();
}

async function defaultBackupDatabase(db, destPath) {
    const raw = db && db.raw;
    if (!raw || typeof raw.backup !== 'function') {
        throw new BackupError(
            'db_backup_unavailable',
            'Адаптер базы данных не поддерживает безопасное резервное копирование (raw.backup)'
        );
    }
    // better-sqlite3 backup() — потоковый WAL-safe снимок без остановки записи.
    await raw.backup(destPath);
}

function defaultVerifyDatabaseFile(filePath) {
    let Database;
    try {
        // Ленивая загрузка: в тестах модуль используется с инъекцией проверки.
        Database = require('better-sqlite3');
    } catch (err) {
        throw new BackupError('db_verify_unavailable', 'Не удалось загрузить драйвер проверки базы данных', {
            cause: err && err.message ? err.message : String(err),
        });
    }
    let handle = null;
    try {
        handle = new Database(filePath, { readonly: true, fileMustExist: true });
        const result = handle.pragma('quick_check', { simple: true });
        return typeof result === 'string' && result.toLowerCase() === 'ok';
    } catch (_) {
        return false;
    } finally {
        if (handle) {
            try {
                handle.close();
            } catch (_) {}
        }
    }
}

function validateAttachmentEntry(entry) {
    if (!isPlainObject(entry)) return false;
    if (typeof entry.attachmentId !== 'string' || !/^att-[a-f0-9]{32}$/.test(entry.attachmentId)) return false;
    if (typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) return false;
    if (typeof entry.mime !== 'string' || !entry.mime) return false;
    if (!Number.isSafeInteger(entry.size) || entry.size <= 0) return false;
    if (!isSafeRelativePath(entry.path) || !entry.path.startsWith('attachments/')) return false;
    if (typeof entry.storageKey !== 'string' || entry.storageKey !== entry.path) return false;
    if (entry.originalName !== null && entry.originalName !== undefined && typeof entry.originalName !== 'string') {
        return false;
    }
    return true;
}

function validateManifest(value) {
    if (!isPlainObject(value)) return false;
    if (value.format !== BACKUP_FORMAT || value.version !== BACKUP_VERSION) return false;
    if (value.status !== READY_STATUS) return false;
    if (typeof value.name !== 'string' || !isSafeRelativePath(value.name)) return false;
    if (typeof value.createdAt !== 'string' || !value.createdAt) return false;
    if (!isPlainObject(value.database)) return false;
    if (value.database.path !== DB_FILE_NAME) return false;
    if (!Number.isSafeInteger(value.database.size) || value.database.size <= 0) return false;
    if (typeof value.database.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.database.sha256)) return false;
    if (!Array.isArray(value.attachments)) return false;

    const seenPaths = new Set();
    for (const entry of value.attachments) {
        if (!validateAttachmentEntry(entry)) return false;
        if (seenPaths.has(entry.path)) return false;
        seenPaths.add(entry.path);
    }

    // Файлы uploads вне content-addressed хранилища (например, картинки заметок
    // и старые вложения): перечисляются в manifest и проверяются так же строго.
    const legacyFiles = value.legacyFiles === undefined ? [] : value.legacyFiles;
    if (!Array.isArray(legacyFiles)) return false;
    const seenLegacy = new Set();
    for (const entry of legacyFiles) {
        if (!isPlainObject(entry)) return false;
        if (!isSafeExtraPath(entry.path)) return false;
        if (entry.path === DB_FILE_NAME || entry.path === MANIFEST_FILE_NAME) return false;
        if (entry.path === 'attachments' || entry.path.startsWith('attachments/')) return false;
        if (typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) return false;
        if (!Number.isSafeInteger(entry.size) || entry.size <= 0) return false;
        if (seenLegacy.has(entry.path)) return false;
        seenLegacy.add(entry.path);
    }
    return true;
}

function collectLegacyUploadFiles(uploadsDir) {
    const root = path.resolve(String(uploadsDir || ''));
    const out = [];
    function walk(dir, relParts, isTop) {
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch (_) {
            return;
        }
        for (const entry of entries) {
            if (entry.isSymbolicLink()) continue;
            const nextParts = relParts.concat(entry.name);
            const rel = nextParts.join('/');
            if (entry.isDirectory()) {
                if (isTop && entry.name === 'attachments') continue;
                walk(path.join(dir, entry.name), nextParts, false);
                continue;
            }
            if (!entry.isFile()) continue;
            if (!isSafeExtraPath(rel)) continue;
            out.push({ rel, abs: path.join(dir, entry.name) });
        }
    }
    walk(root, [], true);
    out.sort((a, b) => a.rel.localeCompare(b.rel));
    return out;
}

function readManifestFile(dir) {
    try {
        const manifestPath = path.join(dir, MANIFEST_FILE_NAME);
        const stat = fs.statSync(manifestPath);
        if (!stat.isFile() || stat.size <= 0 || stat.size > 8 * 1024 * 1024) return null;
        const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        if (!validateManifest(parsed)) return null;
        return parsed;
    } catch (_) {
        return null;
    }
}

function listReadyBackupEntries(backupRoot) {
    let entries;
    try {
        entries = fs.readdirSync(backupRoot, { withFileTypes: true });
    } catch (_) {
        return [];
    }

    const ready = [];
    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith(TEMP_PREFIX)) continue;
        const dir = path.join(backupRoot, entry.name);
        const manifest = readManifestFile(dir);
        if (!manifest) continue;
        ready.push({ name: entry.name, dir, manifest });
    }

    ready.sort((a, b) => {
        const ta = Date.parse(a.manifest.createdAt) || 0;
        const tb = Date.parse(b.manifest.createdAt) || 0;
        if (tb !== ta) return tb - ta;
        return b.name.localeCompare(a.name);
    });
    return ready;
}

function listReadyBackups(backupRoot) {
    return listReadyBackupEntries(path.resolve(String(backupRoot || ''))).map((entry) => ({
        name: entry.name,
        dir: entry.dir,
        manifest: entry.manifest,
    }));
}

function pruneBackupDirs(backupRoot, keep, options) {
    const root = path.resolve(String(backupRoot || ''));
    const limit = Number.isInteger(keep) && keep > 0 ? keep : DEFAULT_KEEP;
    const ready = listReadyBackupEntries(root);
    const removed = [];

    for (const item of ready.slice(limit)) {
        try {
            fs.rmSync(item.dir, { recursive: true, force: true });
            removed.push(item.name);
        } catch (_) {}
    }

    // Подчищаем только заведомо устаревшие незавершённые каталоги, не мешая
    // параллельно идущему созданию снимка.
    const staleMs = Number(options && options.staleTempMs) || STALE_TEMP_MS;
    let entries = [];
    try {
        entries = fs.readdirSync(root, { withFileTypes: true });
    } catch (_) {}
    for (const entry of entries) {
        if (!entry.isDirectory() || !entry.name.startsWith(TEMP_PREFIX)) continue;
        const full = path.join(root, entry.name);
        try {
            const stat = fs.statSync(full);
            if (Date.now() - stat.mtimeMs >= staleMs) {
                fs.rmSync(full, { recursive: true, force: true });
                removed.push(entry.name);
            }
        } catch (_) {}
    }

    return { kept: ready.slice(0, limit).map((item) => item.name), removed };
}

function readAttachmentRows(db) {
    let hasTable = false;
    try {
        hasTable = !!db.get("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'attachments'");
    } catch (_) {
        hasTable = false;
    }
    if (!hasTable) return [];
    return db.all(
        'SELECT id, storage_key, mime, size, sha256, original_name FROM attachments ORDER BY storage_key, id'
    );
}

function createLearningBackupManager(options) {
    const opts = options || {};
    if (!opts.backupRoot) throw new TypeError('backup manager requires backupRoot');
    if (!opts.db) throw new TypeError('backup manager requires db adapter');

    const backupRoot = path.resolve(String(opts.backupRoot));
    const db = opts.db;
    const uploadsDir = opts.uploadsDir ? path.resolve(String(opts.uploadsDir)) : null;
    const keep = Number.isInteger(opts.keep) && opts.keep > 0 ? opts.keep : DEFAULT_KEEP;
    const now = typeof opts.now === 'function' ? opts.now : () => new Date();
    const backupDatabase =
        typeof opts.backupDatabase === 'function' ? opts.backupDatabase : defaultBackupDatabase;
    const verifyDatabaseFile =
        typeof opts.verifyDatabaseFile === 'function'
            ? opts.verifyDatabaseFile
            : defaultVerifyDatabaseFile;
    const linkFile = typeof opts.linkFile === 'function' ? opts.linkFile : (src, dest) => fs.linkSync(src, dest);
    const copyFile =
        typeof opts.copyFile === 'function' ? opts.copyFile : (src, dest) => copyFileDurable(src, dest);

    async function createBackup(createOptions) {
        const cOpts = createOptions || {};
        if (!uploadsDir) throw new BackupError('backup_unavailable', 'Не задан каталог вложений');

        const iso = normalizeIsoDate(now());
        const stamp = iso.replace(/[:.]/g, '-');
        const suffix = crypto.randomBytes(4).toString('hex');
        const name = `backup-${stamp}-${suffix}`;
        const finalDir = path.join(backupRoot, name);
        const tempDir = path.join(backupRoot, `${TEMP_PREFIX}${stamp}-${suffix}`);

        try {
            fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
            fs.mkdirSync(tempDir, { recursive: false, mode: 0o700 });
        } catch (err) {
            throw new BackupError('backup_failed', 'Не удалось подготовить каталог резервной копии', {
                cause: err && err.message ? err.message : String(err),
            });
        }

        try {
            // 1. WAL-safe снимок SQLite через db.raw.backup().
            const dbDest = path.join(tempDir, DB_FILE_NAME);
            try {
                await backupDatabase(db, dbDest);
            } catch (err) {
                if (err instanceof BackupError) throw err;
                throw new BackupError('backup_db_failed', 'Не удалось сохранить копию базы данных', {
                    cause: err && err.message ? err.message : String(err),
                });
            }

            let dbStat;
            try {
                dbStat = fs.statSync(dbDest);
            } catch (_) {
                throw new BackupError('backup_db_missing', 'Копия базы данных не была создана');
            }
            if (!dbStat.isFile() || dbStat.size <= 0) {
                throw new BackupError('backup_db_missing', 'Копия базы данных пуста или повреждена');
            }

            let dbQuickCheck;
            try {
                dbQuickCheck = await verifyDatabaseFile(dbDest);
            } catch (err) {
                if (err instanceof BackupError) throw err;
                throw new BackupError('backup_db_invalid', 'Не удалось проверить копию базы данных', {
                    cause: err && err.message ? err.message : String(err),
                });
            }
            if (dbQuickCheck !== true && dbQuickCheck !== 'ok') {
                throw new BackupError('backup_db_invalid', 'Копия базы данных не прошла проверку целостности');
            }
            const dbSha256 = await sha256File(dbDest);

            // 2. Вложения из content-addressed хранилища: hard link с fallback на копирование.
            let rows;
            try {
                rows = readAttachmentRows(db);
            } catch (err) {
                throw new BackupError('backup_db_failed', 'Не удалось прочитать список вложений', {
                    cause: err && err.message ? err.message : String(err),
                });
            }
            if (!Array.isArray(rows)) rows = [];

            const attachments = [];
            const seenPaths = new Set();
            let linked = 0;
            let copied = 0;

            for (const row of rows) {
                const id = row && row.id;
                const storageKey = row && row.storage_key;
                const sha256 = row && row.sha256;
                const size = row && row.size;
                if (
                    typeof id !== 'string' ||
                    !/^att-[a-f0-9]{32}$/.test(id) ||
                    typeof sha256 !== 'string' ||
                    !/^[a-f0-9]{64}$/.test(sha256) ||
                    !Number.isSafeInteger(size) ||
                    size <= 0 ||
                    typeof row.mime !== 'string' ||
                    !row.mime
                ) {
                    throw new BackupError('backup_attachment_invalid', 'Запись вложения повреждена');
                }
                if (!isSafeRelativePath(storageKey) || !storageKey.startsWith('attachments/')) {
                    throw new BackupError('backup_attachment_invalid', `Недопустимый путь вложения ${id}`);
                }
                if (seenPaths.has(storageKey)) {
                    throw new BackupError('backup_attachment_invalid', 'Повторяющийся путь вложения в базе');
                }
                seenPaths.add(storageKey);

                const src = resolveUnder(uploadsDir, storageKey);
                const dest = resolveUnder(tempDir, storageKey);
                if (!src || !dest) {
                    throw new BackupError('backup_attachment_invalid', `Недопустимый путь вложения ${id}`);
                }

                let srcStat;
                try {
                    srcStat = fs.statSync(src);
                } catch (_) {
                    throw new BackupError('backup_attachment_missing', `Файл вложения ${id} не найден`);
                }
                if (!srcStat.isFile() || srcStat.size !== size) {
                    throw new BackupError('backup_attachment_corrupt', `Файл вложения ${id} не совпадает по размеру`);
                }

                fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });

                let linkMode = 'copy';
                try {
                    await linkFile(src, dest);
                    linkMode = 'hardlink';
                    linked += 1;
                } catch (_) {
                    try {
                        await copyFile(src, dest);
                        linkMode = 'copy';
                        copied += 1;
                    } catch (copyErr) {
                        throw new BackupError('backup_attachment_failed', `Не удалось сохранить вложение ${id}`, {
                            cause: copyErr && copyErr.message ? copyErr.message : String(copyErr),
                        });
                    }
                }

                let destStat;
                try {
                    destStat = fs.statSync(dest);
                } catch (_) {
                    throw new BackupError('backup_attachment_missing', `Копия вложения ${id} не найдена`);
                }
                if (!destStat.isFile() || destStat.size !== size) {
                    throw new BackupError('backup_attachment_corrupt', `Копия вложения ${id} не совпадает по размеру`);
                }
                const destSha = await sha256File(dest);
                if (destSha !== sha256) {
                    throw new BackupError('backup_attachment_corrupt', `Вложение ${id} повреждено (sha256)`);
                }

                attachments.push({
                    attachmentId: id,
                    storageKey,
                    sha256,
                    mime: row.mime,
                    size,
                    originalName: row.original_name || null,
                    path: storageKey,
                    link: linkMode,
                });
            }

            // 2b. Остальные файлы uploads (legacy-картинки заметок и т.п.) сохраняем
            // так же: hard link с fallback на копирование и проверкой sha256.
            const legacyFiles = [];
            let legacyLinked = 0;
            let legacyCopied = 0;
            for (const item of collectLegacyUploadFiles(uploadsDir)) {
                let srcStat;
                try {
                    srcStat = fs.lstatSync(item.abs);
                } catch (_) {
                    continue;
                }
                if (!srcStat.isFile() || srcStat.size <= 0) continue;
                const src = resolveUnder(uploadsDir, item.rel, true);
                const dest = resolveUnder(tempDir, item.rel, true);
                if (!src || !dest) continue;

                fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
                let linkMode = 'copy';
                try {
                    await linkFile(src, dest);
                    linkMode = 'hardlink';
                    legacyLinked += 1;
                } catch (_) {
                    try {
                        await copyFile(src, dest);
                        linkMode = 'copy';
                        legacyCopied += 1;
                    } catch (copyErr) {
                        throw new BackupError('backup_file_failed', `Не удалось сохранить файл ${item.rel}`, {
                            cause: copyErr && copyErr.message ? copyErr.message : String(copyErr),
                        });
                    }
                }
                let destStat;
                try {
                    destStat = fs.statSync(dest);
                } catch (_) {
                    throw new BackupError('backup_file_corrupt', `Копия файла ${item.rel} не найдена`);
                }
                if (!destStat.isFile() || destStat.size !== srcStat.size) {
                    throw new BackupError('backup_file_corrupt', `Копия файла ${item.rel} не совпадает по размеру`);
                }
                const fileSha = await sha256File(dest);
                legacyFiles.push({ path: item.rel, size: srcStat.size, sha256: fileSha, link: linkMode });
            }

            // 3. Manifest пишется только после успешной проверки БД и всех вложений.
            const manifest = {
                format: BACKUP_FORMAT,
                version: BACKUP_VERSION,
                status: READY_STATUS,
                name,
                createdAt: iso,
                reason: typeof cOpts.reason === 'string' ? cOpts.reason.slice(0, 64) : 'manual',
                database: {
                    path: DB_FILE_NAME,
                    size: dbStat.size,
                    sha256: dbSha256,
                    quickCheck: 'ok',
                },
                attachments,
                legacyFiles,
                counts: {
                    attachments: attachments.length,
                    legacyFiles: legacyFiles.length,
                    linked: linked + legacyLinked,
                    copied: copied + legacyCopied,
                },
            };

            const manifestPath = path.join(tempDir, MANIFEST_FILE_NAME);
            fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), {
                encoding: 'utf8',
                mode: 0o600,
            });
            fsyncFile(manifestPath);

            // 4. Атомарная публикация: недописанный .tmp-* не виден как готовая точка.
            fs.renameSync(tempDir, finalDir);

            if (cOpts.prune !== false) {
                try {
                    pruneBackupDirs(backupRoot, keep);
                } catch (_) {}
            }

            return { ok: true, name, dir: finalDir, manifest };
        } catch (err) {
            try {
                fs.rmSync(tempDir, { recursive: true, force: true });
            } catch (_) {}
            if (err instanceof BackupError) throw err;
            throw new BackupError(
                'backup_failed',
                `Не удалось создать резервную копию: ${err && err.message ? err.message : String(err)}`
            );
        }
    }

    function pruneBackups(limit) {
        return pruneBackupDirs(backupRoot, limit === undefined ? keep : limit);
    }

    function listBackups() {
        return listReadyBackups(backupRoot);
    }

    async function restore(backupName, restoreOptions) {
        const entry = listReadyBackupEntries(backupRoot).find(
            (item) => item.name === backupName || item.manifest.name === backupName
        );
        if (!entry) {
            throw new BackupError('backup_not_found', 'Точка восстановления не найдена или не готова');
        }
        return restoreLearningBackup({
            ...(restoreOptions || {}),
            backupDir: entry.dir,
            verifyDatabaseFile: (restoreOptions && restoreOptions.verifyDatabaseFile) || verifyDatabaseFile,
        });
    }

    return {
        createBackup,
        pruneBackups,
        listBackups,
        restore,
        backupRoot,
    };
}

/**
 * Восстанавливает БД и вложения из готового снимка.
 * Вызывающий код должен гарантировать, что целевая БД закрыта/не используется.
 */
async function restoreLearningBackup(options) {
    const opts = options || {};
    if (!opts.backupDir) throw new TypeError('restoreLearningBackup requires backupDir');
    if (!opts.dbPath) throw new TypeError('restoreLearningBackup requires dbPath');
    if (!opts.uploadsDir) throw new TypeError('restoreLearningBackup requires uploadsDir');

    const backupDir = path.resolve(String(opts.backupDir));
    const dbPath = path.resolve(String(opts.dbPath));
    const uploadsDir = path.resolve(String(opts.uploadsDir));
    const verifyDatabaseFile =
        typeof opts.verifyDatabaseFile === 'function'
            ? opts.verifyDatabaseFile
            : defaultVerifyDatabaseFile;

    const manifest = readManifestFile(backupDir);
    if (!manifest) {
        throw new BackupError('backup_not_ready', 'Точка восстановления не готова или повреждена');
    }

    // Сначала проверяем весь снимок целиком, не изменяя целевые файлы.
    const dbSrc = resolveUnder(backupDir, manifest.database.path);
    if (!dbSrc) throw new BackupError('backup_invalid', 'Недопустимый путь базы в снимке');
    let dbStat;
    try {
        dbStat = fs.statSync(dbSrc);
    } catch (_) {
        throw new BackupError('backup_invalid', 'В снимке отсутствует файл базы данных');
    }
    if (!dbStat.isFile() || dbStat.size !== manifest.database.size) {
        throw new BackupError('backup_invalid', 'Размер базы данных в снимке не совпадает с manifest');
    }
    if ((await sha256File(dbSrc)) !== manifest.database.sha256) {
        throw new BackupError('backup_invalid', 'Контрольная сумма базы данных в снимке не совпадает');
    }
    let dbOk;
    try {
        dbOk = await verifyDatabaseFile(dbSrc);
    } catch (err) {
        if (err instanceof BackupError) throw err;
        throw new BackupError('backup_invalid', 'Не удалось проверить базу данных в снимке');
    }
    if (dbOk !== true && dbOk !== 'ok') {
        throw new BackupError('backup_invalid', 'База данных в снимке не прошла проверку целостности');
    }

    const verifiedAttachments = [];
    for (const entry of manifest.attachments) {
        const src = resolveUnder(backupDir, entry.path);
        const dest = resolveUnder(uploadsDir, entry.path);
        if (!src || !dest) {
            throw new BackupError('backup_invalid', 'Недопустимый путь вложения в снимке');
        }
        let stat;
        try {
            stat = fs.statSync(src);
        } catch (_) {
            throw new BackupError('backup_invalid', `В снимке отсутствует вложение ${entry.attachmentId}`);
        }
        if (!stat.isFile() || stat.size !== entry.size) {
            throw new BackupError('backup_invalid', `Размер вложения ${entry.attachmentId} не совпадает с manifest`);
        }
        if ((await sha256File(src)) !== entry.sha256) {
            throw new BackupError('backup_invalid', `Вложение ${entry.attachmentId} в снимке повреждено`);
        }
        verifiedAttachments.push({ src, dest, entry });
    }

    const verifiedLegacy = [];
    for (const entry of manifest.legacyFiles || []) {
        const src = resolveUnder(backupDir, entry.path, true);
        const dest = resolveUnder(uploadsDir, entry.path, true);
        if (!src || !dest) {
            throw new BackupError('backup_invalid', 'Недопустимый путь файла в снимке');
        }
        let stat;
        try {
            stat = fs.statSync(src);
        } catch (_) {
            throw new BackupError('backup_invalid', `В снимке отсутствует файл ${entry.path}`);
        }
        if (!stat.isFile() || stat.size !== entry.size) {
            throw new BackupError('backup_invalid', `Размер файла ${entry.path} не совпадает с manifest`);
        }
        if ((await sha256File(src)) !== entry.sha256) {
            throw new BackupError('backup_invalid', `Файл ${entry.path} в снимке повреждён`);
        }
        verifiedLegacy.push({ src, dest, entry });
    }

    if (typeof opts.beforeRestore === 'function') {
        await opts.beforeRestore({ manifest, backupDir });
    }

    // Восстанавливаем БД атомарно: временный файл рядом с целевым + rename.
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    const dbTemp = `${dbPath}.restore-${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
        copyFileDurable(dbSrc, dbTemp);
        for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
            try {
                fs.rmSync(sidecar, { force: true });
            } catch (_) {}
        }
        renameReplacing(dbTemp, dbPath);
    } catch (err) {
        try {
            fs.rmSync(dbTemp, { force: true });
        } catch (_) {}
        if (err instanceof BackupError) throw err;
        throw new BackupError('restore_failed', 'Не удалось восстановить базу данных из снимка', {
            cause: err && err.message ? err.message : String(err),
        });
    }

    // Восстанавливаем вложения (content-addressed) с проверкой источника.
    fs.mkdirSync(uploadsDir, { recursive: true, mode: 0o700 });
    for (const { src, dest, entry } of verifiedAttachments) {
        fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
        const temp = `${dest}.restore-${crypto.randomBytes(6).toString('hex')}.tmp`;
        try {
            copyFileDurable(src, temp);
            // Уже существующий идентичный файл можно оставить, но renameOver
            // безопасно заменяет его атомарно.
            renameReplacing(temp, dest);
            const checkStat = fs.statSync(dest);
            if (!checkStat.isFile() || checkStat.size !== entry.size) {
                throw new BackupError('restore_failed', `Вложение ${entry.attachmentId} восстановлено с ошибкой`);
            }
        } catch (err) {
            try {
                fs.rmSync(temp, { force: true });
            } catch (_) {}
            if (err instanceof BackupError) throw err;
            throw new BackupError('restore_failed', `Не удалось восстановить вложение ${entry.attachmentId}`, {
                cause: err && err.message ? err.message : String(err),
            });
        }
    }

    // Восстанавливаем остальные файлы uploads (legacy-вложения заметок и т.п.).
    for (const { src, dest, entry } of verifiedLegacy) {
        fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
        const temp = `${dest}.restore-${crypto.randomBytes(6).toString('hex')}.tmp`;
        try {
            copyFileDurable(src, temp);
            renameReplacing(temp, dest);
            const checkStat = fs.statSync(dest);
            if (!checkStat.isFile() || checkStat.size !== entry.size) {
                throw new BackupError('restore_failed', `Файл ${entry.path} восстановлен с ошибкой`);
            }
        } catch (err) {
            try {
                fs.rmSync(temp, { force: true });
            } catch (_) {}
            if (err instanceof BackupError) throw err;
            throw new BackupError('restore_failed', `Не удалось восстановить файл ${entry.path}`, {
                cause: err && err.message ? err.message : String(err),
            });
        }
    }

    return {
        ok: true,
        backupDir,
        databasePath: dbPath,
        restoredAttachments: verifiedAttachments.length,
        restoredFiles: verifiedLegacy.length,
        manifest,
    };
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

module.exports = {
    BACKUP_FORMAT,
    BACKUP_VERSION,
    READY_STATUS,
    DB_FILE_NAME,
    MANIFEST_FILE_NAME,
    BackupError,
    createLearningBackupManager,
    restoreLearningBackup,
    listReadyBackups,
    sha256File,
};
