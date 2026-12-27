import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { createLearningRepository, ensureLearningSchema } from './learning-repository';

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

let db: ReturnType<typeof createTestDb>;

beforeEach(() => {
    db = createTestDb();
});

afterEach(() => {
    db.raw.close();
});

describe('learning schema migration', () => {
    it('создаёт таблицы, индексы и составной первичный ключ глав', () => {
        ensureLearningSchema(db);

        const tables = db
            .all("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'learning_%' ORDER BY name")
            .map((row: any) => row.name);
        expect(tables).toEqual([
            'learning_chapters',
            'learning_entity_links',
            'learning_links',
            'learning_meta',
            'learning_nodes',
        ]);

        const indexes = db
            .all("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_learning_%' ORDER BY name")
            .map((row: any) => row.name);
        expect(indexes).toEqual([
            'idx_learning_chapters_node_order',
            'idx_learning_entity_links_chapter',
            'idx_learning_entity_links_node',
            'idx_learning_entity_links_target',
            'idx_learning_links_from',
            'idx_learning_links_order',
            'idx_learning_links_to',
            'idx_learning_nodes_order',
        ]);

        const chapterColumns = db.all('PRAGMA table_info(learning_chapters)');
        const pkColumns = chapterColumns
            .filter((column: any) => column.pk > 0)
            .sort((a: any, b: any) => a.pk - b.pk)
            .map((column: any) => column.name);
        expect(pkColumns).toEqual(['node_id', 'id']);
    });

    it('идемпотентна и не сбрасывает существующие таблицы', () => {
        db.run('CREATE TABLE notes (id TEXT PRIMARY KEY, title TEXT)');
        db.run('INSERT INTO notes (id, title) VALUES (?, ?)', ['n1', 'Существующая заметка']);

        ensureLearningSchema(db);
        ensureLearningSchema(db);

        expect(db.get('SELECT title FROM notes WHERE id = ?', ['n1'])).toEqual({ title: 'Существующая заметка' });
        const meta = db.get('SELECT * FROM learning_meta WHERE id = 1');
        expect(meta.format_version).toBe(1);
        expect(meta.source_format).toBe('learnnow');
    });

    it('добавляет таблицу связей с сущностями при обновлении прежней схемы и сохраняет данные', () => {
        ensureLearningSchema(db);
        const repo = createLearningRepository(db);
        repo.createNode({ id: 'old-node', title: 'Старая тема' });

        db.run('DROP TABLE learning_entity_links');
        expect(
            db.get(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'learning_entity_links'"
            )
        ).toBeUndefined();

        ensureLearningSchema(db);

        expect(
            db.get(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'learning_entity_links'"
            )
        ).toEqual({ name: 'learning_entity_links' });
        const columns = db
            .all('PRAGMA table_info(learning_entity_links)')
            .map((column: any) => column.name);
        expect(columns).toEqual([
            'id',
            'node_id',
            'chapter_id',
            'target_type',
            'target_id',
            'link_type',
            'created_at',
        ]);
        expect(repo.getNode('old-node')).toMatchObject({ id: 'old-node', title: 'Старая тема' });
        expect(() =>
            db.run(
                `INSERT INTO learning_entity_links
                    (id, node_id, chapter_id, target_type, target_id, link_type)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                ['bad-type', 'old-node', null, 'calendar', '1', 'x']
            )
        ).toThrow();
    });
});

describe('learning repository CRUD', () => {
    it('сохраняет ID, направление связи, порядок и дополнительные поля', () => {
        ensureLearningSchema(db);
        const repo = createLearningRepository(db);

        const l0 = repo.createNode({
            id: 'L0',
            title: 'Старт',
            subtitle: 'L0',
            icon: 'home',
            iconColor: 'basics',
            x: 10,
            y: 20,
            order: 0,
            customNodeField: { nested: true },
            extra: { explicit: 1 },
        });
        const l1 = repo.createNode({
            id: 'L1',
            title: 'Продолжение',
            x: 30,
            y: 40,
            order: 1,
        });

        expect(l0).toMatchObject({
            id: 'L0',
            title: 'Старт',
            iconColor: 'basics',
            order: 0,
            extra: { customNodeField: { nested: true }, explicit: 1 },
        });

        const link = repo.createLink({
            id: 'e_1',
            from: 'L0',
            to: 'L1',
            order: 7,
            customLinkField: 'keep',
        });
        expect(link).toEqual({
            id: 'e_1',
            from: 'L0',
            to: 'L1',
            order: 7,
            extra: { customLinkField: 'keep' },
        });

        const updated = repo.updateNode('L0', {
            title: 'Старт обновлён',
            anotherCustomField: 'keep too',
        });
        expect(updated).toMatchObject({
            id: 'L0',
            title: 'Старт обновлён',
            extra: {
                customNodeField: { nested: true },
                explicit: 1,
                anotherCustomField: 'keep too',
            },
        });
        expect(l1.id).toBe('L1');
    });

    it('разрешает одинаковые ID глав в разных вершинах', () => {
        ensureLearningSchema(db);
        const repo = createLearningRepository(db);
        repo.createNode({ id: 'n1', title: 'Первая' });
        repo.createNode({ id: 'n2', title: 'Вторая' });

        repo.createChapter('n1', {
            id: 'c_1',
            title: 'Глава n1',
            content: 'секретный текст n1',
            customChapterField: 'keep chapter extra',
        });
        repo.createChapter('n2', { id: 'c_1', title: 'Глава n2', content: 'секретный текст n2' });

        expect(repo.getTopic('n1')?.chapters[0]).toMatchObject({ id: 'c_1', nodeId: 'n1', title: 'Глава n1' });
        expect(repo.getTopic('n2')?.chapters[0]).toMatchObject({ id: 'c_1', nodeId: 'n2', title: 'Глава n2' });

        repo.updateChapter('n1', 'c_1', { title: 'Изменена только n1' });
        expect(repo.getTopic('n1')?.chapters[0]).toMatchObject({
            title: 'Изменена только n1',
            extra: { customChapterField: 'keep chapter extra' },
        });
        expect(repo.getTopic('n2')?.chapters[0].title).toBe('Глава n2');
    });

    it('не подменяет оригинальные ID и не создаёт дубликаты', () => {
        ensureLearningSchema(db);
        const repo = createLearningRepository(db);
        repo.createNode({ id: 'node/with space', title: 'Нестандартный ID' });

        expect(repo.getNode('node/with space')?.id).toBe('node/with space');
        expect(() => repo.createNode({ id: 'node/with space', title: 'Дубль' })).toThrow(/already exists/);
        expect(() => repo.createNode({ title: 'Без ID' } as any)).toThrow(/id is required/);
    });

    it('возвращает краткий граф без содержимого глав, а тему — с главами', () => {
        ensureLearningSchema(db);
        const repo = createLearningRepository(db);
        repo.createNode({ id: 'n1', title: 'Тема', order: 0 });
        repo.createChapter('n1', { id: 'c1', title: 'Глава 1', content: 'НЕ ПЕРЕДАВАТЬ В КРАТКИЙ ГРАФ', order: 0 });
        repo.createChapter('n1', { id: 'c2', title: 'Глава 2', content: 'второй текст', order: 1 });
        repo.setChapterDone('n1', 'c1', true);

        const summary = repo.getGraphSummary();
        expect(summary.nodes[0]).toMatchObject({ id: 'n1', chapterCount: 2, doneCount: 1 });
        expect(summary.nodes[0]).not.toHaveProperty('chapters');
        expect(JSON.stringify(summary)).not.toContain('НЕ ПЕРЕДАВАТЬ В КРАТКИЙ ГРАФ');

        const topic = repo.getTopic('n1');
        expect(topic?.chapters.map((chapter) => chapter.id)).toEqual(['c1', 'c2']);
        expect(topic?.chapters[0]).toMatchObject({ done: true, content: 'НЕ ПЕРЕДАВАТЬ В КРАТКИЙ ГРАФ' });
    });

    it('удаляет вершину вместе с главами и связями, не трогая соседние данные', () => {
        ensureLearningSchema(db);
        const repo = createLearningRepository(db);
        repo.createNode({ id: 'n1', title: 'Первая' });
        repo.createNode({ id: 'n2', title: 'Вторая' });
        repo.createChapter('n1', { id: 'c1', title: 'Удалить' });
        repo.createChapter('n2', { id: 'c1', title: 'Оставить' });
        repo.createLink({ id: 'e1', from: 'n1', to: 'n2' });
        repo.createLink({ id: 'e2', from: 'n2', to: 'n1' });
        repo.createLink({ id: 'e3', from: 'n2', to: 'n2' });

        expect(repo.deleteNode('n1')).toBe(true);

        expect(repo.getNode('n1')).toBeNull();
        expect(repo.getTopic('n1')).toBeNull();
        expect(repo.getGraphSummary().links.map((link) => link.id)).toEqual(['e3']);
        expect(repo.getTopic('n2')?.chapters.map((chapter) => chapter.title)).toEqual(['Оставить']);
        expect(repo.deleteNode('n1')).toBe(false);
    });

    it('удаляет главу и связь точечно', () => {
        ensureLearningSchema(db);
        const repo = createLearningRepository(db);
        repo.createNode({ id: 'n1', title: 'Первая' });
        repo.createNode({ id: 'n2', title: 'Вторая' });
        repo.createChapter('n1', { id: 'c1', title: 'Глава' });
        repo.createLink({ id: 'e1', from: 'n1', to: 'n2' });

        expect(repo.deleteChapter('n1', 'c1')).toBe(true);
        expect(repo.deleteChapter('n1', 'c1')).toBe(false);
        expect(repo.deleteLink('e1')).toBe(true);
        expect(repo.deleteLink('e1')).toBe(false);
        expect(repo.getTopic('n1')?.chapters).toEqual([]);
        expect(repo.getGraphSummary().links).toEqual([]);
    });
});

describe('learning repository ordering', () => {
    it('сохраняет порядок вершин, связей и глав', () => {
        ensureLearningSchema(db);
        const repo = createLearningRepository(db);

        repo.createNode({ id: 'n3', title: 'Третья', order: 20 });
        repo.createNode({ id: 'n1', title: 'Первая', order: 5 });
        repo.createNode({ id: 'n2', title: 'Вторая', order: 10 });
        repo.createNode({ id: 'n4', title: 'В конец' });

        repo.createLink({ id: 'e3', from: 'n1', to: 'n3', order: 30 });
        repo.createLink({ id: 'e1', from: 'n1', to: 'n2', order: 10 });
        repo.createLink({ id: 'e2', from: 'n2', to: 'n3', order: 20 });

        repo.createChapter('n1', { id: 'c3', title: 'Третья', order: 20 });
        repo.createChapter('n1', { id: 'c1', title: 'Первая', order: 5 });
        repo.createChapter('n1', { id: 'c2', title: 'Вторая', order: 10 });
        repo.createChapter('n1', { id: 'c4', title: 'В конец' });

        expect(repo.getGraphSummary().nodes.map((node) => node.id)).toEqual(['n1', 'n2', 'n3', 'n4']);
        expect(repo.getGraphSummary().nodes[3].order).toBe(21);
        expect(repo.getGraphSummary().links.map((link) => link.id)).toEqual(['e1', 'e2', 'e3']);
        expect(repo.getTopic('n1')?.chapters.map((chapter) => chapter.id)).toEqual(['c1', 'c2', 'c3', 'c4']);
        expect(repo.getTopic('n1')?.chapters[3].order).toBe(21);
    });

    it('позволяет изменить порядок через update', () => {
        ensureLearningSchema(db);
        const repo = createLearningRepository(db);
        repo.createNode({ id: 'n1', title: 'Первая', order: 0 });
        repo.createNode({ id: 'n2', title: 'Вторая', order: 1 });
        repo.createChapter('n1', { id: 'c1', title: 'Первая', order: 0 });
        repo.createChapter('n1', { id: 'c2', title: 'Вторая', order: 1 });

        repo.updateNode('n2', { order: -1 });
        repo.updateChapter('n1', 'c1', { order: 5 });

        expect(repo.getGraphSummary().nodes.map((node) => node.id)).toEqual(['n2', 'n1']);
        expect(repo.getTopic('n1')?.chapters.map((chapter) => chapter.id)).toEqual(['c2', 'c1']);
    });
});

describe('learning entity links', () => {
    function setup() {
        ensureLearningSchema(db);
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
        db.run("INSERT INTO notes (id, title, deleted) VALUES ('2', 'В корзине', 1)");
        db.run("INSERT INTO notes (id, title, deleted) VALUES ('n_10', 'Ещё заметка', 0)");
        db.run(
            "INSERT INTO tasks (id, title, date, \"start\", done) VALUES ('1', 'Практика', '2026-12-24', '10:00', 0)"
        );
        db.run(
            "INSERT INTO tasks (id, title, date, \"start\", done) VALUES ('t2', 'Повторение', '2026-12-25', '09:00', 1)"
        );

        const repo = createLearningRepository(db);
        repo.createNode({ id: 'n1', title: 'Сети' });
        repo.createNode({ id: 'n2', title: 'Базы данных' });
        repo.createChapter('n1', { id: 'c1', title: 'Модель OSI' });
        repo.createChapter('n2', { id: 'c2', title: 'Нормализация' });
        return repo;
    }

    it('возвращает цели, создаёт разные target_type с одним ID и показывает удалённые/отсутствующие цели', () => {
        const repo = setup();

        const targets = repo.listLinkTargets();
        expect(targets.notes.map((note: any) => note.id).sort()).toEqual(['1', 'n_10']);
        expect(targets.tasks.map((task: any) => task.id).sort()).toEqual(['1', 't2']);
        expect(targets.tasks.find((task: any) => task.id === '1')).toMatchObject({
            title: 'Практика',
            date: '2026-12-24',
            start: '10:00',
            done: false,
        });

        const notesBefore = db.all('SELECT * FROM notes ORDER BY id');
        const tasksBefore = db.all('SELECT * FROM tasks ORDER BY id');

        const noteTopic = repo.createEntityLink({
            id: 'el-note-topic',
            nodeId: 'n1',
            targetType: 'note',
            targetId: '1',
            linkType: '  конспект  ',
        });
        const noteChapter = repo.createEntityLink({
            id: 'el-note-chapter',
            nodeId: 'n1',
            chapterId: 'c1',
            targetType: 'note',
            targetId: '1',
            linkType: 'повторение',
        });
        const taskTopic = repo.createEntityLink({
            id: 'el-task-topic',
            nodeId: 'n1',
            chapterId: null,
            targetType: 'task',
            targetId: '1',
            linkType: 'практика',
        });

        expect(noteTopic).toMatchObject({
            id: 'el-note-topic',
            nodeId: 'n1',
            chapterId: null,
            targetType: 'note',
            targetId: '1',
            linkType: 'конспект',
            target: { state: 'available', available: true, deleted: false, title: 'Конспект по сетям' },
        });
        expect(noteChapter).toMatchObject({
            chapterId: 'c1',
            target: { state: 'available', title: 'Конспект по сетям' },
        });
        expect(taskTopic).toMatchObject({
            targetType: 'task',
            targetId: '1',
            target: { state: 'available', available: true, title: 'Практика' },
        });
        expect(repo.listEntityLinks('n1').map((link: any) => link.id)).toEqual([
            'el-note-topic',
            'el-note-chapter',
            'el-task-topic',
        ]);
        expect(db.all('SELECT * FROM notes ORDER BY id')).toEqual(notesBefore);
        expect(db.all('SELECT * FROM tasks ORDER BY id')).toEqual(tasksBefore);

        db.run("UPDATE notes SET deleted = 1 WHERE id = '1'");
        db.run("DELETE FROM tasks WHERE id = '1'");

        const afterDelete = repo.listEntityLinks('n1');
        expect(afterDelete[0].target).toEqual({
            state: 'deleted',
            available: false,
            deleted: true,
            title: 'Конспект по сетям',
        });
        expect(afterDelete[1].target).toMatchObject({ state: 'deleted', available: false, deleted: true });
        expect(afterDelete[2].target).toEqual({
            state: 'missing',
            available: false,
            deleted: false,
            title: '',
        });
        const targetsAfter = repo.listLinkTargets();
        expect(targetsAfter.notes.map((note: any) => note.id)).toEqual(['n_10']);
        expect(targetsAfter.tasks.map((task: any) => task.id)).toEqual(['t2']);

        expect(repo.deleteEntityLink('el-note-topic')).toBe(true);
        expect(repo.deleteEntityLink('el-note-topic')).toBe(false);
        expect(repo.listEntityLinks('n1').map((link: any) => link.id)).toEqual([
            'el-note-chapter',
            'el-task-topic',
        ]);
    });

    it('отклоняет невалидные и недоступные цели, не меняя заметки и задачи', () => {
        const repo = setup();
        db.run("UPDATE notes SET deleted = 1 WHERE id = '2'");
        const notesBefore = db.all('SELECT * FROM notes ORDER BY id');
        const tasksBefore = db.all('SELECT * FROM tasks ORDER BY id');

        expect(() =>
            repo.createEntityLink({
                id: 'bad-deleted',
                nodeId: 'n1',
                targetType: 'note',
                targetId: '2',
                linkType: 'x',
            })
        ).toThrow(/not available/);
        expect(() =>
            repo.createEntityLink({
                id: 'bad-missing-note',
                nodeId: 'n1',
                targetType: 'note',
                targetId: 'missing',
                linkType: 'x',
            })
        ).toThrow(/not available/);
        expect(() =>
            repo.createEntityLink({
                id: 'bad-missing-task',
                nodeId: 'n1',
                targetType: 'task',
                targetId: 'missing',
                linkType: 'x',
            })
        ).toThrow(/not available/);
        expect(() =>
            repo.createEntityLink({
                id: 'bad-type',
                nodeId: 'n1',
                targetType: 'calendar',
                targetId: '1',
                linkType: 'x',
            })
        ).toThrow(/unsupported learning entity link target type/);
        expect(() =>
            repo.createEntityLink({
                id: 'bad-type-empty',
                nodeId: 'n1',
                targetType: 'note',
                targetId: '1',
                linkType: '   ',
            })
        ).toThrow(/type is required/);
        expect(() =>
            repo.createEntityLink({
                id: 'bad-chapter',
                nodeId: 'n1',
                chapterId: 'c2',
                targetType: 'note',
                targetId: '1',
                linkType: 'x',
            })
        ).toThrow(/chapter not found/);
        expect(() =>
            repo.createEntityLink({
                id: 'bad-node',
                nodeId: 'missing',
                targetType: 'note',
                targetId: '1',
                linkType: 'x',
            })
        ).toThrow(/node not found/);

        repo.createEntityLink({
            id: 'el-1',
            nodeId: 'n1',
            targetType: 'note',
            targetId: '1',
            linkType: 'x',
        });
        expect(() =>
            repo.createEntityLink({
                id: 'el-1',
                nodeId: 'n1',
                targetType: 'task',
                targetId: '1',
                linkType: 'y',
            })
        ).toThrow(/already exists/);

        expect(repo.listEntityLinks('n1')).toHaveLength(1);
        expect(db.all('SELECT * FROM notes ORDER BY id')).toEqual(notesBefore);
        expect(db.all('SELECT * FROM tasks ORDER BY id')).toEqual(tasksBefore);
    });

    it('удаляет связи вместе с темой или главой даже при выключенных foreign_keys', () => {
        const repo = setup();
        repo.createChapter('n1', { id: 'c3', title: 'Ещё глава' });
        repo.createEntityLink({ id: 'topic-link', nodeId: 'n1', targetType: 'note', targetId: '1', linkType: 'a' });
        repo.createEntityLink({
            id: 'ch1-link',
            nodeId: 'n1',
            chapterId: 'c1',
            targetType: 'task',
            targetId: '1',
            linkType: 'b',
        });
        repo.createEntityLink({
            id: 'ch2-link',
            nodeId: 'n1',
            chapterId: 'c3',
            targetType: 'note',
            targetId: 'n_10',
            linkType: 'c',
        });

        db.raw.exec('PRAGMA foreign_keys = OFF');
        try {
            expect(repo.deleteChapter('n1', 'c1')).toBe(true);
            expect(repo.listEntityLinks('n1').map((link: any) => link.id)).toEqual(['topic-link', 'ch2-link']);
            expect(repo.deleteNode('n1')).toBe(true);
            expect(
                db.get('SELECT COUNT(*) AS count FROM learning_entity_links WHERE node_id = ?', ['n1']).count
            ).toBe(0);
        } finally {
            db.raw.exec('PRAGMA foreign_keys = ON');
        }
    });
});

describe('learning schema cascades and metadata', () => {
    it('каскадно удаляет главы и связи на уровне SQLite', () => {
        ensureLearningSchema(db);
        const repo = createLearningRepository(db);
        repo.createNode({ id: 'n1', title: 'Первая' });
        repo.createNode({ id: 'n2', title: 'Вторая' });
        repo.createChapter('n1', { id: 'c1', title: 'Глава' });
        repo.createLink({ id: 'e1', from: 'n1', to: 'n2' });

        db.run('DELETE FROM learning_nodes WHERE id = ?', ['n1']);

        expect(db.get('SELECT COUNT(*) AS count FROM learning_chapters WHERE node_id = ?', ['n1']).count).toBe(0);
        expect(db.get('SELECT COUNT(*) AS count FROM learning_links WHERE id = ?', ['e1']).count).toBe(0);
        expect(db.get('SELECT COUNT(*) AS count FROM learning_nodes WHERE id = ?', ['n2']).count).toBe(1);
    });

    it('различает пустое поле extra и повреждённый JSON (extraCorrupted)', () => {
        ensureLearningSchema(db);
        const repo = createLearningRepository(db);

        repo.createNode({ id: 'n1', title: 'Тема' });
        repo.createChapter('n1', { id: 'c1', title: 'Глава' });
        repo.createLink({ id: 'e1', from: 'n1', to: 'n1' });
        repo.setMeta({ version: 1, updatedAt: null, theme: null, importedAt: null, sourceFormat: 'learnnow' });

        // Пустое поле — это не повреждение: extra остаётся {}, флаг отсутствует.
        db.run("UPDATE learning_nodes SET extra_json = '' WHERE id = 'n1'");
        db.run("UPDATE learning_chapters SET extra_json = '' WHERE id = 'c1'");
        db.run("UPDATE learning_links SET extra_json = '' WHERE id = 'e1'");
        db.run("UPDATE learning_meta SET extra_json = '' WHERE id = 1");

        expect(repo.getNode('n1')?.extra).toEqual({});
        expect('extraCorrupted' in (repo.getNode('n1') as any)).toBe(false);
        expect(repo.getTopic('n1')?.chapters[0].extra).toEqual({});
        expect('extraCorrupted' in (repo.getTopic('n1')?.chapters[0] as any)).toBe(false);
        expect(repo.getGraphSummary().links[0].extra).toEqual({});
        expect('extraCorrupted' in (repo.getGraphSummary().links[0] as any)).toBe(false);
        expect(repo.getMeta().extra).toEqual({});
        expect('extraCorrupted' in (repo.getMeta() as any)).toBe(false);

        // Обрезанный JSON — ошибка разбора, но чтение не падает и помечается флагом.
        const broken = '{"custom":';
        db.run('UPDATE learning_nodes SET extra_json = ? WHERE id = ?', [broken, 'n1']);
        db.run('UPDATE learning_chapters SET extra_json = ? WHERE id = ?', ['[]', 'c1']);
        db.run('UPDATE learning_links SET extra_json = ? WHERE id = ?', [broken, 'e1']);
        db.run('UPDATE learning_meta SET extra_json = ? WHERE id = 1', [broken]);

        const node = repo.getNode('n1') as any;
        expect(node.extra).toEqual({});
        expect(node.extraCorrupted).toBe(true);

        const chapter = repo.getTopic('n1')?.chapters[0] as any;
        expect(chapter.extra).toEqual({});
        expect(chapter.extraCorrupted).toBe(true);

        const link = repo.getGraphSummary().links[0] as any;
        expect(link.extra).toEqual({});
        expect(link.extraCorrupted).toBe(true);

        const meta = repo.getMeta() as any;
        expect(meta.extra).toEqual({});
        expect(meta.extraCorrupted).toBe(true);
    });

    it('хранит версию, метаданные импорта и неизвестные поля верхнего уровня', () => {
        ensureLearningSchema(db);
        const repo = createLearningRepository(db);

        const meta = repo.setMeta({
            version: 1,
            updatedAt: '2026-12-14T22:37:31.092Z',
            theme: 'dark',
            importedAt: '2026-12-20T10:00:00.000Z',
            sourceFormat: 'learnnow-json',
            unknownTopLevel: { keep: true },
        });

        expect(meta).toMatchObject({
            version: 1,
            updatedAt: '2026-12-14T22:37:31.092Z',
            theme: 'dark',
            importedAt: '2026-12-20T10:00:00.000Z',
            sourceFormat: 'learnnow-json',
            extra: { unknownTopLevel: { keep: true } },
        });
        expect(repo.getMeta()).toEqual(meta);
    });
});
