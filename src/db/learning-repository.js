'use strict';

// SQLite-хранилище учебного графа LearnNow.
// Модуль не зависит от Electron: принимает существующий адаптер БД Monolith
// (all/get/run/transaction) и не создаёт отдельную базу.

const META_ID = 1;

const NODE_KEYS = new Set([
    'id',
    'title',
    'subtitle',
    'icon',
    'iconColor',
    'x',
    'y',
    'order',
    'sortOrder',
    'extra',
]);

const LINK_KEYS = new Set([
    'id',
    'from',
    'to',
    'fromNodeId',
    'toNodeId',
    'order',
    'sortOrder',
    'extra',
]);

const CHAPTER_KEYS = new Set([
    'id',
    'nodeId',
    'node_id',
    'title',
    'done',
    'content',
    'order',
    'sortOrder',
    'extra',
]);

const META_KEYS = new Set(['version', 'updatedAt', 'theme', 'importedAt', 'sourceFormat', 'extra']);

const SCHEMA_STATEMENTS = [
    `
        CREATE TABLE IF NOT EXISTS learning_meta (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            format_version INTEGER NOT NULL DEFAULT 1,
            source_updated_at TEXT,
            source_theme TEXT,
            source_format TEXT NOT NULL DEFAULT 'learnnow',
            imported_at TEXT,
            extra_json TEXT NOT NULL DEFAULT '{}',
            updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
        )
    `,
    `
        CREATE TABLE IF NOT EXISTS learning_nodes (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL DEFAULT '',
            subtitle TEXT NOT NULL DEFAULT '',
            icon TEXT NOT NULL DEFAULT '',
            icon_color TEXT NOT NULL DEFAULT '',
            x REAL NOT NULL DEFAULT 0,
            y REAL NOT NULL DEFAULT 0,
            sort_order INTEGER NOT NULL DEFAULT 0,
            extra_json TEXT NOT NULL DEFAULT '{}'
        )
    `,
    `
        CREATE TABLE IF NOT EXISTS learning_links (
            id TEXT PRIMARY KEY,
            from_node_id TEXT NOT NULL,
            to_node_id TEXT NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 0,
            extra_json TEXT NOT NULL DEFAULT '{}',
            FOREIGN KEY(from_node_id) REFERENCES learning_nodes(id) ON DELETE CASCADE,
            FOREIGN KEY(to_node_id) REFERENCES learning_nodes(id) ON DELETE CASCADE
        )
    `,
    `
        CREATE TABLE IF NOT EXISTS learning_chapters (
            id TEXT NOT NULL,
            node_id TEXT NOT NULL,
            title TEXT NOT NULL DEFAULT '',
            done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
            content TEXT NOT NULL DEFAULT '',
            sort_order INTEGER NOT NULL DEFAULT 0,
            extra_json TEXT NOT NULL DEFAULT '{}',
            PRIMARY KEY (node_id, id),
            FOREIGN KEY(node_id) REFERENCES learning_nodes(id) ON DELETE CASCADE
        )
    `,
    `
        CREATE TABLE IF NOT EXISTS learning_entity_links (
            id TEXT PRIMARY KEY,
            node_id TEXT NOT NULL,
            chapter_id TEXT,
            target_type TEXT NOT NULL CHECK (target_type IN ('note', 'task')),
            target_id TEXT NOT NULL,
            link_type TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
            FOREIGN KEY(node_id) REFERENCES learning_nodes(id) ON DELETE CASCADE,
            FOREIGN KEY(node_id, chapter_id) REFERENCES learning_chapters(node_id, id) ON DELETE CASCADE
        )
    `,
    'CREATE INDEX IF NOT EXISTS idx_learning_nodes_order ON learning_nodes(sort_order, id)',
    'CREATE INDEX IF NOT EXISTS idx_learning_links_order ON learning_links(sort_order, id)',
    'CREATE INDEX IF NOT EXISTS idx_learning_links_from ON learning_links(from_node_id)',
    'CREATE INDEX IF NOT EXISTS idx_learning_links_to ON learning_links(to_node_id)',
    'CREATE INDEX IF NOT EXISTS idx_learning_chapters_node_order ON learning_chapters(node_id, sort_order, id)',
    'CREATE INDEX IF NOT EXISTS idx_learning_entity_links_node ON learning_entity_links(node_id)',
    'CREATE INDEX IF NOT EXISTS idx_learning_entity_links_chapter ON learning_entity_links(node_id, chapter_id)',
    'CREATE INDEX IF NOT EXISTS idx_learning_entity_links_target ON learning_entity_links(target_type, target_id)',
];

const ENTITY_LINK_TARGET_TYPES = Object.freeze(['note', 'task']);

function isObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function asString(value, fallback = '') {
    return value === undefined || value === null ? fallback : String(value);
}

function asNumber(value, fallback = 0) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

function asOrder(value, fallback) {
    if (value === undefined || value === null || value === '') return fallback;
    const n = Number(value);
    return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function asDone(value) {
    return value === true || value === 1 || value === '1' ? 1 : 0;
}

function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
}

function requireId(value, label) {
    if (value === undefined || value === null || String(value).length === 0) {
        throw new Error(`${label} id is required`);
    }
    return String(value);
}

function parseExtraResult(value) {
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

function parseExtra(value) {
    return parseExtraResult(value).value;
}

function withExtra(entity, rawExtra) {
    const parsed = parseExtraResult(rawExtra);
    entity.extra = parsed.value;
    if (parsed.corrupted) entity.extraCorrupted = true;
    return entity;
}

function stringifyExtra(value) {
    return JSON.stringify(isObject(value) ? value : {});
}

function mergeExtra(current, input, knownKeys) {
    const extra = isObject(current) ? { ...current } : {};

    if (input && isObject(input.extra)) Object.assign(extra, input.extra);

    if (input && typeof input === 'object') {
        for (const [key, value] of Object.entries(input)) {
            if (!knownKeys.has(key)) extra[key] = value;
        }
    }

    return extra;
}

function mapMeta(row) {
    if (!row) {
        return {
            version: 1,
            updatedAt: null,
            theme: null,
            importedAt: null,
            sourceFormat: 'learnnow',
            extra: {},
        };
    }

    return withExtra({
        version: row.format_version,
        updatedAt: row.source_updated_at,
        theme: row.source_theme,
        importedAt: row.imported_at,
        sourceFormat: row.source_format,
    }, row.extra_json);
}

function mapNode(row) {
    if (!row) return null;

    return withExtra({
        id: row.id,
        title: row.title,
        subtitle: row.subtitle,
        icon: row.icon,
        iconColor: row.icon_color,
        x: row.x,
        y: row.y,
        order: row.sort_order,
    }, row.extra_json);
}

function mapLink(row) {
    if (!row) return null;

    return withExtra({
        id: row.id,
        from: row.from_node_id,
        to: row.to_node_id,
        order: row.sort_order,
    }, row.extra_json);
}

function mapChapter(row) {
    if (!row) return null;

    return withExtra({
        id: row.id,
        nodeId: row.node_id,
        title: row.title,
        done: row.done === 1,
        content: row.content,
        order: row.sort_order,
    }, row.extra_json);
}

function mapEntityLink(row) {
    if (!row) return null;

    return {
        id: row.id,
        nodeId: row.node_id,
        chapterId: row.chapter_id == null ? null : row.chapter_id,
        targetType: row.target_type,
        targetId: row.target_id,
        linkType: row.link_type,
        createdAt: row.created_at,
    };
}

/**
 * Создаёт таблицы учебного графа, если их ещё нет.
 * Вызывается из существующего initDatabase() Monolith и безопасен при повторном запуске.
 */
function ensureLearningSchema(db) {
    if (!db || typeof db.run !== 'function' || typeof db.transaction !== 'function') {
        throw new Error('learning schema requires a database adapter');
    }

    db.transaction(() => {
        for (const sql of SCHEMA_STATEMENTS) db.run(sql);
        db.run(
            `INSERT OR IGNORE INTO learning_meta
                (id, format_version, source_format, extra_json)
             VALUES (?, 1, 'learnnow', '{}')`,
            [META_ID]
        );
    });
}

function createLearningRepository(db) {
    if (!db || typeof db.all !== 'function' || typeof db.get !== 'function' || typeof db.run !== 'function') {
        throw new Error('learning repository requires a database adapter');
    }

    function nextOrder(table, where = '', params = []) {
        const row = db.get(
            `SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM ${table}${where}`,
            params
        );
        return row ? row.next_order : 0;
    }

    function nodeRow(id) {
        return db.get('SELECT * FROM learning_nodes WHERE id = ?', [id]);
    }

    function chapterRow(nodeId, chapterId) {
        return db.get('SELECT * FROM learning_chapters WHERE node_id = ? AND id = ?', [nodeId, chapterId]);
    }

    function linkRow(id) {
        return db.get('SELECT * FROM learning_links WHERE id = ?', [id]);
    }

    function entityLinkRow(id) {
        return db.get('SELECT * FROM learning_entity_links WHERE id = ?', [id]);
    }

    function tableExists(name) {
        return !!db.get("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?", [name]);
    }

    function normalizeTargetType(value) {
        const type = asString(value);
        if (!ENTITY_LINK_TARGET_TYPES.includes(type)) {
            throw new Error(`unsupported learning entity link target type: ${type || '(empty)'}`);
        }
        return type;
    }

    function resolveEntityTarget(targetType, targetId) {
        const type = normalizeTargetType(targetType);
        const id = requireId(targetId, 'target');
        const missing = { state: 'missing', available: false, deleted: false, title: '' };

        if (type === 'note') {
            if (!tableExists('notes')) return missing;
            const row = db.get('SELECT id, title, deleted FROM notes WHERE id = ?', [id]);
            if (!row) return missing;
            const deleted = Number(row.deleted) === 1;
            return {
                state: deleted ? 'deleted' : 'available',
                available: !deleted,
                deleted,
                title: asString(row.title),
            };
        }

        if (!tableExists('tasks')) return missing;
        const row = db.get('SELECT id, title, date, "start", done FROM tasks WHERE id = ?', [id]);
        if (!row) return missing;
        return {
            state: 'available',
            available: true,
            deleted: false,
            title: asString(row.title),
            date: asString(row.date),
            start: asString(row.start),
            done: Number(row.done) === 1,
        };
    }

    function mapResolvedEntityLink(row) {
        const link = mapEntityLink(row);
        if (!link) return null;
        return { ...link, target: resolveEntityTarget(link.targetType, link.targetId) };
    }

    function listLinkTargets() {
        const notes = tableExists('notes')
            ? db
                  .all('SELECT id, title FROM notes WHERE deleted = 0 ORDER BY title COLLATE NOCASE, id')
                  .map((row) => ({ id: asString(row.id), title: asString(row.title) }))
                  .filter((row) => row.id)
            : [];
        const tasks = tableExists('tasks')
            ? db
                  .all('SELECT id, title, date, "start", done FROM tasks ORDER BY date DESC, "start", title')
                  .map((row) => ({
                      id: asString(row.id),
                      title: asString(row.title),
                      date: asString(row.date),
                      start: asString(row.start),
                      done: Number(row.done) === 1,
                  }))
                  .filter((row) => row.id)
            : [];
        return { notes, tasks };
    }

    function listEntityLinks(nodeId) {
        const parentId = requireId(nodeId, 'node');
        return db
            .all('SELECT * FROM learning_entity_links WHERE node_id = ? ORDER BY rowid', [parentId])
            .map(mapResolvedEntityLink);
    }

    function createEntityLink(input) {
        const value = isObject(input) ? input : {};
        const id = requireId(value.id, 'entity link');
        const nodeId = requireId(value.nodeId !== undefined ? value.nodeId : value.node_id, 'entity link.node');
        const chapterId =
            value.chapterId === undefined || value.chapterId === null || value.chapterId === ''
                ? null
                : requireId(value.chapterId, 'entity link.chapter');
        const targetType = normalizeTargetType(
            value.targetType !== undefined ? value.targetType : value.target_type
        );
        const targetId = requireId(
            value.targetId !== undefined ? value.targetId : value.target_id,
            'entity link.target'
        );
        const linkType =
            value.linkType !== undefined
                ? asString(value.linkType).trim()
                : value.link_type !== undefined
                  ? asString(value.link_type).trim()
                  : '';
        if (!linkType) throw new Error('learning entity link type is required');

        if (entityLinkRow(id)) throw new Error(`learning entity link already exists: ${id}`);
        if (!nodeRow(nodeId)) throw new Error(`learning entity link node not found: ${nodeId}`);
        if (chapterId !== null && !chapterRow(nodeId, chapterId)) {
            throw new Error(`learning entity link chapter not found: ${nodeId}/${chapterId}`);
        }
        const target = resolveEntityTarget(targetType, targetId);
        if (!target.available) {
            throw new Error(`learning entity link target is not available: ${targetType}/${targetId}`);
        }

        db.run(
            `INSERT INTO learning_entity_links
                (id, node_id, chapter_id, target_type, target_id, link_type)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [id, nodeId, chapterId, targetType, targetId, linkType]
        );

        return mapResolvedEntityLink(entityLinkRow(id));
    }

    function deleteEntityLink(id) {
        const linkId = requireId(id, 'entity link');
        const result = db.run('DELETE FROM learning_entity_links WHERE id = ?', [linkId]);
        return !!(result && result.changes);
    }

    function getMeta() {
        return mapMeta(db.get('SELECT * FROM learning_meta WHERE id = ?', [META_ID]));
    }

    function setMeta(patch) {
        const input = isObject(patch) ? patch : {};
        const current = getMeta();
        const version = hasOwn(input, 'version') ? asOrder(input.version, current.version) : current.version;
        const updatedAt = hasOwn(input, 'updatedAt') ? (input.updatedAt == null ? null : String(input.updatedAt)) : current.updatedAt;
        const theme = hasOwn(input, 'theme') ? (input.theme == null ? null : String(input.theme)) : current.theme;
        const importedAt = hasOwn(input, 'importedAt')
            ? (input.importedAt == null ? null : String(input.importedAt))
            : current.importedAt;
        const sourceFormat = hasOwn(input, 'sourceFormat')
            ? asString(input.sourceFormat, current.sourceFormat)
            : current.sourceFormat;
        const extra = mergeExtra(current.extra, input, META_KEYS);

        db.run(
            `INSERT INTO learning_meta
                (id, format_version, source_updated_at, source_theme, source_format, imported_at, extra_json, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now','localtime'))
             ON CONFLICT(id) DO UPDATE SET
                format_version = excluded.format_version,
                source_updated_at = excluded.source_updated_at,
                source_theme = excluded.source_theme,
                source_format = excluded.source_format,
                imported_at = excluded.imported_at,
                extra_json = excluded.extra_json,
                updated_at = datetime('now','localtime')`,
            [META_ID, version, updatedAt, theme, sourceFormat, importedAt, stringifyExtra(extra)]
        );

        return getMeta();
    }

    function getNode(id) {
        return mapNode(nodeRow(requireId(id, 'node')));
    }

    function getGraphSummary() {
        const rows = db.all(`
            SELECT
                n.*,
                (SELECT COUNT(*) FROM learning_chapters c WHERE c.node_id = n.id) AS chapter_count,
                (SELECT COUNT(*) FROM learning_chapters c WHERE c.node_id = n.id AND c.done = 1) AS done_count
            FROM learning_nodes n
            ORDER BY n.sort_order, n.id
        `);
        const links = db.all('SELECT * FROM learning_links ORDER BY sort_order, id');

        return {
            meta: getMeta(),
            nodes: rows.map((row) => ({
                ...mapNode(row),
                chapterCount: row.chapter_count,
                doneCount: row.done_count,
            })),
            links: links.map(mapLink),
        };
    }

    function getTopic(nodeId) {
        const id = requireId(nodeId, 'node');
        const row = nodeRow(id);
        if (!row) return null;

        const chapters = db.all(
            'SELECT * FROM learning_chapters WHERE node_id = ? ORDER BY sort_order, id',
            [id]
        );

        return {
            node: mapNode(row),
            chapters: chapters.map(mapChapter),
        };
    }

    function createNode(input) {
        const value = isObject(input) ? input : {};
        const id = requireId(value.id, 'node');
        if (nodeRow(id)) throw new Error(`learning node already exists: ${id}`);

        const order = asOrder(value.order !== undefined ? value.order : value.sortOrder, nextOrder('learning_nodes'));
        const extra = mergeExtra({}, value, NODE_KEYS);

        db.run(
            `INSERT INTO learning_nodes
                (id, title, subtitle, icon, icon_color, x, y, sort_order, extra_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                id,
                asString(value.title),
                asString(value.subtitle),
                asString(value.icon),
                asString(value.iconColor),
                asNumber(value.x),
                asNumber(value.y),
                order,
                stringifyExtra(extra),
            ]
        );

        return getNode(id);
    }

    function updateNode(id, patch) {
        const nodeId = requireId(id, 'node');
        const current = nodeRow(nodeId);
        if (!current) return null;

        const value = isObject(patch) ? patch : {};
        const extra = mergeExtra(parseExtra(current.extra_json), value, NODE_KEYS);

        db.run(
            `UPDATE learning_nodes
             SET title = ?, subtitle = ?, icon = ?, icon_color = ?, x = ?, y = ?, sort_order = ?, extra_json = ?
             WHERE id = ?`,
            [
                hasOwn(value, 'title') ? asString(value.title) : current.title,
                hasOwn(value, 'subtitle') ? asString(value.subtitle) : current.subtitle,
                hasOwn(value, 'icon') ? asString(value.icon) : current.icon,
                hasOwn(value, 'iconColor') ? asString(value.iconColor) : current.icon_color,
                hasOwn(value, 'x') ? asNumber(value.x, current.x) : current.x,
                hasOwn(value, 'y') ? asNumber(value.y, current.y) : current.y,
                hasOwn(value, 'order') || hasOwn(value, 'sortOrder')
                    ? asOrder(hasOwn(value, 'order') ? value.order : value.sortOrder, current.sort_order)
                    : current.sort_order,
                stringifyExtra(extra),
                nodeId,
            ]
        );

        return getNode(nodeId);
    }

    function deleteNode(id) {
        const nodeId = requireId(id, 'node');

        return db.transaction(() => {
            // Явные удаления гарантируют поведение даже если foreign_keys выключен
            // из-за легаси-данных. Файлы вложений здесь не затрагиваются.
            db.run('DELETE FROM learning_entity_links WHERE node_id = ?', [nodeId]);
            db.run('DELETE FROM learning_links WHERE from_node_id = ? OR to_node_id = ?', [nodeId, nodeId]);
            db.run('DELETE FROM learning_chapters WHERE node_id = ?', [nodeId]);
            const result = db.run('DELETE FROM learning_nodes WHERE id = ?', [nodeId]);
            return !!(result && result.changes);
        });
    }

    function createLink(input) {
        const value = isObject(input) ? input : {};
        const id = requireId(value.id, 'link');
        const from = requireId(value.from !== undefined ? value.from : value.fromNodeId, 'link.from');
        const to = requireId(value.to !== undefined ? value.to : value.toNodeId, 'link.to');

        if (linkRow(id)) throw new Error(`learning link already exists: ${id}`);
        if (!nodeRow(from)) throw new Error(`learning link source node not found: ${from}`);
        if (!nodeRow(to)) throw new Error(`learning link target node not found: ${to}`);

        const order = asOrder(value.order !== undefined ? value.order : value.sortOrder, nextOrder('learning_links'));
        const extra = mergeExtra({}, value, LINK_KEYS);

        db.run(
            `INSERT INTO learning_links (id, from_node_id, to_node_id, sort_order, extra_json)
             VALUES (?, ?, ?, ?, ?)`,
            [id, from, to, order, stringifyExtra(extra)]
        );

        return mapLink(linkRow(id));
    }

    function deleteLink(id) {
        const linkId = requireId(id, 'link');
        const result = db.run('DELETE FROM learning_links WHERE id = ?', [linkId]);
        return !!(result && result.changes);
    }

    function createChapter(nodeId, input) {
        const parentId = requireId(nodeId, 'node');
        const value = isObject(input) ? input : {};
        const id = requireId(value.id, 'chapter');

        if (!nodeRow(parentId)) throw new Error(`learning chapter node not found: ${parentId}`);
        if (chapterRow(parentId, id)) {
            throw new Error(`learning chapter already exists in node ${parentId}: ${id}`);
        }

        const order = asOrder(
            value.order !== undefined ? value.order : value.sortOrder,
            nextOrder('learning_chapters', ' WHERE node_id = ?', [parentId])
        );
        const extra = mergeExtra({}, value, CHAPTER_KEYS);

        db.run(
            `INSERT INTO learning_chapters
                (id, node_id, title, done, content, sort_order, extra_json)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
                id,
                parentId,
                asString(value.title),
                asDone(value.done),
                asString(value.content),
                order,
                stringifyExtra(extra),
            ]
        );

        return mapChapter(chapterRow(parentId, id));
    }

    function updateChapter(nodeId, chapterId, patch) {
        const parentId = requireId(nodeId, 'node');
        const id = requireId(chapterId, 'chapter');
        const current = chapterRow(parentId, id);
        if (!current) return null;

        const value = isObject(patch) ? patch : {};
        const extra = mergeExtra(parseExtra(current.extra_json), value, CHAPTER_KEYS);

        db.run(
            `UPDATE learning_chapters
             SET title = ?, done = ?, content = ?, sort_order = ?, extra_json = ?
             WHERE node_id = ? AND id = ?`,
            [
                hasOwn(value, 'title') ? asString(value.title) : current.title,
                hasOwn(value, 'done') ? asDone(value.done) : current.done,
                hasOwn(value, 'content') ? asString(value.content) : current.content,
                hasOwn(value, 'order') || hasOwn(value, 'sortOrder')
                    ? asOrder(hasOwn(value, 'order') ? value.order : value.sortOrder, current.sort_order)
                    : current.sort_order,
                stringifyExtra(extra),
                parentId,
                id,
            ]
        );

        return mapChapter(chapterRow(parentId, id));
    }

    function deleteChapter(nodeId, chapterId) {
        const parentId = requireId(nodeId, 'node');
        const id = requireId(chapterId, 'chapter');
        return db.transaction(() => {
            db.run('DELETE FROM learning_entity_links WHERE node_id = ? AND chapter_id = ?', [parentId, id]);
            const result = db.run('DELETE FROM learning_chapters WHERE node_id = ? AND id = ?', [parentId, id]);
            return !!(result && result.changes);
        });
    }

    function setChapterDone(nodeId, chapterId, done) {
        return updateChapter(nodeId, chapterId, { done: !!done });
    }

    return {
        getMeta,
        setMeta,
        getNode,
        getGraphSummary,
        getTopic,
        createNode,
        updateNode,
        deleteNode,
        createLink,
        deleteLink,
        createChapter,
        updateChapter,
        deleteChapter,
        setChapterDone,
        resolveEntityTarget,
        listLinkTargets,
        listEntityLinks,
        createEntityLink,
        deleteEntityLink,
    };
}

module.exports = {
    ensureLearningSchema,
    createLearningRepository,
    ENTITY_LINK_TARGET_TYPES,
    SCHEMA_STATEMENTS,
};
