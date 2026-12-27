import { DatabaseSync } from 'node:sqlite';

// Адаптер БД для тестов схемы/удалений: повторяет контракт createBetterSqlite3Adapter
// (all/get/run/exec/transaction/prepare), но работает на node:sqlite с временной БД.
export function createTestDb() {
    const raw = new DatabaseSync(':memory:');
    raw.exec('PRAGMA foreign_keys = OFF');

    let depth = 0;

    function normalizeParams(params: unknown): unknown[] {
        if (params === undefined || params === null) return [];
        if (Array.isArray(params)) return params.map((v) => (v === undefined ? null : v));
        return [params];
    }

    return {
        raw,
        all(sql: string, params?: unknown) {
            const p = normalizeParams(params);
            const stmt = raw.prepare(sql);
            return p.length ? stmt.all(...(p as any[])) : stmt.all();
        },
        get(sql: string, params?: unknown) {
            const p = normalizeParams(params);
            const stmt = raw.prepare(sql);
            const row = p.length ? stmt.get(...(p as any[])) : stmt.get();
            return row || null;
        },
        run(sql: string, params?: unknown) {
            const p = normalizeParams(params);
            const stmt = raw.prepare(sql);
            return p.length ? stmt.run(...(p as any[])) : stmt.run();
        },
        exec(sql: string) {
            raw.exec(sql);
        },
        transaction<T>(fn: () => T): T {
            const outer = depth === 0;
            const savepoint = `sp_${depth}`;
            raw.exec(outer ? 'BEGIN' : `SAVEPOINT ${savepoint}`);
            depth++;
            try {
                const result = fn();
                raw.exec(outer ? 'COMMIT' : `RELEASE ${savepoint}`);
                return result;
            } catch (err) {
                try {
                    raw.exec(outer ? 'ROLLBACK' : `ROLLBACK TO ${savepoint}`);
                } catch (_) {
                    // ошибка отката не должна скрывать исходную
                }
                if (!outer) {
                    try {
                        raw.exec(`RELEASE ${savepoint}`);
                    } catch (_) {
                        // см. выше
                    }
                }
                throw err;
            } finally {
                depth--;
            }
        },
        prepare(sql: string) {
            const stmt = raw.prepare(sql);
            return {
                run(params?: unknown) {
                    const p = normalizeParams(params);
                    return p.length ? stmt.run(...(p as any[])) : stmt.run();
                },
                free() {
                    // node:sqlite не требует явного освобождения statement
                },
            };
        },
        close() {
            raw.close();
        },
    };
}

export type TestDb = ReturnType<typeof createTestDb>;
