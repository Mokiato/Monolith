const { app, BrowserWindow, ipcMain, Tray, Menu, dialog, globalShortcut, nativeImage, Notification, protocol, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const { ensureLearningSchema } = require('./db/learning-repository');
const {
    ASSET_SCHEME,
    AttachmentError,
    ensureAttachmentSchema,
    createAttachmentStore,
    createAssetProtocolHandler,
} = require('./attachments/attachment-store');
const { ensureMigrationSchema, runLearnNowMigration } = require('./learning/learnnow-migration');
const { registerLearningIpc } = require('./learning/learning-ipc');
const {
    BackupError,
    createLearningBackupManager,
} = require('./learning/learning-backup');

// Регистрируем схему до app.whenReady — требование Electron для custom protocol.
// bypassCSP намеренно не включаем: доступ к ассетам разрешается точечно в CSP index.html.
protocol.registerSchemesAsPrivileged([
    {
        scheme: ASSET_SCHEME,
        privileges: { standard: true, secure: true, stream: true },
    },
]);

// === ПУТИ / PATHS ===
const DATA_DIR = path.join(app.getPath('userData'), 'data');
const WINDOW_STATE_FILE = path.join(DATA_DIR, 'window-state.json');
const BACKUP_INTERVAL = 60 * 60 * 1000;
const REPORTS_DIR = path.join(DATA_DIR, 'reports');
const BACKUP_ROOT = path.join(DATA_DIR, 'backups');
const MAX_IMAGE_BYTES = 20 * 1024 * 1024; // 20 МБ
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 МБ

let USERS_DIR = null, UPLOADS_DIR = null, DB_PATH = null;
let mainWindow, tray, backupTimer, db = null, dbReady = null;
let attachmentStore = null, attachmentStoreDb = null;
let learningMigrationStatus = { state: 'pending', result: null, updatedAt: null };
let learningMigrationPromise = null;

// === CRASH-ЛОГИ ===
function logCrash(err) {
    try {
        const msg = err && err.stack ? err.stack : String(err);
        fs.appendFileSync(
            path.join(DATA_DIR, 'crash.log'),
            `[${new Date().toISOString()}] ${msg}\n`
        );
    } catch (e) {}
}
process.on('uncaughtException', (err) => {
    console.error('[Crash]', err);
    logCrash(err);
    try {
        if (app.isReady()) {
            dialog.showErrorBox(
                'Monolith: критическая ошибка',
                'Приложение столкнулось с непредвиденной ошибкой и будет закрыто.\n' +
                'Подробности записаны в crash.log.\n\n' +
                String(err && err.message ? err.message : err).slice(0, 500)
            );
        }
    } catch (_) {}
    try { app.isQuitting = true; app.quit(); } catch (_) {}
});
process.on('unhandledRejection', (err) => { logCrash(err); });

function dateStr(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function setAppPaths() {
    USERS_DIR = DATA_DIR; 
    UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
    DB_PATH = path.join(DATA_DIR, 'monolith.db');
    
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

function getAttachmentStore() {
    if (!db || !UPLOADS_DIR) return null;
    if (!attachmentStore || attachmentStoreDb !== db) {
        attachmentStore = createAttachmentStore({
            db,
            uploadsDir: UPLOADS_DIR,
            maxImageBytes: MAX_IMAGE_BYTES,
            maxFileBytes: MAX_UPLOAD_BYTES,
        });
        attachmentStoreDb = db;
    }
    return attachmentStore;
}

function reportAttachmentError(err) {
    logCrash(err);
    const known = err instanceof AttachmentError;
    const message = known ? err.message : 'Не удалось сохранить вложение';
    try {
        if (mainWindow && !mainWindow.isDestroyed()) {
            dialog.showMessageBox(mainWindow, {
                type: 'warning',
                title: 'Вложение не сохранено',
                message,
                detail: known ? `Код ошибки: ${err.code}` : '',
            }).catch(() => {});
        }
    } catch (_) {}
    return null;
}

// === МИГРАЦИЯ LEARN NOW ===
// LearnNow использует app.getPath('userData') без app.setPath; при productName "Roadmap"
// его каталог данных — <appData>/Roadmap. Дополнительно проверяются имена пакета/старых версий.
function getLearnNowMigrationPaths() {
    const appDataDir = app.getPath('appData');
    const appDir = app.getAppPath();
    const resourcesDir = process.resourcesPath || '';

    const userDataDirs = [
        path.join(appDataDir, 'Roadmap'),
        path.join(appDataDir, 'learnnow'),
        path.join(appDataDir, 'roadmap-learner'),
    ];

    const seedCandidates = [
        path.join(appDir, 'src', 'assets', 'learnnow', 'roadmap.json'),
        path.join(appDir, 'src', 'assets', 'learnnow', 'roadmap.js'),
        path.join(appDir, '..', 'LearnNow', 'roadmap.json'),
        path.join(appDir, '..', 'LearnNow', 'roadmap.js'),
    ];
    if (resourcesDir) {
        seedCandidates.push(path.join(resourcesDir, 'LearnNow', 'roadmap.json'));
        seedCandidates.push(path.join(resourcesDir, 'LearnNow', 'roadmap.js'));
    }

    return { userDataDirs, seedFiles: Array.from(new Set(seedCandidates)) };
}

function setLearningMigrationStatus(result) {
    const resultStatus = result && result.status ? result.status : 'error';
    const stateByStatus = {
        migrated: 'completed',
        already_migrated: 'already_completed',
        conflict: 'conflict',
        no_source: 'no_source',
        error: 'error',
    };
    learningMigrationStatus = {
        state: stateByStatus[resultStatus] || 'error',
        result,
        updatedAt: new Date().toISOString(),
    };
    return result;
}

function getLearningMigrationStatus() {
    return {
        state: learningMigrationStatus.state,
        result: learningMigrationStatus.result,
        updatedAt: learningMigrationStatus.updatedAt,
    };
}

function runLearningMigrationNow() {
    if (!db) {
        return Promise.resolve(
            setLearningMigrationStatus({
                status: 'error',
                code: 'db_unavailable',
                message: 'База данных ещё не готова для миграции LearnNow',
            })
        );
    }
    if (learningMigrationPromise) return learningMigrationPromise;

    const store = getAttachmentStore();
    if (!store) {
        return Promise.resolve(
            setLearningMigrationStatus({
                status: 'error',
                code: 'store_unavailable',
                message: 'Хранилище вложений ещё не готово для миграции LearnNow',
            })
        );
    }

    learningMigrationStatus = { state: 'running', result: null, updatedAt: new Date().toISOString() };
    const { userDataDirs, seedFiles } = getLearnNowMigrationPaths();

    learningMigrationPromise = runLearnNowMigration({
        db,
        attachmentStore: store,
        userDataDirs,
        seedFiles,
    })
        .then((result) => {
            setLearningMigrationStatus(result);
            if (result.status === 'error') {
                logCrash(new Error(`[LearnNow migration] ${result.code}: ${result.message}`));
            }
            return result;
        })
        .catch((err) => {
            logCrash(err);
            const result = {
                status: 'error',
                code: 'migration_exception',
                message: `Непредвиденная ошибка миграции LearnNow: ${
                    err && err.message ? err.message : String(err)
                }`,
            };
            setLearningMigrationStatus(result);
            return result;
        })
        .finally(() => {
            learningMigrationPromise = null;
        });

    return learningMigrationPromise;
}

async function showLearningMigrationNotice(result) {
    if (!result || !mainWindow || mainWindow.isDestroyed()) return;

    try {
        if (result.status === 'error') {
            const { response } = await dialog.showMessageBox(mainWindow, {
                type: 'warning',
                title: 'Миграция данных LearnNow',
                message: 'Не удалось перенести данные LearnNow в Monolith',
                detail:
                    `${result.message}\n\n` +
                    'Исходные файлы LearnNow не изменяются. Можно повторить попытку.',
                buttons: ['Повторить', 'Позже'],
                defaultId: 0,
                cancelId: 1,
            });

            if (response === 0) {
                const retried = await runLearningMigrationNow();
                if (retried.status === 'error' || retried.status === 'conflict') {
                    await showLearningMigrationNotice(retried);
                } else if (retried.status === 'migrated') {
                    if (mainWindow && !mainWindow.isDestroyed()) {
                        await dialog.showMessageBox(mainWindow, {
                            type: 'info',
                            title: 'Миграция данных LearnNow',
                            message: 'Данные LearnNow перенесены в Monolith',
                            detail:
                                `Тем: ${retried.counts.nodes}, связей: ${retried.counts.links}, ` +
                                `глав: ${retried.counts.chapters}, вложений: ${retried.counts.attachments}.`,
                            buttons: ['OK'],
                        });
                    }
                }
            }
        } else if (result.status === 'conflict') {
            await dialog.showMessageBox(mainWindow, {
                type: 'warning',
                title: 'Миграция данных LearnNow',
                message: 'В Monolith уже есть учебный граф',
                detail:
                    `${result.message}\n\n` +
                    'Решение о переносе оставлено явному импорту пользователя.',
                buttons: ['Понятно'],
                defaultId: 0,
            });
        }
    } catch (_) {}
}

function scheduleLearningMigrationOnStartup() {
    const start = () => {
        setTimeout(() => {
            runLearningMigrationNow().then((result) => {
                if (result.status === 'error' || result.status === 'conflict') {
                    showLearningMigrationNotice(result);
                }
            });
        }, 0);
    };

    if (
        mainWindow &&
        !mainWindow.isDestroyed() &&
        mainWindow.webContents &&
        mainWindow.webContents.isLoading()
    ) {
        mainWindow.webContents.once('did-finish-load', start);
    } else {
        start();
    }
}

// === БАЗА ДАННЫХ / DATABASE ===
function allRows(sql, params = []) {
    if (!db) return [];
    return db.all(sql, params);
}
function persist() {
    if (!db) return;
    // better-sqlite3 пишет через WAL сам; persist — хук адаптера (сейчас no-op).
    // Fallback с db.export() УДАЛЁН намеренно: в M3 export() возвращает пустышку,
    // и любой случай без db.persist привёл бы к затиранию monolith.db нулями.
    db.persist();
}

// === DB ADAPTER (M3) ===
// Внутренняя реализация: better-sqlite3 (нативный, WAL, ACID).
// Внешний API идентичен M2.3: all/get/run/runMany/exec/prepare/transaction/persist/export/close.

function dbNormalizeParams(params) {
    if (params === undefined || params === null) return [];
    if (Array.isArray(params)) return params.map(v => (v === undefined ? null : v));
    if (typeof params === 'object') {
        const out = {};
        for (const k of Object.keys(params)) {
            out[k] = params[k] === undefined ? null : params[k];
        }
        return out;
    }
    return [params];
}

function createBetterSqlite3Adapter(raw) {
let txDepth = 0;
// O6a: кэш скомпилированных statement для чтений. better-sqlite3 Statement
// переиспользуем с разными параметрами, поэтому кэш по строке SQL безопасен.
// prepare() НАРУЖУ не кэшируем — он отдаёт обёртку с free(), которую зовёт
// бизнес-логика внутри транзакций.
const stmtCache = new Map();
function getStmt(sql) {
let s = stmtCache.get(sql);
if (!s) { s = raw.prepare(sql); stmtCache.set(sql, s); }
return s;
        }
            return {
            raw,
        all(sql, params = []) {
            const stmt = getStmt(sql);
            const p = dbNormalizeParams(params);
            return p.length ? stmt.all(...p) : stmt.all();
        },
        get(sql, params = []) {
            const stmt = getStmt(sql);
            const p = dbNormalizeParams(params);
            return (p.length ? stmt.get(...p) : stmt.get()) || null;
        },

        run(sql, params) {
            const stmt = raw.prepare(sql);
            const p = dbNormalizeParams(params);
            return p.length ? stmt.run(...p) : stmt.run();
        },

        runMany(sql, rows) {
            if (!rows || !rows.length) return;
            const stmt = raw.prepare(sql);
            const tx = raw.transaction((batch) => {
                for (const vals of batch) {
                    const p = dbNormalizeParams(vals);
                    p.length ? stmt.run(...p) : stmt.run();
                }
            });
            tx(rows);
        },

        exec(sql) {
            return raw.exec(sql);
        },

        prepare(sql) {
            const stmt = raw.prepare(sql);
            return {
                run(params) {
                    const p = dbNormalizeParams(params);
                    p.length ? stmt.run(...p) : stmt.run();
                },
                free() {
                    // better-sqlite3 statements GC-ятся автоматически, free() не требуется.
                }
            };
        },

        transaction(fn) {
            // better-sqlite3 имеет встроенную поддержку вложенных транзакций
            // через SAVEPOINT. Используем db.transaction() для внешней,
            // а вложенные оборачиваем в SAVEPOINT вручную.
            if (txDepth === 0) {
                const tx = raw.transaction(fn);
                txDepth++;
                try {
                    return tx();
                } finally {
                    txDepth = 0;
                }
            }
            // Вложенная транзакция: SAVEPOINT
            const spName = 'sp_' + txDepth;
            raw.exec(`SAVEPOINT ${spName}`);
            txDepth++;
            try {
                const result = fn();
                raw.exec(`RELEASE ${spName}`);
                txDepth--;
                return result;
            } catch (err) {
                txDepth--;
                try { raw.exec(`ROLLBACK TO ${spName}`); } catch (_) {}
                try { raw.exec(`RELEASE ${spName}`); } catch (_) {}
                throw err;
            }
        },

        persist() {
            // better-sqlite3 пишет данные на диск через WAL автоматически.
            // persist() — no-op. Вызовы persist() в бизнес-логике безопасны.
        },

        export() {
            // Не используется в бизнес-логике после M3.
            // Для дампа используйте db.raw.backup() или createBackup().
            return new Uint8Array(0);
        },

        close() {
            try { raw.close(); } catch (_) {}
        stmtCache.clear();
        }
    };
}

// ============================================================
// FINANCE HELPERS / SEEDS
// ============================================================

const FIN_TABLES = [
    'fin_settings',
    'fin_currencies',
    'fin_accounts',
    'fin_categories',
    'fin_transactions',
    'fin_budgets',
    'fin_goals',
    'fin_debts',
    'fin_recurring',
];
const FIN_DELETE_ORDER = [
  'fin_transactions',
  'fin_budgets',
  'fin_recurring',
  'fin_goals',
  'fin_debts',
  'fin_categories',
  'fin_accounts',
  'fin_currencies',
  'fin_settings'
];

function finUid(prefix) {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function finPad2(n) {
    return String(n).padStart(2, '0');
}

function finToDateISO(d) {
    return `${d.getFullYear()}-${finPad2(d.getMonth() + 1)}-${finPad2(d.getDate())}`;
}

function finMonthBounds(ref) {
    const d = ref || new Date();
    const start = new Date(d.getFullYear(), d.getMonth(), 1);
    const end = new Date(d.getFullYear(), d.getMonth() + 1, 0, 23, 59, 59, 999);
    return [finToDateISO(start), finToDateISO(end)];
}

function finPrevMonthBounds(ref) {
    const d = ref || new Date();
    return finMonthBounds(new Date(d.getFullYear(), d.getMonth() - 1, 1));
}

function finGetSettings() {
    const row = allRows('SELECT * FROM fin_settings WHERE id = 1')[0];
    return row || { id: 1, base_currency: 'RUB' };
}

function finGetCurrencies() {
    return allRows('SELECT * FROM fin_currencies ORDER BY code');
}

function finCurrencyMap() {
    const map = {};
    finGetCurrencies().forEach(c => { map[c.code] = c; });
    return map;
}

function finConvertToBase(amountMinor, currency, map, baseCurrency) {
    if (currency === baseCurrency) return amountMinor;
    const c = map[currency];
    if (!c || c.rate_to_base == null || !Number.isFinite(Number(c.rate_to_base))) return null;
return Math.round(Number(amountMinor) * Number(c.rate_to_base));
}
function finRecalcAllBaseAmounts() {
const settings = finGetSettings();
const map = finCurrencyMap();
const rows = allRows('SELECT id, amount_minor, currency FROM fin_transactions');

db.transaction(() => {
const upd = db.prepare(`
UPDATE fin_transactions
SET base_amount_minor = ?, updated_at = datetime('now','localtime')
WHERE id = ?
`);

try {
rows.forEach(r => {
const base = finConvertToBase(r.amount_minor, r.currency, map, settings.base_currency);
upd.run([base, r.id]);
});
} finally {
upd.free();
}
});
}

function finSeedSettings() {
    if (allRows('SELECT id FROM fin_settings WHERE id = 1').length) return;
    db.run('INSERT INTO fin_settings (id, base_currency) VALUES (1, ?)', ['RUB']);
}

function finSeedCurrencies() {
    const list = [
        ['RUB', 'Российский рубль', '₽', 2, 1, 1],
        ['USD', 'Доллар США', '$', 2, null, 1],
        ['EUR', 'Евро', '€', 2, null, 1],
        ['CNY', 'Китайский юань', '¥', 2, null, 1],
        ['KZT', 'Казахстанский тенге', '₸', 2, null, 1]
    ];

    const stmt = db.prepare(`
        INSERT OR IGNORE INTO fin_currencies
        (code, name, symbol, decimals, rate_to_base, is_active)
        VALUES (?, ?, ?, ?, ?, ?)
    `);
    list.forEach(row => stmt.run(row));
    stmt.free();

    // Гарантируем, что базовая валюта всегда имеет курс 1
    const base = finGetSettings().base_currency || 'RUB';
    db.run(`
        UPDATE fin_currencies
        SET rate_to_base = 1
        WHERE code = ?
    `, [base]);
}

function finSeedAccounts() {
    if (allRows('SELECT id FROM fin_accounts').length) return;

    const list = [
        ['acc_cash', 'Наличные', 'cash', 'RUB', 0, '💵', null, 0],
        ['acc_card', 'Банковская карта', 'card', 'RUB', 0, '💳', null, 1],
        ['acc_savings', 'Накопительный счёт', 'savings', 'RUB', 0, '🏦', null, 2],
        ['acc_broker', 'Брокерский счёт', 'broker', 'RUB', 0, '📈', null, 3],
        ['acc_crypto', 'Криптокошелёк', 'crypto', 'RUB', 0, '🪙', null, 4]
    ];

    const stmt = db.prepare(`
        INSERT OR IGNORE INTO fin_accounts
        (id, name, type, currency, starting_balance_minor, icon, color, sort_order)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    list.forEach(row => stmt.run(row));
    stmt.free();
}

function finSeedCategories() {
    if (allRows('SELECT id FROM fin_categories').length) return;

    let ord = 0;
    const nextOrd = () => ++ord;

    const insGroup = db.prepare(`
        INSERT OR IGNORE INTO fin_categories
        (id, parent_id, name, icon, kind, is_group, color, archived, sort_order)
        VALUES (?, NULL, ?, ?, ?, 1, NULL, 0, ?)
    `);

    const insLeaf = db.prepare(`
        INSERT OR IGNORE INTO fin_categories
        (id, parent_id, name, icon, kind, is_group, color, archived, sort_order)
        VALUES (?, ?, ?, ?, ?, 0, NULL, 0, ?)
    `);

    // Доходы
    insGroup.run(['fin_g_income', 'Доходы', '💵', 'income', nextOrd()]);
    [
        ['fin_i_salary', 'Зарплата', '💵'],
        ['fin_i_sidejob', 'Подработка', '🧑‍💻'],
        ['fin_i_gift', 'Подарок', '🎁'],
        ['fin_i_dividends', 'Дивиденды', '📈'],
        ['fin_i_sale', 'Продажа', '💰'],
        ['fin_i_debt_return', 'Возврат долга', '💸'],
        ['fin_i_deposit_interest', 'Проценты по вкладу', '🏦'],
        ['fin_i_cashback', 'Кэшбэк', '🪙'],
        ['fin_i_crypto_income', 'Крипто-доход', '💎'],
        ['fin_i_rent_income', 'Аренда (сдача жилья)', '🏠']
    ].forEach(([id, name, icon]) => insLeaf.run([id, 'fin_g_income', name, icon, 'income', nextOrd()]));

    // Расходы
    const expenseGroups = [
        ['fin_g_food', 'Еда и напитки', '🍔', [
            ['fin_e_restaurants', 'Рестораны', '🍔'],
            ['fin_e_groceries', 'Продукты', '🛒'],
            ['fin_e_delivery', 'Доставка', '🍱'],
            ['fin_e_fastfood', 'Фастфуд', '🍕']
        ]],
        ['fin_g_transport', 'Транспорт', '🚗', [
            ['fin_e_car', 'Автомобиль', '🚗'],
            ['fin_e_fuel', 'Бензин', '⛽'],
            ['fin_e_taxi', 'Такси', '🚕'],
            ['fin_e_public', 'Общественный транспорт', '🚌'],
            ['fin_e_auto_service', 'Автосервис', '🔧'],
            ['fin_e_car_wash', 'Мойка', '🚿']
        ]],
        ['fin_g_housing', 'Жильё и коммуналка', '🏠', [
            ['fin_e_rent', 'Аренда жилья', '🏠'],
            ['fin_e_mortgage', 'Ипотека', '🔑'],
            ['fin_e_utilities', 'ЖКХ', '💧'],
            ['fin_e_comm', 'Связь/Интернет', '📱'],
            ['fin_e_repair', 'Ремонт', '🏘️']
        ]],
        ['fin_g_health', 'Здоровье', '💊', [
            ['fin_e_pharmacy', 'Аптека', '💊'],
            ['fin_e_doctors', 'Врачи', '🩺'],
            ['fin_e_tests', 'Анализы', '🏥'],
            ['fin_e_dentist', 'Стоматология', '🦷'],
            ['fin_e_psych', 'Психолог', '🧠'],
            ['fin_e_fitness', 'Фитнес', '🏋️']
        ]],
        ['fin_g_fun', 'Развлечения и досуг', '🎮', [
            ['fin_e_games', 'Игры', '🎮'],
            ['fin_e_cinema', 'Кино', '🎬'],
            ['fin_e_theater', 'Театр', '🎭'],
            ['fin_e_concerts', 'Концерты', '🎵'],
            ['fin_e_books', 'Книги', '📚'],
            ['fin_e_hobby', 'Хобби', '🎨'],
            ['fin_e_bowling', 'Боулинг', '🎳'],
            ['fin_e_karaoke', 'Караоке', '🎤'],
            ['fin_e_attractions', 'Аттракционы', '🎢']
        ]],
        ['fin_g_gifts', 'Подарки и праздники', '🎁', [
            ['fin_e_gifts', 'Подарки', '🎁'],
            ['fin_e_birthdays', 'Дни рождения', '🎂'],
            ['fin_e_newyear', 'Новый год', '🎄'],
            ['fin_e_parties', 'Вечеринки', '🎉'],
            ['fin_e_flowers', 'Цветы', '💐']
        ]],
        ['fin_g_clothes', 'Одежда и красота', '👗', [
            ['fin_e_clothes', 'Одежда', '👕'],
            ['fin_e_shoes', 'Обувь', '👟'],
            ['fin_e_cosmetics', 'Косметика', '💄'],
            ['fin_e_manicure', 'Маникюр', '💅'],
            ['fin_e_hair', 'Парикмахерская', '💇']
        ]],
        ['fin_g_education', 'Образование', '📚', [
            ['fin_e_courses', 'Курсы', '📚'],
            ['fin_e_university', 'Университет', '🎓'],
            ['fin_e_textbooks', 'Учебники', '📖'],
            ['fin_e_tutor', 'Репетитор', '🧑‍🏫'],
            ['fin_e_online', 'Онлайн-курсы', '💻'],
            ['fin_e_exams', 'Экзамены', '📝'],
            ['fin_e_languages', 'Языки', '🌐']
        ]],
        ['fin_g_travel', 'Путешествия', '✈️', [
            ['fin_e_flights', 'Авиабилеты', '✈️'],
            ['fin_e_hotels', 'Отели', '🏨'],
            ['fin_e_cruises', 'Круизы', '🚢'],
            ['fin_e_tours', 'Туры', '🎒'],
            ['fin_e_car_rental', 'Аренда авто', '🚗'],
            ['fin_e_visa', 'Виза', '🛂'],
            ['fin_e_excursions', 'Экскурсии', '🗺️']
        ]],
        ['fin_g_work', 'Работа и бизнес', '💼', [
            ['fin_e_office', 'Офис', '💼'],
            ['fin_e_software', 'Софт', '🖥️'],
            ['fin_e_subs', 'Подписки', '📊'],
            ['fin_e_taxes_work', 'Налоги', '🧾'],
            ['fin_e_fines', 'Штрафы', '📉'],
            ['fin_e_office_rent', 'Аренда офиса', '🏢'],
            ['fin_e_startup', 'Стартап', '🚀']
        ]],
        ['fin_g_kids', 'Дети', '👶', [
            ['fin_e_kids_food', 'Питание', '👶'],
            ['fin_e_toys', 'Игрушки', '🧸'],
            ['fin_e_kids_clothes', 'Одежда', '👕'],
            ['fin_e_school', 'Школа', '🎒'],
            ['fin_e_kinder', 'Садик', '🏫'],
            ['fin_e_kids_med', 'Лекарства', '💊'],
            ['fin_e_dev', 'Развитие', '🎨']
        ]],
        ['fin_g_pets', 'Питомцы', '🐾', [
            ['fin_e_pet_food', 'Еда', '🐶'],
            ['fin_e_pet_toys', 'Игрушки', '🦴'],
            ['fin_e_vet', 'Ветеринар', '💊'],
            ['fin_e_grooming', 'Груминг', '🛁'],
            ['fin_e_boarding', 'Передержка', '🏠'],
            ['fin_e_pet_acc', 'Аксессуары', '🎾']
        ]],
        ['fin_g_finance', 'Финансы', '💰', [
            ['fin_e_credits', 'Кредиты', '💳'],
            ['fin_e_investments', 'Инвестиции', '📈'],
            ['fin_e_deposits', 'Вклады', '🏦'],
            ['fin_e_taxes', 'Налоги', '💵'],
            ['fin_e_insurance', 'Страховки', '🛡️'],
            ['fin_e_transfers', 'Переводы', '💸'],
            ['fin_e_savings', 'Накопления', '🎯']
        ]],
        ['fin_g_bad', 'Вредные траты', '🚫', [
            ['fin_e_cigarettes', 'Сигареты', '🚬'],
            ['fin_e_alcohol', 'Алкоголь', '🍺'],
            ['fin_e_gambling', 'Азартные игры', '🎰'],
            ['fin_e_impulse', 'Импульсивные покупки', '🛒']
        ]],
        ['fin_g_home', 'Дом и быт', '🏠', [
            ['fin_e_furniture', 'Мебель', '🛋️'],
            ['fin_e_cleaning', 'Уборка', '🧹'],
            ['fin_e_tools', 'Инструменты', '🔧'],
            ['fin_e_plants', 'Растения', '🪴'],
            ['fin_e_pest', 'Борьба с насекомыми', '🐜'],
            ['fin_e_household', 'Хозтовары', '🧺']
        ]]
    ];

    expenseGroups.forEach(([gid, gname, gicon, leaves]) => {
        insGroup.run([gid, gname, gicon, 'expense', nextOrd()]);
        leaves.forEach(([id, name, icon]) => insLeaf.run([id, gid, name, icon, 'expense', nextOrd()]));
    });

    // Переводы
    insGroup.run(['fin_g_transfer', 'Переводы', '🔄', 'transfer', nextOrd()]);
    insLeaf.run(['fin_t_between', 'fin_g_transfer', 'Перевод между счетами', '🔁', 'transfer', nextOrd()]);

    insGroup.free();
    insLeaf.free();
}

function finCollectLeafDescendants(groupId) {
    const cats = allRows('SELECT id, parent_id, is_group FROM fin_categories');
    const children = new Map();

    cats.forEach(c => {
        const pid = c.parent_id || '';
        if (!children.has(pid)) children.set(pid, []);
        children.get(pid).push(c);
    });

    const out = [];
    const stack = [String(groupId)];
    const seen = new Set();

    while (stack.length) {
        const id = stack.pop();
        if (!id || seen.has(id)) continue;
        seen.add(id);

        const kids = children.get(id) || [];
        kids.forEach(k => {
            if (k.is_group) stack.push(k.id);
            else out.push(k.id);
        });
    }

    return out;
}
function finIsoDate(s) {
    return /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
}

function finDateLabel(iso) {
    const p = String(iso || '').split('-');
    if (p.length !== 3) return String(iso || '');
    return `${p[2]}.${p[1]}.${p[0]}`;
}

function finPeriodBoundsFromPayload(p) {
    const payload = p || {};
    const requested = String(payload.period_type || 'month');

    if (
        payload.start &&
        payload.end &&
        finIsoDate(payload.start) &&
        finIsoDate(payload.end) &&
        String(payload.start) <= String(payload.end)
    ) {
        return {
            period_type: requested === 'custom' ? 'custom' : requested,
            start: String(payload.start),
            end: String(payload.end),
            label: `${finDateLabel(payload.start)} — ${finDateLabel(payload.end)}`
        };
    }

    const now = new Date();
    const y = now.getFullYear();
    const m = now.getMonth();

    if (requested === 'week') {
        const day = (now.getDay() + 6) % 7; // Пн = 0
        const monday = new Date(now);
        monday.setDate(now.getDate() - day);
        monday.setHours(0, 0, 0, 0);

        const sunday = new Date(monday);
        sunday.setDate(monday.getDate() + 6);
        sunday.setHours(23, 59, 59, 999);

        const start = finToDateISO(monday);
        const end = finToDateISO(sunday);

        return {
            period_type: 'week',
            start,
            end,
            label: `Неделя ${finDateLabel(start)} — ${finDateLabel(end)}`
        };
    }

    if (requested === 'quarter') {
        const q = Math.floor(m / 3);
        const startD = new Date(y, q * 3, 1);
        const endD = new Date(y, q * 3 + 3, 0, 23, 59, 59, 999);

        return {
            period_type: 'quarter',
            start: finToDateISO(startD),
            end: finToDateISO(endD),
            label: `Q${q + 1} ${y}`
        };
    }

    if (requested === 'half') {
        const h = m < 6 ? 0 : 1;
        const startD = new Date(y, h * 6, 1);
        const endD = new Date(y, h * 6 + 6, 0, 23, 59, 59, 999);

        return {
            period_type: 'half',
            start: finToDateISO(startD),
            end: finToDateISO(endD),
            label: `${h === 0 ? '1-е' : '2-е'} полугодие ${y}`
        };
    }

    if (requested === 'year') {
        return {
            period_type: 'year',
            start: `${y}-01-01`,
            end: `${y}-12-31`,
            label: String(y)
        };
    }

    const startD = new Date(y, m, 1);
    const endD = new Date(y, m + 1, 0, 23, 59, 59, 999);
    const label = now.toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' });

    return {
        period_type: 'month',
        start: finToDateISO(startD),
        end: finToDateISO(endD),
        label: label.charAt(0).toUpperCase() + label.slice(1)
    };
}
function finCreateTables() {

    db.run(`
        CREATE TABLE IF NOT EXISTS fin_settings (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            base_currency TEXT NOT NULL DEFAULT 'RUB',
            created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
        )
    `);

    db.run(`
        CREATE TABLE IF NOT EXISTS fin_currencies (
            code TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            symbol TEXT NOT NULL,
            decimals INTEGER NOT NULL DEFAULT 2,
            rate_to_base REAL,
            is_active INTEGER NOT NULL DEFAULT 1,
            updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
        )
    `);

    db.run(`
        CREATE TABLE IF NOT EXISTS fin_accounts (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            type TEXT NOT NULL,
            currency TEXT NOT NULL,
            starting_balance_minor INTEGER NOT NULL DEFAULT 0,
            icon TEXT,
            color TEXT,
            archived INTEGER NOT NULL DEFAULT 0,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
        )
    `);

    db.run(`
        CREATE TABLE IF NOT EXISTS fin_categories (
            id TEXT PRIMARY KEY,
            parent_id TEXT,
            name TEXT NOT NULL,
            icon TEXT NOT NULL DEFAULT '📁',
            kind TEXT NOT NULL,
            is_group INTEGER NOT NULL DEFAULT 0,
            color TEXT,
            archived INTEGER NOT NULL DEFAULT 0,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
            FOREIGN KEY(parent_id) REFERENCES fin_categories(id) ON DELETE SET NULL
        )
    `);

    db.run(`
        CREATE TABLE IF NOT EXISTS fin_transactions (
            id TEXT PRIMARY KEY,
            date TEXT NOT NULL,
            type TEXT NOT NULL,
            amount_minor INTEGER NOT NULL,
            currency TEXT NOT NULL,
            base_amount_minor INTEGER,
            account_id TEXT NOT NULL,
            to_account_id TEXT,
            category_id TEXT,
            comment TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
            FOREIGN KEY(account_id) REFERENCES fin_accounts(id),
            FOREIGN KEY(to_account_id) REFERENCES fin_accounts(id),
            FOREIGN KEY(category_id) REFERENCES fin_categories(id)
        )
    `);

    db.run(`
        CREATE TABLE IF NOT EXISTS fin_budgets (
            id TEXT PRIMARY KEY,
            category_id TEXT NOT NULL,
            period_type TEXT NOT NULL,
            period_start TEXT NOT NULL,
            period_end TEXT NOT NULL,
            limit_minor INTEGER NOT NULL,
            created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
            UNIQUE(category_id, period_start, period_end),
            FOREIGN KEY(category_id) REFERENCES fin_categories(id)
        )
    `);

    db.run(`
        CREATE TABLE IF NOT EXISTS fin_goals (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            target_minor INTEGER NOT NULL,
            currency TEXT NOT NULL,
            saved_minor INTEGER NOT NULL DEFAULT 0,
            deadline TEXT,
            color TEXT,
            archived INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
        )
    `);

    db.run(`
        CREATE TABLE IF NOT EXISTS fin_debts (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            total_minor INTEGER NOT NULL,
            currency TEXT NOT NULL,
            paid_minor INTEGER NOT NULL DEFAULT 0,
            direction TEXT NOT NULL,
            due_date TEXT,
            counterpart TEXT,
            archived INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
        )
    `);

    db.run(`
        CREATE TABLE IF NOT EXISTS fin_recurring (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            amount_minor INTEGER NOT NULL,
            currency TEXT NOT NULL,
            type TEXT NOT NULL,
            category_id TEXT,
            account_id TEXT NOT NULL,
            period_type TEXT NOT NULL,
            day_of_month INTEGER,
            day_of_week INTEGER,
            next_due_date TEXT,
            active INTEGER NOT NULL DEFAULT 1,
            last_manual_date TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
            FOREIGN KEY(account_id) REFERENCES fin_accounts(id),
            FOREIGN KEY(category_id) REFERENCES fin_categories(id)
        )
    `);

    db.run(`CREATE INDEX IF NOT EXISTS idx_fin_tx_date ON fin_transactions(date)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_fin_tx_type ON fin_transactions(type)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_fin_tx_account ON fin_transactions(account_id)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_fin_tx_to_account ON fin_transactions(to_account_id)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_fin_tx_category ON fin_transactions(category_id)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_fin_tx_base_amount ON fin_transactions(base_amount_minor)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_fin_tx_created ON fin_transactions(created_at)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_fin_cat_parent ON fin_categories(parent_id)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_fin_cat_kind ON fin_categories(kind)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_fin_budget_period ON fin_budgets(period_start, period_end)`);
}

function finEnsureSeed() {
    finCreateTables();
    finSeedSettings();
    finSeedCurrencies();
    finSeedAccounts();
    finSeedCategories();
}

function finExportFinance() {
    const out = {};
    FIN_TABLES.forEach(t => {
        out[t] = allRows(`SELECT * FROM ${t}`);
    });
    return out;
}

function finImportFinance(finance) {
  if (!finance || typeof finance !== 'object') return;

  // Белый список колонок по реальной схеме таблицы.
  // Это защита от кривого JSON-бэкапа: имена колонок из файла не должны
  // попадать в SQL напрямую как инъекция.
  const allowedCols = new Map();

  FIN_TABLES.forEach((t) => {
    const info = allRows(`PRAGMA table_info(${t})`);
    allowedCols.set(t, new Set(info.map((c) => String(c.name))));
  });

  // Удаляем в безопасном порядке: сначала зависимые таблицы.
  FIN_DELETE_ORDER.forEach((t) => {
    db.run(`DELETE FROM ${t}`);
  });

  // Вставляем заново.
  // Порядок берём из FIN_TABLES, чтобы родители вставлялись раньше детей.
  FIN_TABLES.forEach((t) => {
    const rows = finance[t];

    if (!Array.isArray(rows) || !rows.length) return;

    const allow = allowedCols.get(t) || new Set();
    const cols = Object.keys(rows[0]).filter((c) => allow.has(c));

    if (!cols.length) return;

    const sql = `
      INSERT OR IGNORE INTO ${t} (${cols.join(',')})
      VALUES (${cols.map(() => '?').join(',')})
    `;

    const stmt = db.prepare(sql);

    try {
      rows.forEach((r) => {
        stmt.run(cols.map((c) => (r[c] === undefined ? null : r[c])));
      });
    } finally {
      stmt.free();
    }
  });
}

function initDatabase() {
  const rawDb = new Database(DB_PATH);

  // === PRAGMA ===
  rawDb.pragma('journal_mode = WAL');
  rawDb.pragma('busy_timeout = 5000');
  rawDb.pragma('synchronous = NORMAL');

  // Сначала временно отключаем FK, чтобы пережить легаси-данные.
  // Потом проверим foreign_key_check и включим, если нарушений нет.
  rawDb.pragma('foreign_keys = OFF');

  db = createBetterSqlite3Adapter(rawDb);

  db.run(`
    CREATE TABLE IF NOT EXISTS categories (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      icon TEXT NOT NULL DEFAULT '📁',
      parent_id TEXT,
      is_system INTEGER NOT NULL DEFAULT 0,
      color TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      category_id TEXT,
      icon TEXT NOT NULL DEFAULT '📄',
      color TEXT NOT NULL DEFAULT '#3498db',
      pinned INTEGER NOT NULL DEFAULT 0,
      cover TEXT,
      cover_x INTEGER NOT NULL DEFAULT 50,
      cover_y INTEGER NOT NULL DEFAULT 50,
      deleted INTEGER NOT NULL DEFAULT 0,
      trash_from TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      date TEXT NOT NULL,
      "start" TEXT NOT NULL,
      "end" TEXT,
      "desc" TEXT,
      color TEXT NOT NULL DEFAULT '#e74c3c',
      remind INTEGER NOT NULL DEFAULT 10,
      done INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS boards (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      icon TEXT NOT NULL DEFAULT '📋',
      color TEXT NOT NULL DEFAULT '#3b82f6',
      view_x REAL NOT NULL DEFAULT 0,
      view_y REAL NOT NULL DEFAULT 0,
      zoom REAL NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS board_items (
      id TEXT PRIMARY KEY,
      board_id TEXT NOT NULL,
      type TEXT NOT NULL,
      x REAL NOT NULL,
      y REAL NOT NULL,
      w REAL NOT NULL,
      h REAL NOT NULL,
      color TEXT NOT NULL DEFAULT '#fbbf24',
      text TEXT NOT NULL DEFAULT '',
      src TEXT,
      font_size INTEGER NOT NULL DEFAULT 16,
      ord INTEGER NOT NULL DEFAULT 0
    )
  `);

  try { db.run('ALTER TABLE board_items ADD COLUMN points TEXT'); } catch (e) {}
  try { db.run('ALTER TABLE board_items ADD COLUMN frame_id TEXT'); } catch (e) {}
  try { db.run('ALTER TABLE notes ADD COLUMN note_desc TEXT'); } catch (e) {}
  try { db.run('ALTER TABLE board_items ADD COLUMN rot REAL'); } catch (e) {}
  try { db.run('ALTER TABLE board_items ADD COLUMN sw REAL'); } catch (e) {}
  try { db.run('ALTER TABLE board_items ADD COLUMN from_id TEXT'); } catch (e) {}
  try { db.run('ALTER TABLE board_items ADD COLUMN to_id TEXT'); } catch (e) {}
  try { db.run('ALTER TABLE board_items ADD COLUMN align TEXT'); } catch (e) {}
  try { db.run('ALTER TABLE board_items ADD COLUMN note_id TEXT'); } catch (e) {}
  try { db.run('ALTER TABLE boards ADD COLUMN kind TEXT'); } catch (e) {}
  try { db.run('ALTER TABLE board_items ADD COLUMN meta TEXT'); } catch (e) {}

  finEnsureSeed();
  ensureLearningSchema(db);
  ensureAttachmentSchema(db);
  ensureMigrationSchema(db);

  // Проверяем целостность внешних ключей.
  // Если нарушений нет — включаем foreign_keys.
  // Если есть — оставляем выключенными, чтобы не ломать старую базу.
  try {
    const fkProblems = rawDb.pragma('foreign_key_check');

    if (Array.isArray(fkProblems) && fkProblems.length > 0) {
      console.warn('[DB] foreign_key_check: найдены нарушения FK', fkProblems.slice(0, 20));
      logCrash(new Error(`[DB] foreign_key_check: ${fkProblems.length} нарушений; sample=${JSON.stringify(fkProblems.slice(0, 20))}`));
      // foreign_keys остаётся OFF
    } else {
      rawDb.pragma('foreign_keys = ON');
    }
  } catch (e) {
    logCrash(e);
  }

}

// === ОКНО / WINDOW ===
function loadWindowState() { try { if (fs.existsSync(WINDOW_STATE_FILE)) return JSON.parse(fs.readFileSync(WINDOW_STATE_FILE, 'utf-8')); } catch (e) {} return null; }
let wsSaveTimer = null;
function saveWindowState() {
    if (wsSaveTimer) clearTimeout(wsSaveTimer);
    wsSaveTimer = setTimeout(() => {
        try {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            const b = mainWindow.getBounds();
            fs.writeFileSync(WINDOW_STATE_FILE, JSON.stringify({ x: b.x, y: b.y, width: b.width, height: b.height, isMaximized: mainWindow.isMaximized() }));
        } catch (e) {}
    }, 500);
}
function createWindow() {
    let ws = loadWindowState();
    // Валидация: если окно за пределами всех дисплеев — сбрасываем позицию
    try {
        const { screen } = require('electron');
        if (ws && ws.x != null && ws.y != null) {
            const displays = screen.getAllDisplays();
            const visible = displays.some(d => {
                const b = d.bounds;
                return ws.x < b.x + b.width && ws.x + (ws.width || 1400) > b.x &&
                       ws.y < b.y + b.height && ws.y + (ws.height || 900) > b.y;
            });
            if (!visible) { ws.x = undefined; ws.y = undefined; }
        }
    } catch (e) {};
    const winIcon = fs.existsSync(path.join(__dirname, 'logo.png')) ? path.join(__dirname, 'logo.png') : path.join(__dirname, '../build/icon.png');
    mainWindow = new BrowserWindow({
        width: ws?.width || 1400, height: ws?.height || 900, x: ws?.x, y: ws?.y,
        minWidth: 800, minHeight: 600,
        icon: fs.existsSync(winIcon) ? winIcon : undefined,
    webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
    }
});
    if (ws?.isMaximized) mainWindow.maximize();
    mainWindow.loadFile(path.join(__dirname, 'index.html'));
    // DevTools больше НЕ открывается автоматически.
    // При необходимости открыть вручную: меню View → Toggle Developer Tools.
    // setupContextMenu() перенесён в setupIPC() — иначе при пересоздании окна
    // ipcMain.handle('show-context-menu') упадёт с "second handler".
    mainWindow.webContents.on('render-process-gone', (e, details) => {        logCrash(new Error('render-process-gone: ' + JSON.stringify(details)));
    });
    mainWindow.webContents.on('console-message', (e, level, message, line, sourceId) => {
        if (level === 3) logCrash(new Error(`[renderer] ${message} (${sourceId}:${line})`));
    });
    mainWindow.on('moved', saveWindowState);
    mainWindow.on('resized', saveWindowState);
    mainWindow.on('maximize', saveWindowState);
    mainWindow.on('unmaximize', saveWindowState);
    mainWindow.on('close', async (event) => {
    saveWindowState();

    if (app.isQuitting) return;

    event.preventDefault();
    mainWindow.hide();
});
}
function setupContextMenu() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.on('context-menu', (e, params) => {
        if (params.isEditable) {
            Menu.buildFromTemplate([
                { role: 'cut', label: 'Вырезать' }, { role: 'copy', label: 'Копировать' },
                { role: 'paste', label: 'Вставить' }, { role: 'selectAll', label: 'Выделить всё' },
                { role: 'delete', label: 'Удалить' }
            ]).popup({ window: mainWindow });
        }
    });
}
function createTray() {
    try {
        const iconPath = fs.existsSync(path.join(__dirname, 'logo.png')) ? path.join(__dirname, 'logo.png') : path.join(__dirname, '../build/icon.png');
        const icon = fs.existsSync(iconPath) ? nativeImage.createFromPath(iconPath).resize({ width: 32, height: 32 }) : nativeImage.createFromDataURL('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==');
        tray = new Tray(icon);
        tray.setContextMenu(Menu.buildFromTemplate([
            { label: 'Открыть Monolith', click: () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show(); } },
            { type: 'separator' },
            { label: 'Выход', click: async () => {
                app.isQuitting = true;
                app.quit();
            } }
        ]));
        tray.setToolTip('Monolith');
        tray.on('click', () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show(); });
    } catch (e) { console.error('[Tray Error]', e); }
}
function createAppBackupManager() {
    const store = getAttachmentStore();
    if (!db || !DB_PATH || !UPLOADS_DIR || !store) {
        throw new BackupError('backup_unavailable', 'Хранилище данных ещё не готово для резервной копии');
    }
    return createLearningBackupManager({
        backupRoot: BACKUP_ROOT,
        db,
        attachmentStore: store,
        uploadsDir: UPLOADS_DIR,
        dbPath: DB_PATH,
        keep: 10,
    });
}

function pruneBackups() {
    try {
        if (!db) return;
        createAppBackupManager().pruneBackups(10);
    } catch (err) {
        logCrash(err);
    }
}

async function createLearningRecoveryPoint(reason) {
    const manager = createAppBackupManager();
    const result = await manager.createBackup({
        reason: typeof reason === 'string' && reason ? reason : 'learning_recovery',
    });
    return {
        ok: true,
        name: result.name,
        createdAt: result.manifest ? result.manifest.createdAt : null,
    };
}

async function createBackup() {
    if (!db || !DB_PATH) return false;
    try {
        const manager = createAppBackupManager();
        // WAL-safe снимок SQLite через raw.backup() + manifest и проверка вложений.
        await manager.createBackup({ reason: 'scheduled' });
        return true;
    } catch (err) {
        logCrash(err);
        return false;
    }
}

function startBackupSystem() {
    backupTimer = setInterval(() => {
        void createBackup();
    }, BACKUP_INTERVAL);
}
function finCheckCurrencyRate(currency) {
    const settings = finGetSettings();
    const map = finCurrencyMap();
    const code = String(currency || '').toUpperCase();

    if (!map[code]) return 'currency';
    if (code !== settings.base_currency) {
        const rate = map[code].rate_to_base;
        if (rate == null || !Number.isFinite(Number(rate)) || Number(rate) <= 0) return 'rate';
    }

    return null;
}

function finIsValidDate(value) {
    return /^\d{4}-\d{2}-\d{2}$/.test(String(value || ''));
}

function finOptionalDate(value) {
    const s = String(value || '').trim();
    if (!s) return null;
    return finIsValidDate(s) ? s : null;
}
function finNextPeriodBounds(periodType, start, end) {
    const pt = String(periodType || 'month');

    if (pt === 'week') {
        const s = new Date(String(start) + 'T00:00:00');
        const e = new Date(String(end) + 'T00:00:00');

        const ns = new Date(s.getTime() + 7 * 86400000);
        const ne = new Date(e.getTime() + 7 * 86400000);

        const nsIso = finToDateISO(ns);
        const neIso = finToDateISO(ne);

        return {
            period_type: 'week',
            start: nsIso,
            end: neIso,
            label: `Неделя ${finDateLabel(nsIso)} — ${finDateLabel(neIso)}`
        };
    }

    const monthsMap = {
        month: 1,
        quarter: 3,
        half: 6,
        year: 12
    };

    const months = monthsMap[pt] || 1;
    const parts = String(start).split('-');
    const y = Number(parts[0]);
    const m = Number(parts[1]);

    const ns = new Date(y, m - 1 + months, 1);
    const ne = new Date(ns.getFullYear(), ns.getMonth() + 1, 0, 23, 59, 59, 999);

    const nsIso = finToDateISO(ns);
    const neIso = finToDateISO(ne);

    let label = '';

    if (pt === 'year') {
        label = String(ns.getFullYear());
    } else if (pt === 'quarter') {
        const q = Math.floor(ns.getMonth() / 3) + 1;
        label = `Q${q} ${ns.getFullYear()}`;
    } else if (pt === 'half') {
        label = (ns.getMonth() < 6 ? '1-е' : '2-е') + ' полугодие ' + ns.getFullYear();
    } else {
        const raw = ns.toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' });
        label = raw.charAt(0).toUpperCase() + raw.slice(1);
    }

    return {
        period_type: monthsMap[pt] ? pt : 'month',
        start: nsIso,
        end: neIso,
        label
    };
}
function finEsc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}

function finFmtMoney(minor, symbol) {
    const v = Number(minor || 0);
    const sign = v < 0 ? '−' : '';
    const abs = Math.abs(Math.round(v));
    const intPart = Math.floor(abs / 100);
    const decPart = abs % 100;
    const intFmt = new Intl.NumberFormat('ru-RU').format(intPart);
    return `${sign}${intFmt},${String(decPart).padStart(2, '0')} ${symbol || ''}`.trim();
}
function finCsvEscape(value) {
  const s = String(value ?? '');
  return /[;"\r\n]/.test(s)
    ? '"' + s.replace(/"/g, '""') + '"'
    : s;
}
// === IPC ===
function setupIPC() {
    // --- AUTH ---
    ipcMain.handle('get-users', async () => {
        const store = refreshUsersCache();
        return { users: store.users.map(u => ({ login: u.login, nick: u.nick, avatar: u.avatar || null, hasPin: !!u.pinHash })) };
    });
    ipcMain.handle('register-user', async (e, { login, nick, password }) => {
        return { ok: false, error: 'removed' }; // MONOLITH 2.0: удалено
    });
    ipcMain.handle('login-user', async (e, { login, secret }) => {
        return { ok: false, error: 'removed' }; // MONOLITH 2.0: удалено
    });
    ipcMain.handle('set-autostart', (e, on) => {
        try {
            app.setLoginItemSettings({
                openAtLogin: !!on,
                name: 'Monolith',
                path: app.isPackaged ? app.getPath('exe') : process.execPath,
                args: app.isPackaged ? ['--hidden'] : [app.getAppPath(), '--hidden']
            });
        } catch (err) { console.error('[Autostart]', err); }
        return { ok: true };
    });
    ipcMain.handle('get-autostart', () => {
        try { return { on: app.getLoginItemSettings({ name: 'Monolith' }).openAtLogin }; } catch (err) { return { on: false }; }
    });

    // --- МОДУЛЬ ОБУЧЕНИЯ (IPC) ---
    registerLearningIpc({
        ipcMain,
        getDb: () => db,
        getAttachmentStore,
        getMainWindow: () => mainWindow,
        showOpenDialog: (win, options) => dialog.showOpenDialog(win, options),
        showSaveDialog: (win, options) => dialog.showSaveDialog(win, options),
        showMessageBox: (win, options) => dialog.showMessageBox(win, options),
        waitReady: () => dbReady,
        getMigrationStatus: getLearningMigrationStatus,
        retryMigration: runLearningMigrationNow,
        createRecoveryPoint: createLearningRecoveryPoint,
        getSeedFiles: () => getLearnNowMigrationPaths().seedFiles,
        getDocumentsDir: () => app.getPath('documents'),
        openDataFolder: async () => {
            try {
                fs.mkdirSync(DATA_DIR, { recursive: true });
                const openError = await shell.openPath(DATA_DIR);
                if (openError) return { ok: false, error: 'open_failed', message: String(openError) };
                return { ok: true };
            } catch (err) {
                logCrash(err);
                return { ok: false, error: 'open_failed' };
            }
        },
        fetchImpl: (url, init) => fetch(url, init),
        maxExternalImageBytes: MAX_IMAGE_BYTES,
        logError: logCrash,
    });

            // --- ДОСКИ (Miro) ---
    ipcMain.handle('get-boards', async () => {
        if (!db) return [];
        await dbReady;
        return allRows('SELECT * FROM boards ORDER BY created_at').map(r => ({ id: r.id, name: r.name, icon: r.icon, color: r.color, viewX: r.view_x, viewY: r.view_y, zoom: r.zoom, kind: r.kind || 'canvas' }));
    });
    ipcMain.handle('create-board', async (e, { name, icon, color, kind }) => {
        if (!db) return null;
        await dbReady;
        const k = kind === 'kanban' ? 'kanban' : 'canvas';
        const b = { id: 'board_' + Date.now(), name: name || 'Доска', icon: icon || '📋', color: color || '#3b82f6', kind: k };
        db.run('INSERT INTO boards (id,name,icon,color,kind) VALUES (?,?,?,?,?)', [b.id, b.name, b.icon, b.color, k]);
        persist();
        return { ...b, viewX: 0, viewY: 0, zoom: 1 };
    });
    ipcMain.handle('rename-board', async (e, { id, name, icon, color }) => {
        if (!db) return { ok: false };
        await dbReady;
        db.run('UPDATE boards SET name=?, icon=?, color=? WHERE id=?', [name, icon, color, String(id)]);
        persist();
        return { ok: true };
    });
    ipcMain.handle('delete-board', async (e, id) => {
        if (!db) return { ok: false };
        await dbReady;
        db.run('DELETE FROM board_items WHERE board_id=?', [String(id)]);
        db.run('DELETE FROM boards WHERE id=?', [String(id)]);
        persist();
        return { ok: true };
    });
    ipcMain.handle('get-board-items', async (e, boardId) => {
        if (!db) return { items: [] };
        await dbReady;
        const items = allRows('SELECT * FROM board_items WHERE board_id=? ORDER BY ord', [String(boardId)]).map(r => ({ id: r.id, type: r.type, x: r.x, y: r.y, w: r.w, h: r.h, color: r.color, text: r.text, src: r.src || null, fontSize: r.font_size, points: r.points ? JSON.parse(r.points) : undefined, frameId: r.frame_id || undefined, rot: r.rot || 0, sw: r.sw || 0, fromId: r.from_id || undefined, toId: r.to_id || undefined, valign: r.align || '', noteId: r.note_id || undefined, meta: r.meta ? JSON.parse(r.meta) : undefined }));
        return { items };
    });
    ipcMain.handle('save-board', async (e, payload) => {
if (!db) return { success: false };
await dbReady;

try {
db.transaction(() => {
db.run('DELETE FROM board_items WHERE board_id=?', [String(payload.boardId)]);

const ins = db.prepare('INSERT INTO board_items (id,board_id,type,x,y,w,h,color,text,src,font_size,points,frame_id,rot,sw,from_id,to_id,align,note_id,meta,ord) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');

try {
(payload.items || []).forEach((it, i) => ins.run([
String(it.id),
String(payload.boardId),
it.type,
it.x,
it.y,
it.w,
it.h,
it.color || '#fbbf24',
it.text || '',
it.src || null,
it.fontSize || 16,
it.points ? JSON.stringify(it.points) : null,
it.frameId || null,
it.rot || 0,
it.sw || 0,
it.fromId || null,
it.toId || null,
it.valign || null,
it.noteId || null,
it.meta ? JSON.stringify(it.meta) : null,
i
]));
} finally {
ins.free();
}

if (payload.view) {
db.run('UPDATE boards SET view_x=?, view_y=?, zoom=? WHERE id=?', [
payload.view.x,
payload.view.y,
payload.view.zoom,
String(payload.boardId)
]);
}
});

persist();
return { success: true };
} catch (err) {
console.error('[Save Board Error]', err);
throw err;
}
});
            ipcMain.handle('save-markdown', async (e, payload) => {
        const { name, content } = payload || {};
        const safe = String(name || 'заметка').replace(/[\\/:*?"<>|]/g, '_').trim() || 'заметка';
        const result = await dialog.showSaveDialog(mainWindow, {
            defaultPath: path.join(app.getPath('documents'), `${safe}.md`),
            filters: [{ name: 'Markdown', extensions: ['md'] }]
        });
        if (result.canceled || !result.filePath) return { ok: false };
        fs.writeFileSync(result.filePath, String(content || ''), 'utf8');
        return { ok: true, path: result.filePath };
    });
    ipcMain.handle('save-markdown-dir', async (e, payload) => {
        const files = (payload && payload.files) || [];
        const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory', 'createDirectory'] });
        if (result.canceled || result.filePaths.length === 0) return { ok: false };
        const dir = result.filePaths[0];
        const used = new Set();
        let count = 0;
        for (const f of files) {
            let base = String(f.name || 'заметка').replace(/[\\/:*?"<>|]/g, '_').trim() || 'заметка';
            let finalName = base; let i = 1;
            while (used.has(finalName)) finalName = `${base}_${i++}`;
            used.add(finalName);
            fs.writeFileSync(path.join(dir, `${finalName}.md`), String(f.content || ''), 'utf8');
            count++;
        }
        return { ok: true, count };
    });
    ipcMain.handle('wipe-all', async () => {
  try { if (db) persist(); } catch (e) {}
  if (db) {
    try { db.close(); } catch (e) {}
  }
  db = null;
  currentUser = null;
  dbReady = null;
  try { notifiedTasks.clear(); } catch (_) {}

  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch (e) {}
  fs.mkdirSync(DATA_DIR, { recursive: true });
  refreshUsersCache();

  return { ok: true };
});
    ipcMain.handle('logout', async () => {
  try { if (db) persist(); } catch (e) {}
  if (db) {
    try { db.close(); } catch (e) {}
  }
  db = null;
  currentUser = null;
  dbReady = null;
  try { notifiedTasks.clear(); } catch (_) {}
  return { ok: true };
});
    
    // ============================================================
    // FINANCE PHASE 4: CHARTS + SPECIAL ENTITIES
    // ============================================================

    ipcMain.handle('finance-get-chart-data', async () => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;
        finEnsureSeed();

        const settings = finGetSettings();
        const map = finCurrencyMap();
        const base = settings.base_currency;
        const baseSymbol = (map[base] && map[base].symbol) || '₽';

        let hasMissingRates = false;
        let currentTotal = 0;

        const accounts = allRows('SELECT * FROM fin_accounts WHERE archived = 0');
        accounts.forEach(a => {
            const startingBase = finConvertToBase(a.starting_balance_minor, a.currency, map, base);
            if (startingBase == null) hasMissingRates = true;
            else currentTotal += startingBase;
        });

        const typeSums = allRows(`
  SELECT type,
         COALESCE(SUM(base_amount_minor), 0) AS s
  FROM fin_transactions
  WHERE type IN ('income', 'expense')
    AND base_amount_minor IS NOT NULL
  GROUP BY type
`);

typeSums.forEach(r => {
  if (r.type === 'income') currentTotal += Number(r.s || 0);
  else if (r.type === 'expense') currentTotal -= Number(r.s || 0);
});
        const nullBaseCount = allRows(`
            SELECT COUNT(*) AS c
            FROM fin_transactions
            WHERE base_amount_minor IS NULL AND type IN ('income','expense')
        `)[0].c || 0;

        if (nullBaseCount > 0) hasMissingRates = true;

        // ---- Line chart: balance for last 30 days ----
        const today = new Date();
        const lineDates = [];
        for (let i = 29; i >= 0; i--) {
            const d = new Date(today);
            d.setDate(today.getDate() - i);
            lineDates.push(finToDateISO(d));
        }

        const lineStart = lineDates[0];
        const netRows = allRows(`
            SELECT
                date,
                COALESCE(SUM(
                    CASE
                        WHEN type = 'income' THEN base_amount_minor
                        WHEN type = 'expense' THEN -base_amount_minor
                        ELSE 0
                    END
                ), 0) AS net
            FROM fin_transactions
            WHERE date >= ? AND type IN ('income','expense')
            GROUP BY date
        `, [lineStart]);

        const netMap = new Map(netRows.map(r => [r.date, Number(r.net || 0)]));

        const lineValues = new Array(30).fill(0);
        let running = currentTotal;

        for (let i = 29; i >= 0; i--) {
            lineValues[i] = running;
            running -= netMap.get(lineDates[i]) || 0;
        }

        const lineLabels = lineDates.map(d => {
            const p = d.split('-');
            return `${p[2]}.${p[1]}`;
        });

        // ---- Bar chart: income/expense for last 6 months ----
        const monthKeys = [];
        const monthLabels = [];
        const ref = new Date();

        for (let i = 5; i >= 0; i--) {
            const d = new Date(ref.getFullYear(), ref.getMonth() - i, 1);
            const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
            monthKeys.push(ym);
            monthLabels.push(d.toLocaleDateString('ru-RU', { month: 'short' }));
        }

        const barsStart = `${monthKeys[0]}-01`;
        const barRows = allRows(`
            SELECT
                substr(date, 1, 7) AS ym,
                type,
                COALESCE(SUM(base_amount_minor), 0) AS s
            FROM fin_transactions
            WHERE type IN ('income','expense') AND date >= ?
            GROUP BY ym, type
        `, [barsStart]);

        const incomeByMonth = new Map();
        const expenseByMonth = new Map();

        barRows.forEach(r => {
            if (r.type === 'income') incomeByMonth.set(r.ym, Number(r.s || 0));
            else expenseByMonth.set(r.ym, Number(r.s || 0));
        });

        const bars = {
            labels: monthLabels,
            income: monthKeys.map(k => incomeByMonth.get(k) || 0),
            expense: monthKeys.map(k => expenseByMonth.get(k) || 0)
        };

        // ---- Heatmap: expenses for last 90 days ----
        const heatDates = [];
        for (let i = 89; i >= 0; i--) {
            const d = new Date(today);
            d.setDate(today.getDate() - i);
            heatDates.push(finToDateISO(d));
        }

        const heatStart = heatDates[0];
        const heatRows = allRows(`
            SELECT
                date,
                COALESCE(SUM(base_amount_minor), 0) AS value
            FROM fin_transactions
            WHERE type = 'expense' AND date >= ?
            GROUP BY date
        `, [heatStart]);

        const heatMap = new Map(heatRows.map(r => [r.date, Number(r.value || 0)]));
        const heatmap = heatDates.map(d => ({
            date: d,
            value: heatMap.get(d) || 0
        }));

        // ---- Finance calendar: current month expenses by day ----
        const [ms, me] = finMonthBounds(new Date());
        const startD = new Date(ms + 'T00:00:00');
        const endD = new Date(me + 'T00:00:00');
        const daysInMonth = endD.getDate();
        const firstDay = (startD.getDay() + 6) % 7; // Пн = 0

        const calRows = allRows(`
            SELECT
                date,
                COALESCE(SUM(base_amount_minor), 0) AS value
            FROM fin_transactions
            WHERE type = 'expense' AND date >= ? AND date <= ?
            GROUP BY date
        `, [ms, me]);

        const calMap = new Map();
        calRows.forEach(r => {
            const day = Number(String(r.date).split('-')[2] || 0);
            calMap.set(day, Number(r.value || 0));
        });

        const cells = [];
        for (let day = 1; day <= daysInMonth; day++) {
            cells.push({ day, value: calMap.get(day) || 0 });
        }

        const rawMonthLabel = startD.toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' });
        const monthLabel = rawMonthLabel.charAt(0).toUpperCase() + rawMonthLabel.slice(1);

        return {
            ok: true,
            base_currency: base,
            base_symbol: baseSymbol,
            has_missing_rates: hasMissingRates,
            line: {
                labels: lineLabels,
                values: lineValues
            },
            bars,
            heatmap,
            calendar: {
                month_label: monthLabel,
                first_day: firstDay,
                days_in_month: daysInMonth,
                cells
            }
        };
    });
    ipcMain.handle('finance-get-forecast', async (event, payload) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;
        finEnsureSeed();

        const p = payload || {};
        const horizonDays = Math.min(365, Math.max(7, parseInt(p.horizonDays, 10) || 90));

        const settings = finGetSettings();
        const map = finCurrencyMap();
        const base = settings.base_currency;
        const baseSymbol = (map[base] && map[base].symbol) || '₽';

        const recs = allRows(`
            SELECT
                r.*,
                a.name AS account_name,
                a.icon AS account_icon,
                c.name AS category_name,
                c.icon AS category_icon
            FROM fin_recurring r
            LEFT JOIN fin_accounts a ON a.id = r.account_id
            LEFT JOIN fin_categories c ON c.id = r.category_id
            WHERE r.active = 1
        `);

        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const horizonEnd = new Date(today);
        horizonEnd.setDate(today.getDate() + horizonDays);

        function nextOccurrence(rec, from) {
            const d = new Date(from);
            d.setHours(0, 0, 0, 0);

            if (rec.period_type === 'monthly') {
                const dom = Math.max(1, Math.min(31, Number(rec.day_of_month) || 1));
                let y = d.getFullYear();
                let m = d.getMonth();
                let cand = new Date(y, m, Math.min(dom, new Date(y, m + 1, 0).getDate()));
                if (cand < d) {
                    m++;
                    if (m > 11) { m = 0; y++; }
                    cand = new Date(y, m, Math.min(dom, new Date(y, m + 1, 0).getDate()));
                }
                return cand;
            }

            const target = Math.max(0, Math.min(6, Number(rec.day_of_week) || 0)); // 0 = Пн
            const curDow = (d.getDay() + 6) % 7;
            let diff = target - curDow;
            if (diff < 0) diff += 7;
            const cand = new Date(d);
            cand.setDate(d.getDate() + diff);
            return cand;
        }

        const events = [];
        let missing = false;

        recs.forEach(rec => {
            let cur;
            if (rec.next_due_date && finIsValidDate(rec.next_due_date)) {
                const nd = new Date(rec.next_due_date + 'T00:00:00');
                cur = nd < today ? nextOccurrence(rec, today) : nd;
            } else {
                cur = nextOccurrence(rec, today);
            }

            let guard = 0;
            while (cur && cur <= horizonEnd && guard < 400) {
                const amount = Number(rec.amount_minor || 0);
                const baseAmt = finConvertToBase(amount, rec.currency, map, base);
                if (baseAmt == null) missing = true;

                events.push({
                    date: finToDateISO(cur),
                    type: rec.type,
                    title: rec.title,
                    amount_minor: amount,
                    currency: rec.currency,
                    base_amount_minor: baseAmt,
                    account_name: rec.account_name,
                    account_icon: rec.account_icon,
                    category_name: rec.category_name,
                    category_icon: rec.category_icon
                });

                const after = new Date(cur);
                after.setDate(cur.getDate() + 1);
                cur = nextOccurrence(rec, after);
                guard++;
            }
        });

        events.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

        const byMonth = {};
        let exp = 0;
        let inc = 0;

        events.forEach(e => {
            if (e.base_amount_minor == null) return;
            const ym = e.date.slice(0, 7);
            if (!byMonth[ym]) byMonth[ym] = { income: 0, expense: 0 };
            if (e.type === 'income') { byMonth[ym].income += e.base_amount_minor; inc += e.base_amount_minor; }
            else { byMonth[ym].expense += e.base_amount_minor; exp += e.base_amount_minor; }
        });

        // Текущий баланс в базовой валюте
        let currentBalance = 0;
        allRows('SELECT * FROM fin_accounts WHERE archived = 0').forEach(a => {
            const sb = finConvertToBase(a.starting_balance_minor, a.currency, map, base);
            if (sb == null) missing = true; else currentBalance += sb;
        });
        allRows(`
            SELECT type, COALESCE(SUM(base_amount_minor), 0) AS s
            FROM fin_transactions WHERE type IN ('income','expense') GROUP BY type
        `).forEach(r => {
            if (r.type === 'income') currentBalance += Number(r.s || 0);
            else currentBalance -= Number(r.s || 0);
        });

        return {
            ok: true,
            base_currency: base,
            base_symbol: baseSymbol,
            horizon_days: horizonDays,
            has_missing_rates: missing,
            forecast_expense_minor: exp,
            forecast_income_minor: inc,
            projected_balance_minor: currentBalance + inc - exp,
            by_month: byMonth,
            upcoming: events.slice(0, 8)
        };
    });
    ipcMain.handle('finance-get-special', async () => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;
        finEnsureSeed();

        const goals = allRows(`
            SELECT * FROM fin_goals
            WHERE archived = 0
            ORDER BY created_at DESC
        `);

        const debts = allRows(`
            SELECT * FROM fin_debts
            WHERE archived = 0
            ORDER BY created_at DESC
        `);

        const recurring = allRows(`
            SELECT
                r.*,
                a.name AS account_name,
                a.icon AS account_icon,
                c.name AS category_name,
                c.icon AS category_icon
            FROM fin_recurring r
            LEFT JOIN fin_accounts a ON a.id = r.account_id
            LEFT JOIN fin_categories c ON c.id = r.category_id
            WHERE r.active = 1
            ORDER BY COALESCE(r.next_due_date, '9999-12-31'), r.title
        `);

        return { ok: true, goals, debts, recurring };
    });

    // ---------- ЦЕЛИ ----------
    ipcMain.handle('finance-create-goal', async (event, payload) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;

        const p = payload || {};
        const title = String(p.title || '').trim().slice(0, 120);
        const target = Number(p.target_minor);
        const saved = Number(p.saved_minor || 0);
        const currency = String(p.currency || '').toUpperCase();
        const deadline = finOptionalDate(p.deadline);
        const color = p.color ? String(p.color) : null;

        if (!title) return { ok: false, error: 'name' };
        if (!Number.isSafeInteger(target) || target <= 0) return { ok: false, error: 'target' };
        if (!Number.isSafeInteger(saved) || saved < 0) return { ok: false, error: 'saved' };

        const curErr = finCheckCurrencyRate(currency);
        if (curErr) return { ok: false, error: curErr };

        const id = finUid('goal');
        db.run(`
            INSERT INTO fin_goals
            (id, title, target_minor, currency, saved_minor, deadline, color, archived)
            VALUES (?, ?, ?, ?, ?, ?, ?, 0)
        `, [id, title, target, currency, saved, deadline, color]);

        persist();
        return { ok: true, id };
    });

    ipcMain.handle('finance-update-goal', async (event, payload) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;

        const p = payload || {};
        const id = String(p.id || '');
        const existing = allRows('SELECT * FROM fin_goals WHERE id = ?', [id])[0];
        if (!existing) return { ok: false, error: 'goal' };

        const title = p.title != null ? String(p.title).trim().slice(0, 120) : existing.title;
        const target = p.target_minor != null ? Number(p.target_minor) : existing.target_minor;
        const saved = p.saved_minor != null ? Number(p.saved_minor) : existing.saved_minor;
        const currency = p.currency != null ? String(p.currency).toUpperCase() : existing.currency;
        const deadline = p.deadline !== undefined ? finOptionalDate(p.deadline) : existing.deadline;
        const color = p.color !== undefined ? (p.color ? String(p.color) : null) : existing.color;
        const archived = p.archived != null ? (p.archived ? 1 : 0) : existing.archived;

        if (!title) return { ok: false, error: 'name' };
        if (!Number.isSafeInteger(target) || target <= 0) return { ok: false, error: 'target' };
        if (!Number.isSafeInteger(saved) || saved < 0) return { ok: false, error: 'saved' };

        const curErr = finCheckCurrencyRate(currency);
        if (curErr) return { ok: false, error: curErr };

        db.run(`
            UPDATE fin_goals
            SET title = ?, target_minor = ?, currency = ?, saved_minor = ?, deadline = ?, color = ?, archived = ?,
                updated_at = datetime('now','localtime')
            WHERE id = ?
        `, [title, target, currency, saved, deadline, color, archived, id]);

        persist();
        return { ok: true };
    });

    ipcMain.handle('finance-delete-goal', async (event, id) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;

        const goalId = String(id || '');
        db.run('DELETE FROM fin_goals WHERE id = ?', [goalId]);
        persist();
        return { ok: true };
    });

    // ---------- ДОЛГИ ----------
    ipcMain.handle('finance-create-debt', async (event, payload) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;

        const p = payload || {};
        const title = String(p.title || '').trim().slice(0, 120);
        const total = Number(p.total_minor);
        const paid = Number(p.paid_minor || 0);
        const currency = String(p.currency || '').toUpperCase();
        const direction = String(p.direction || 'owe');
        const dueDate = finOptionalDate(p.due_date);
        const counterpart = String(p.counterpart || '').trim().slice(0, 120) || null;

        if (!title) return { ok: false, error: 'name' };
        if (!Number.isSafeInteger(total) || total <= 0) return { ok: false, error: 'total' };
        if (!Number.isSafeInteger(paid) || paid < 0) return { ok: false, error: 'paid' };
        if (!['owe', 'owed'].includes(direction)) return { ok: false, error: 'direction' };

        const curErr = finCheckCurrencyRate(currency);
        if (curErr) return { ok: false, error: curErr };

        const id = finUid('debt');
        db.run(`
            INSERT INTO fin_debts
            (id, title, total_minor, currency, paid_minor, direction, due_date, counterpart, archived)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
        `, [id, title, total, currency, paid, direction, dueDate, counterpart]);

        persist();
        return { ok: true, id };
    });

    ipcMain.handle('finance-update-debt', async (event, payload) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;

        const p = payload || {};
        const id = String(p.id || '');
        const existing = allRows('SELECT * FROM fin_debts WHERE id = ?', [id])[0];
        if (!existing) return { ok: false, error: 'debt' };

        const title = p.title != null ? String(p.title).trim().slice(0, 120) : existing.title;
        const total = p.total_minor != null ? Number(p.total_minor) : existing.total_minor;
        const paid = p.paid_minor != null ? Number(p.paid_minor) : existing.paid_minor;
        const currency = p.currency != null ? String(p.currency).toUpperCase() : existing.currency;
        const direction = p.direction != null ? String(p.direction) : existing.direction;
        const dueDate = p.due_date !== undefined ? finOptionalDate(p.due_date) : existing.due_date;
        const counterpart = p.counterpart !== undefined ? (String(p.counterpart || '').trim().slice(0, 120) || null) : existing.counterpart;
        const archived = p.archived != null ? (p.archived ? 1 : 0) : existing.archived;

        if (!title) return { ok: false, error: 'name' };
        if (!Number.isSafeInteger(total) || total <= 0) return { ok: false, error: 'total' };
        if (!Number.isSafeInteger(paid) || paid < 0) return { ok: false, error: 'paid' };
        if (!['owe', 'owed'].includes(direction)) return { ok: false, error: 'direction' };

        const curErr = finCheckCurrencyRate(currency);
        if (curErr) return { ok: false, error: curErr };

        db.run(`
            UPDATE fin_debts
            SET title = ?, total_minor = ?, currency = ?, paid_minor = ?, direction = ?, due_date = ?, counterpart = ?, archived = ?,
                updated_at = datetime('now','localtime')
            WHERE id = ?
        `, [title, total, currency, paid, direction, dueDate, counterpart, archived, id]);

        persist();
        return { ok: true };
    });

    ipcMain.handle('finance-delete-debt', async (event, id) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;

        const debtId = String(id || '');
        db.run('DELETE FROM fin_debts WHERE id = ?', [debtId]);
        persist();
        return { ok: true };
    });

    // ---------- РЕГУЛЯРНЫЕ ПЛАТЕЖИ ----------
    ipcMain.handle('finance-create-recurring', async (event, payload) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;

        const p = payload || {};
        const title = String(p.title || '').trim().slice(0, 120);
        const type = String(p.type || 'expense');
        const amount = Number(p.amount_minor);
        const accountId = String(p.account_id || '');
        const categoryId = String(p.category_id || '');
        const periodType = String(p.period_type || 'monthly');
        const dayOfMonth = p.day_of_month != null ? Number(p.day_of_month) : null;
        const dayOfWeek = p.day_of_week != null ? Number(p.day_of_week) : null;
        const nextDueDate = finOptionalDate(p.next_due_date);
        const active = p.active === false ? 0 : 1;

        if (!title) return { ok: false, error: 'name' };
        if (!['income', 'expense'].includes(type)) return { ok: false, error: 'type' };
        if (!Number.isSafeInteger(amount) || amount <= 0) return { ok: false, error: 'amount' };
        if (!['monthly', 'weekly'].includes(periodType)) return { ok: false, error: 'period' };

        const acc = allRows('SELECT * FROM fin_accounts WHERE id = ?', [accountId])[0];
        if (!acc || acc.archived) return { ok: false, error: 'account' };

        const curErr = finCheckCurrencyRate(acc.currency);
        if (curErr) return { ok: false, error: curErr };

        if (categoryId) {
            const cat = allRows('SELECT * FROM fin_categories WHERE id = ?', [categoryId])[0];
            if (!cat || cat.archived || cat.is_group) return { ok: false, error: 'category' };
            if (cat.kind !== type) return { ok: false, error: 'category_kind' };
        }

        if (periodType === 'monthly') {
            if (dayOfMonth == null || !Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) return { ok: false, error: 'day' };
        } else {
            if (dayOfWeek == null || !Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6) return { ok: false, error: 'day' };
        }

        const id = finUid('rec');
        db.run(`
            INSERT INTO fin_recurring
            (id, title, amount_minor, currency, type, category_id, account_id, period_type, day_of_month, day_of_week, next_due_date, active)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [id, title, amount, acc.currency, type, categoryId, accountId, periodType, dayOfMonth, dayOfWeek, nextDueDate, active]);

        persist();
        return { ok: true, id };
    });

    ipcMain.handle('finance-update-recurring', async (event, payload) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;

        const p = payload || {};
        const id = String(p.id || '');
        const existing = allRows('SELECT * FROM fin_recurring WHERE id = ?', [id])[0];
        if (!existing) return { ok: false, error: 'recurring' };

        const title = p.title != null ? String(p.title).trim().slice(0, 120) : existing.title;
        const type = p.type != null ? String(p.type) : existing.type;
        const amount = p.amount_minor != null ? Number(p.amount_minor) : existing.amount_minor;
        const accountId = p.account_id != null ? String(p.account_id) : existing.account_id;
        const categoryId = p.category_id != null ? String(p.category_id) : existing.category_id;
        const periodType = p.period_type != null ? String(p.period_type) : existing.period_type;
        const dayOfMonth = p.day_of_month !== undefined ? (p.day_of_month != null ? Number(p.day_of_month) : null) : existing.day_of_month;
        const dayOfWeek = p.day_of_week !== undefined ? (p.day_of_week != null ? Number(p.day_of_week) : null) : existing.day_of_week;
        const nextDueDate = p.next_due_date !== undefined ? finOptionalDate(p.next_due_date) : existing.next_due_date;
        const active = p.active != null ? (p.active ? 1 : 0) : existing.active;

        if (!title) return { ok: false, error: 'name' };
        if (!['income', 'expense'].includes(type)) return { ok: false, error: 'type' };
        if (!Number.isSafeInteger(amount) || amount <= 0) return { ok: false, error: 'amount' };
        if (!['monthly', 'weekly'].includes(periodType)) return { ok: false, error: 'period' };

        const acc = allRows('SELECT * FROM fin_accounts WHERE id = ?', [accountId])[0];
        if (!acc || acc.archived) return { ok: false, error: 'account' };

        const curErr = finCheckCurrencyRate(acc.currency);
        if (curErr) return { ok: false, error: curErr };

        if (categoryId) {
            const cat = allRows('SELECT * FROM fin_categories WHERE id = ?', [categoryId])[0];
            if (!cat || cat.archived || cat.is_group) return { ok: false, error: 'category' };
            if (cat.kind !== type) return { ok: false, error: 'category_kind' };
        }

        if (periodType === 'monthly') {
            if (dayOfMonth == null || !Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) return { ok: false, error: 'day' };
        } else {
            if (dayOfWeek == null || !Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6) return { ok: false, error: 'day' };
        }

        db.run(`
            UPDATE fin_recurring
            SET title = ?, amount_minor = ?, currency = ?, type = ?, category_id = ?, account_id = ?,
                period_type = ?, day_of_month = ?, day_of_week = ?, next_due_date = ?, active = ?,
                updated_at = datetime('now','localtime')
            WHERE id = ?
        `, [title, amount, acc.currency, type, categoryId, accountId, periodType, dayOfMonth, dayOfWeek, nextDueDate, active, id]);

        persist();
        return { ok: true };
    });

    ipcMain.handle('finance-delete-recurring', async (event, id) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;

        const recId = String(id || '');
        db.run('DELETE FROM fin_recurring WHERE id = ?', [recId]);
        persist();
        return { ok: true };
    });
    ipcMain.handle('finance-get-bootstrap', async () => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;
        finEnsureSeed();

        const settings = finGetSettings();
        const currencies = finGetCurrencies();
        const map = finCurrencyMap();
        const base = settings.base_currency;

        const accounts = allRows(`
            SELECT
                a.*,
                COALESCE(SUM(
                    CASE
                        WHEN t.type = 'income' AND t.account_id = a.id THEN t.amount_minor
                        WHEN t.type = 'expense' AND t.account_id = a.id THEN -t.amount_minor
                        WHEN t.type = 'transfer' AND t.account_id = a.id THEN -t.amount_minor
                        WHEN t.type = 'transfer' AND t.to_account_id = a.id THEN t.amount_minor
                        ELSE 0
                    END
                ), 0) + a.starting_balance_minor AS balance_minor
            FROM fin_accounts a
            LEFT JOIN fin_transactions t ON t.account_id = a.id OR t.to_account_id = a.id
            GROUP BY a.id
            ORDER BY a.sort_order, a.name
        `).map(a => ({
            ...a,
            base_balance_minor: finConvertToBase(a.balance_minor, a.currency, map, base)
        }));

        const categories = allRows(`
            SELECT * FROM fin_categories
            ORDER BY is_group DESC, sort_order, name
        `);


        return { ok: true, settings, currencies, accounts, categories };
    });

    ipcMain.handle('finance-get-overview', async (event, payload) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;
        finEnsureSeed();

        const params = payload || {};
        const recentLimit = Math.min(20, Math.max(1, parseInt(params.recentLimit || 10, 10) || 10));

        const settings = finGetSettings();
        const currencies = finGetCurrencies();
        const map = finCurrencyMap();
        const base = settings.base_currency;
        const baseSymbol = (map[base] && map[base].symbol) || '₽';

        const [ms, me] = finMonthBounds(new Date());
        const [pms, pme] = finPrevMonthBounds(new Date());

        const accounts = allRows(`
            SELECT
                a.*,
                COALESCE(SUM(
                    CASE
                        WHEN t.type = 'income' AND t.account_id = a.id THEN t.amount_minor
                        WHEN t.type = 'expense' AND t.account_id = a.id THEN -t.amount_minor
                        WHEN t.type = 'transfer' AND t.account_id = a.id THEN -t.amount_minor
                        WHEN t.type = 'transfer' AND t.to_account_id = a.id THEN t.amount_minor
                        ELSE 0
                    END
                ), 0) + a.starting_balance_minor AS balance_minor
            FROM fin_accounts a
            LEFT JOIN fin_transactions t ON t.account_id = a.id OR t.to_account_id = a.id
            WHERE a.archived = 0
            GROUP BY a.id
            ORDER BY a.sort_order, a.name
        `).map(a => ({
            ...a,
            base_balance_minor: finConvertToBase(a.balance_minor, a.currency, map, base)
        }));

        let hasMissingRates = false;
        let totalBalance = 0;
        accounts.forEach(a => {
            if (a.base_balance_minor == null) hasMissingRates = true;
            else totalBalance += a.base_balance_minor;
        });

        const monthSums = { income: 0, expense: 0 };
        allRows(`
            SELECT type, COALESCE(SUM(base_amount_minor), 0) AS s
            FROM fin_transactions
            WHERE type IN ('income','expense') AND date >= ? AND date <= ?
            GROUP BY type
        `, [ms, me]).forEach(r => {
            monthSums[r.type] = r.s || 0;
        });

        const prevSums = { income: 0, expense: 0 };
        allRows(`
            SELECT type, COALESCE(SUM(base_amount_minor), 0) AS s
            FROM fin_transactions
            WHERE type IN ('income','expense') AND date >= ? AND date <= ?
            GROUP BY type
        `, [pms, pme]).forEach(r => {
            prevSums[r.type] = r.s || 0;
        });

        const daysElapsed = new Date().getDate() || 1;
        const avgDayExpense = Math.round((monthSums.expense || 0) / daysElapsed);

        const recent = allRows(`
            SELECT
                t.*,
                a.name AS account_name,
                ta.name AS to_account_name,
                c.name AS category_name,
                c.icon AS category_icon
            FROM fin_transactions t
            LEFT JOIN fin_accounts a ON a.id = t.account_id
            LEFT JOIN fin_accounts ta ON ta.id = t.to_account_id
            LEFT JOIN fin_categories c ON c.id = t.category_id
            ORDER BY t.date DESC, t.created_at DESC
            LIMIT ?
        `, [recentLimit]);

        const topExpenses = allRows(`
            SELECT
                t.*,
                a.name AS account_name,
                c.name AS category_name,
                c.icon AS category_icon
            FROM fin_transactions t
            LEFT JOIN fin_accounts a ON a.id = t.account_id
            LEFT JOIN fin_categories c ON c.id = t.category_id
            WHERE t.type = 'expense' AND t.date >= ? AND t.date <= ?
            ORDER BY t.amount_minor DESC
            LIMIT 5
        `, [ms, me]);

        const topCategories = allRows(`
            SELECT category_id, COALESCE(SUM(base_amount_minor), 0) AS sum_minor
            FROM fin_transactions
            WHERE type = 'expense' AND date >= ? AND date <= ? AND category_id IS NOT NULL
            GROUP BY category_id
            ORDER BY sum_minor DESC
            LIMIT 5
        `, [ms, me]);

        return {
            ok: true,
            base_currency: base,
            base_symbol: baseSymbol,
            has_missing_rates: hasMissingRates,
            total_balance_minor: totalBalance,
            month_income_minor: monthSums.income,
            month_expense_minor: monthSums.expense,
            month_diff_minor: (monthSums.income || 0) - (monthSums.expense || 0),
            avg_day_expense_minor: avgDayExpense,
            days_elapsed: daysElapsed,
            prev_month_income_minor: prevSums.income,
            prev_month_expense_minor: prevSums.expense,
            accounts,
            recent_transactions: recent,
            top_expenses: topExpenses,
            top_categories: topCategories
        };
    });
    ipcMain.handle('finance-list-transactions', async (event, payload) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;

        const p = payload || {};
        const type = p.type === 'income' ? 'income' : 'expense';

        const pageSize = Math.min(100, Math.max(10, parseInt(p.pageSize, 10) || 25));
        const page = Math.max(1, parseInt(p.page, 10) || 1);
        const offset = (page - 1) * pageSize;

        const sortBy = p.sortBy === 'amount' ? 'amount' : p.sortBy === 'category' ? 'category' : 'date';
        const sortDir = p.sortDir === 'asc' ? 'ASC' : 'DESC';

        const min = p.minBaseMinor == null ? null : Number(p.minBaseMinor);
        const max = p.maxBaseMinor == null ? null : Number(p.maxBaseMinor);

        if (min != null && (!Number.isSafeInteger(min) || min < 0)) return { ok: false, error: 'min' };
        if (max != null && (!Number.isSafeInteger(max) || max < 0)) return { ok: false, error: 'max' };

        const whereBase = ['t.type = ?'];
        const paramsBase = [type];

        if (p.accountId) {
            whereBase.push('t.account_id = ?');
            paramsBase.push(String(p.accountId));
        }

        // min/max фильтры применяются к уже агрегированному base_amount_minor,
        // поэтому нельзя использовать SUM() в WHERE — используем подзапрос.
if (min != null) {
  const n = Number(min);
  if (Number.isFinite(n)) {
    whereBase.push('t.base_amount_minor IS NOT NULL AND t.base_amount_minor >= ?');
    paramsBase.push(n);
  }
}

if (max != null) {
  const n = Number(max);
  if (Number.isFinite(n)) {
    whereBase.push('t.base_amount_minor IS NOT NULL AND t.base_amount_minor <= ?');
    paramsBase.push(n);
  }
}

        const whereList = [...whereBase];
        const paramsList = [...paramsBase];

        if (p.categoryId) {
            whereList.push('t.category_id = ?');
            paramsList.push(String(p.categoryId));
        } else if (p.groupId) {
            const ids = finCollectLeafDescendants(String(p.groupId));
            if (!ids.length) {
                whereList.push('1 = 0');
            } else {
                whereList.push(`t.category_id IN (${ids.map(() => '?').join(',')})`);
                paramsList.push(...ids);
            }
        }

        const whereBaseSql = whereBase.join(' AND ');
        const whereListSql = whereList.join(' AND ');

const orderSql = sortBy === 'amount'
  ? `
      CASE WHEN t.base_amount_minor IS NULL THEN 1 ELSE 0 END ASC,
      t.base_amount_minor ${sortDir},
      t.date DESC,
      t.created_at DESC
    `
  : sortBy === 'category'
    ? `COALESCE(gp.name, c.name, '') ${sortDir}, t.date DESC, t.created_at DESC`
    : `t.date ${sortDir}, t.created_at ${sortDir}`;

        const items = allRows(`
            SELECT
                t.*,
                a.name AS account_name,
                ta.name AS to_account_name,
                c.name AS category_name,
                c.icon AS category_icon,
                gp.name AS group_name,
                gp.icon AS group_icon
            FROM fin_transactions t
            LEFT JOIN fin_accounts a ON a.id = t.account_id
            LEFT JOIN fin_accounts ta ON ta.id = t.to_account_id
            LEFT JOIN fin_categories c ON c.id = t.category_id
            LEFT JOIN fin_categories gp ON gp.id = c.parent_id
            WHERE ${whereListSql}
            ORDER BY ${orderSql}
            LIMIT ? OFFSET ?
        `, [...paramsList, pageSize, offset]);

        const total = allRows(`
            SELECT COUNT(*) AS c
            FROM fin_transactions t
            WHERE ${whereListSql}
        `, paramsList)[0].c || 0;

        const filteredTotal = allRows(`
            SELECT COALESCE(SUM(t.base_amount_minor), 0) AS s
            FROM fin_transactions t
            WHERE ${whereListSql}
        `, paramsList)[0].s || 0;

        let segments = [];

        if (type === 'income') {
            segments = allRows(`
                SELECT
                    COALESCE(t.category_id, 'unknown') AS id,
                    COALESCE(c.name, 'Без категории') AS label,
                    COALESCE(c.icon, '💵') AS icon,
                    COALESCE(SUM(base_amount_minor), 0) AS value_base_minor
                FROM fin_transactions t
                LEFT JOIN fin_categories c ON c.id = t.category_id
                WHERE ${whereBaseSql}
                GROUP BY COALESCE(t.category_id, 'unknown'), COALESCE(c.name, 'Без категории'), COALESCE(c.icon, '💵')
                ORDER BY value_base_minor DESC
                LIMIT 20
            `, paramsBase);
        } else {
            segments = allRows(`
                SELECT
                    COALESCE(c.parent_id, t.category_id, 'unknown') AS id,
                    COALESCE(gp.name, c.name, 'Без категории') AS label,
                    COALESCE(gp.icon, c.icon, '💸') AS icon,
                    COALESCE(SUM(base_amount_minor), 0) AS value_base_minor
                FROM fin_transactions t
                LEFT JOIN fin_categories c ON c.id = t.category_id
                LEFT JOIN fin_categories gp ON gp.id = c.parent_id
                WHERE ${whereBaseSql}
                                GROUP BY COALESCE(c.parent_id, t.category_id, 'unknown'), COALESCE(gp.name, c.name, 'Без категории'), COALESCE(gp.icon, c.icon, '💸')
                ORDER BY value_base_minor DESC
                LIMIT 20
            `, paramsBase);
        }

        const now = new Date();
        const [ms, me] = finMonthBounds(now);
        const year = now.getFullYear();
        const ys = `${year}-01-01`;
        const ye = `${year}-12-31`;

        const monthTotal = allRows(`
            SELECT COALESCE(SUM(base_amount_minor), 0) AS s
            FROM fin_transactions
            WHERE type = ? AND date >= ? AND date <= ?
        `, [type, ms, me])[0].s || 0;

        const yearTotal = allRows(`
            SELECT COALESCE(SUM(base_amount_minor), 0) AS s
            FROM fin_transactions
            WHERE type = ? AND date >= ? AND date <= ?
        `, [type, ys, ye])[0].s || 0;

        return {
            ok: true,
            items,
            total,
            page,
            pageSize,
            month_total_minor: monthTotal,
            year_total_minor: yearTotal,
            filtered_total_minor: filteredTotal,
            segments
        };
    });
    ipcMain.handle('finance-set-base-currency', async (event, code) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;

        const c = String(code || '').toUpperCase();
        const currencies = finGetCurrencies();
        const found = currencies.find(x => x.code === c);
        if (!found) return { ok: false, error: 'currency' };

        const oldSettings = finGetSettings();
        const oldBase = oldSettings.base_currency;
        if (c === oldBase) return { ok: true };

        const oldRateNew = currencies.find(x => x.code === c)?.rate_to_base;
        if (oldRateNew == null || !Number.isFinite(Number(oldRateNew)) || Number(oldRateNew) <= 0) {
            return { ok: false, error: 'need_rate' };
        }

        db.run(`
            UPDATE fin_settings
            SET base_currency = ?, updated_at = datetime('now','localtime')
            WHERE id = 1
        `, [c]);

        currencies.forEach(cur => {
            let newRate = null;
            if (cur.code === c) newRate = 1;
            else if (cur.code === oldBase) newRate = 1 / Number(oldRateNew);
            else if (cur.rate_to_base != null && Number.isFinite(Number(cur.rate_to_base))) {
                newRate = Number(cur.rate_to_base) / Number(oldRateNew);
            }

            db.run(`
                UPDATE fin_currencies
                SET rate_to_base = ?, updated_at = datetime('now','localtime')
                WHERE code = ?
            `, [newRate, cur.code]);
        });

        finRecalcAllBaseAmounts();
        persist();
        return { ok: true };
    });

    ipcMain.handle('finance-set-currency-rate', async (event, payload) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;

        const code = String((payload && payload.code) || '').toUpperCase();
        const rate = Number(payload && payload.rate);
        const settings = finGetSettings();

        if (!code) return { ok: false, error: 'code' };
        if (!allRows('SELECT code FROM fin_currencies WHERE code = ?', [code]).length) return { ok: false, error: 'currency' };

        let finalRate = rate;
        if (code === settings.base_currency) finalRate = 1;
        else if (!Number.isFinite(rate) || rate <= 0) return { ok: false, error: 'rate' };

        db.run(`
            UPDATE fin_currencies
            SET rate_to_base = ?, updated_at = datetime('now','localtime')
            WHERE code = ?
        `, [finalRate, code]);

        finRecalcAllBaseAmounts();
        persist();
        return { ok: true, code, rate: finalRate };
    });

    ipcMain.handle('finance-create-account', async (event, payload) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;

        const name = String((payload && payload.name) || '').trim();
        const type = String((payload && payload.type) || 'card');
        const currency = String((payload && payload.currency) || '').toUpperCase();
        const starting = Number(payload && payload.starting_balance_minor);
        const icon = payload && payload.icon ? String(payload.icon) : null;
        const color = payload && payload.color ? String(payload.color) : null;

        if (!name) return { ok: false, error: 'name' };
        if (!['cash', 'card', 'savings', 'broker', 'crypto', 'other'].includes(type)) return { ok: false, error: 'type' };
        if (!Number.isSafeInteger(starting)) return { ok: false, error: 'starting' };

        const settings = finGetSettings();
        const map = finCurrencyMap();
        if (!map[currency]) return { ok: false, error: 'currency' };
        if (currency !== settings.base_currency && (!map[currency] || map[currency].rate_to_base == null || map[currency].rate_to_base <= 0)) {
            return { ok: false, error: 'rate' };
        }

        const maxSort = allRows('SELECT COALESCE(MAX(sort_order), 0) AS m FROM fin_accounts')[0].m || 0;
        const id = finUid('acc');

        db.run(`
            INSERT INTO fin_accounts
            (id, name, type, currency, starting_balance_minor, icon, color, archived, sort_order)
            VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
        `, [id, name, type, currency, starting, icon, color, maxSort + 1]);

        persist();
        return { ok: true, id };
    });

    ipcMain.handle('finance-update-account', async (event, payload) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;

        const id = String((payload && payload.id) || '');
        const acc = allRows('SELECT * FROM fin_accounts WHERE id = ?', [id])[0];
        if (!acc) return { ok: false, error: 'account' };

        const name = payload.name != null ? String(payload.name).trim() : acc.name;
        const type = payload.type != null ? String(payload.type) : acc.type;
        const currency = payload.currency != null ? String(payload.currency).toUpperCase() : acc.currency;
        const starting = payload.starting_balance_minor != null ? Number(payload.starting_balance_minor) : acc.starting_balance_minor;
        const icon = payload.icon !== undefined ? (payload.icon ? String(payload.icon) : null) : acc.icon;
        const color = payload.color !== undefined ? (payload.color ? String(payload.color) : null) : acc.color;
        const archived = payload.archived != null ? (payload.archived ? 1 : 0) : acc.archived;
        const sort_order = payload.sort_order != null ? Number(payload.sort_order) : acc.sort_order;

        if (!name) return { ok: false, error: 'name' };
        if (!['cash', 'card', 'savings', 'broker', 'crypto', 'other'].includes(type)) return { ok: false, error: 'type' };
        if (!Number.isSafeInteger(starting)) return { ok: false, error: 'starting' };

        if (currency !== acc.currency) {
            const txCount = allRows(`
                SELECT COUNT(*) AS c FROM fin_transactions
                WHERE account_id = ? OR to_account_id = ?
            `, [id, id])[0].c || 0;
            if (txCount > 0) return { ok: false, error: 'currency_locked' };

            const settings = finGetSettings();
            const map = finCurrencyMap();
            if (!map[currency]) return { ok: false, error: 'currency' };
            if (currency !== settings.base_currency && (!map[currency] || map[currency].rate_to_base == null || map[currency].rate_to_base <= 0)) {
                return { ok: false, error: 'rate' };
            }
        }

        db.run(`
            UPDATE fin_accounts
            SET name = ?, type = ?, currency = ?, starting_balance_minor = ?, icon = ?, color = ?, archived = ?, sort_order = ?,
                updated_at = datetime('now','localtime')
            WHERE id = ?
        `, [name, type, currency, starting, icon, color, archived, sort_order, id]);

        persist();
        return { ok: true };
    });

    ipcMain.handle('finance-delete-account', async (event, id) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;

        const accId = String(id || '');
        const acc = allRows('SELECT * FROM fin_accounts WHERE id = ?', [accId])[0];
        if (!acc) return { ok: false, error: 'account' };

        const txCount = allRows(`
            SELECT COUNT(*) AS c FROM fin_transactions
            WHERE account_id = ? OR to_account_id = ?
        `, [accId, accId])[0].c || 0;

        if (txCount > 0) {
            db.run(`
                UPDATE fin_accounts SET archived = 1, updated_at = datetime('now','localtime') WHERE id = ?
            `, [accId]);
        } else {
            db.run('DELETE FROM fin_accounts WHERE id = ?', [accId]);
        }

        persist();
        return { ok: true, archived: txCount > 0 };
    });
    // ---------- КАТЕГОРИИ ----------
    ipcMain.handle('finance-create-category', async (event, payload) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;

        const name = String((payload && payload.name) || '').trim().slice(0, 80);
        const kind = String((payload && payload.kind) || '');
        const isGroup = payload && payload.is_group ? 1 : 0;
        const icon = String((payload && payload.icon) || '📁').trim().slice(0, 8) || '📁';
        const color = payload && payload.color ? String(payload.color) : null;

        if (!name) return { ok: false, error: 'name' };
        if (!['income', 'expense', 'transfer'].includes(kind)) return { ok: false, error: 'kind' };

        let parentId = null;
        if (!isGroup) {
            parentId = payload && payload.parent_id ? String(payload.parent_id) : null;
            if (parentId) {
                const parent = allRows('SELECT * FROM fin_categories WHERE id = ?', [parentId])[0];
                if (!parent || parent.archived || !parent.is_group) return { ok: false, error: 'parent' };
                if (parent.kind !== kind) return { ok: false, error: 'parent_kind' };
            }
        }

        const maxSort = allRows('SELECT COALESCE(MAX(sort_order), 0) AS m FROM fin_categories')[0].m || 0;
        const id = finUid('cat');

        db.run(`
            INSERT INTO fin_categories
            (id, parent_id, name, icon, kind, is_group, color, archived, sort_order)
            VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
        `, [id, parentId, name, icon, kind, isGroup, color, maxSort + 1]);

        persist();
        return { ok: true, id };
    });

    ipcMain.handle('finance-update-category', async (event, payload) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;

        const id = String((payload && payload.id) || '');
        const cat = allRows('SELECT * FROM fin_categories WHERE id = ?', [id])[0];
        if (!cat) return { ok: false, error: 'category' };

        const name = payload.name != null ? String(payload.name).trim().slice(0, 80) : cat.name;
        const kind = payload.kind != null ? String(payload.kind) : cat.kind;
        const isGroup = payload.is_group != null ? (payload.is_group ? 1 : 0) : cat.is_group;
        const icon = payload.icon !== undefined ? (String(payload.icon).trim().slice(0, 8) || '📁') : cat.icon;
        const color = payload.color !== undefined ? (payload.color ? String(payload.color) : null) : cat.color;
        const archived = payload.archived != null ? (payload.archived ? 1 : 0) : cat.archived;
        const sort_order = payload.sort_order != null ? Number(payload.sort_order) : cat.sort_order;

        if (!name) return { ok: false, error: 'name' };
        if (!['income', 'expense', 'transfer'].includes(kind)) return { ok: false, error: 'kind' };

        let parentId = payload.parent_id !== undefined ? (payload.parent_id ? String(payload.parent_id) : null) : cat.parent_id;

        if (isGroup) {
            parentId = null;
            if (archived === 1) {
                const kids = allRows('SELECT COUNT(*) AS c FROM fin_categories WHERE parent_id = ? AND archived = 0', [id])[0].c || 0;
                if (kids > 0) return { ok: false, error: 'has_children' };
            }
        } else {
            if (!parentId) return { ok: false, error: 'parent_required' };
            const parent = allRows('SELECT * FROM fin_categories WHERE id = ?', [parentId])[0];
            if (!parent || parent.archived || !parent.is_group) return { ok: false, error: 'parent' };
            if (parent.kind !== kind) return { ok: false, error: 'parent_kind' };
        }

        db.run(`
            UPDATE fin_categories
            SET parent_id = ?, name = ?, icon = ?, kind = ?, is_group = ?, color = ?, archived = ?, sort_order = ?,
                updated_at = datetime('now','localtime')
            WHERE id = ?
        `, [parentId, name, icon, kind, isGroup, color, archived, sort_order, id]);

        persist();
        return { ok: true };
    });

    ipcMain.handle('finance-delete-category', async (event, id) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;

        const catId = String(id || '');
        const cat = allRows('SELECT * FROM fin_categories WHERE id = ?', [catId])[0];
        if (!cat) return { ok: false, error: 'category' };

        if (cat.is_group) {
            const kids = allRows('SELECT COUNT(*) AS c FROM fin_categories WHERE parent_id = ? AND archived = 0', [catId])[0].c || 0;
            if (kids > 0) return { ok: false, error: 'has_children' };
        }

        const txCount = allRows('SELECT COUNT(*) AS c FROM fin_transactions WHERE category_id = ?', [catId])[0].c || 0;

        if (txCount > 0) {
            db.run(`UPDATE fin_categories SET archived = 1, updated_at = datetime('now','localtime') WHERE id = ?`, [catId]);
        } else {
            db.run('DELETE FROM fin_categories WHERE id = ?', [catId]);
        }

        persist();
        return { ok: true, archived: txCount > 0 };
    });
        // ---------- БЮДЖЕТЫ ----------
    ipcMain.handle('finance-list-budgets', async (event, payload) => {
    if (!db) return { ok: false, error: 'no_db' };
    await dbReady;
    finEnsureSeed();

    const period = finPeriodBoundsFromPayload(payload || {});
    const settings = finGetSettings();
    const currencies = finCurrencyMap();
    const base = settings.base_currency;
    const baseSymbol = (currencies[base] && currencies[base].symbol) || '₽';
    const budgets = allRows(`
        SELECT * FROM fin_budgets
        WHERE period_start = ? AND period_end = ?
        ORDER BY created_at
    `, [period.start, period.end]);

    const cats = allRows('SELECT * FROM fin_categories');
    const catMap = new Map(cats.map(c => [c.id, c]));

    const children = new Map();
    cats.forEach(c => {
        const pid = c.parent_id || '';
        if (!children.has(pid)) children.set(pid, []);
        children.get(pid).push(c);
    });

    function leavesOf(id) {
        const cat = catMap.get(id);
        if (!cat) return [id];
        if (!cat.is_group) return [id];

        const out = [];
        const stack = [id];
        const seen = new Set();

        while (stack.length) {
            const cur = stack.pop();
            if (!cur || seen.has(cur)) continue;
            seen.add(cur);

            const kids = children.get(cur) || [];
            kids.forEach(k => {
                if (k.is_group) stack.push(k.id);
                else out.push(k.id);
            });
        }

        return out.length ? out : [id];
    }

    const spentRows = allRows(`
        SELECT
            category_id,
            COALESCE(SUM(base_amount_minor), 0) AS spent
        FROM fin_transactions
        WHERE type = 'expense' AND date >= ? AND date <= ?
        GROUP BY category_id
    `, [period.start, period.end]);

    const spentMap = new Map(spentRows.map(r => [r.category_id || 'unknown', Number(r.spent || 0)]));

    const items = budgets.map(b => {
        const cat = catMap.get(b.category_id);
        const leaves = cat && cat.is_group ? leavesOf(cat.id) : [b.category_id];

        const spent = leaves.reduce((sum, leafId) => sum + Number(spentMap.get(leafId) || 0), 0);
        const limit = Number(b.limit_minor || 0);
        const percent = limit > 0 ? Math.round((spent / limit) * 100) : 0;

        return {
            ...b,
            category_name: cat ? cat.name : 'Удалённая категория',
            category_icon: cat ? cat.icon : '❓',
            category_is_group: cat ? cat.is_group : 0,
            category_kind: cat ? cat.kind : 'expense',
            parent_id: cat ? cat.parent_id : null,
            spent_minor: spent,
            remaining_minor: limit - spent,
            percent
        };
    });

    const budgetCatIds = new Set(items.map(i => i.category_id));

    function hasBudgetAncestor(catId) {
        let cur = catMap.get(catId);
        if (!cur) return false;

        let guard = 0;
        while (cur && cur.parent_id && guard < 20) {
            if (budgetCatIds.has(cur.parent_id)) return true;
            cur = catMap.get(cur.parent_id);
            guard++;
        }

        return false;
    }

    let overallLimit = 0;
    let overallSpent = 0;
    let hasNestedExcluded = false;

    items.forEach(i => {
        if (hasBudgetAncestor(i.category_id)) {
            hasNestedExcluded = true;
            return;
        }

        overallLimit += Number(i.limit_minor || 0);
        overallSpent += Number(i.spent_minor || 0);
    });

    const overallPercent = overallLimit > 0 ? Math.round((overallSpent / overallLimit) * 100) : 0;

    return {
        ok: true,
        base_currency: base,
        base_symbol: baseSymbol,
        period_type: period.period_type,
        period_start: period.start,
        period_end: period.end,
        period_label: period.label,
        items,
        overall_limit_minor: overallLimit,
        overall_spent_minor: overallSpent,
        overall_remaining_minor: overallLimit - overallSpent,
        overall_percent: overallPercent,
        has_nested_excluded: hasNestedExcluded
    };
});
    ipcMain.handle('finance-copy-budget', async (event, id) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;

        const budgetId = String(id || '');
        const existing = allRows('SELECT * FROM fin_budgets WHERE id = ?', [budgetId])[0];
        if (!existing) return { ok: false, error: 'budget' };

        const next = finNextPeriodBounds(existing.period_type, existing.period_start, existing.period_end);

        const dup = allRows(
            `SELECT id FROM fin_budgets WHERE category_id = ? AND period_start = ? AND period_end = ?`,
            [existing.category_id, next.start, next.end]
        )[0];

        if (dup) return { ok: false, error: 'exists' };

        const newId = finUid('bud');

        db.run(`
            INSERT INTO fin_budgets
            (id, category_id, period_type, period_start, period_end, limit_minor)
            VALUES (?, ?, ?, ?, ?, ?)
        `, [newId, existing.category_id, next.period_type, next.start, next.end, existing.limit_minor]);

        persist();

        return {
            ok: true,
            id: newId,
            period_start: next.start,
            period_end: next.end,
            period_label: next.label
        };
    });
    ipcMain.handle('finance-build-report', async (event, payload) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;
        finEnsureSeed();

        const p = payload || {};
        const period = finPeriodBoundsFromPayload({ period_type: p.period_type || 'month' });
        const settings = finGetSettings();
        const map = finCurrencyMap();
        const base = settings.base_currency;
        const sym = (map[base] && map[base].symbol) || '₽';
        const [ms, me] = [period.start, period.end];

        const sums = { income: 0, expense: 0 };
        allRows(`
            SELECT type, COALESCE(SUM(base_amount_minor),0) AS s
            FROM fin_transactions WHERE type IN ('income','expense') AND date >= ? AND date <= ? GROUP BY type
        `, [ms, me]).forEach(r => { sums[r.type] = Number(r.s || 0); });
        const net = sums.income - sums.expense;
        const days = Math.max(1, Math.round((new Date(me + 'T00:00:00') - new Date(ms + 'T00:00:00')) / 86400000) + 1);
        const avgDay = Math.round(sums.expense / days);

        const topCats = allRows(`
            SELECT COALESCE(gp.name, c.name, 'Без категории') AS label, COALESCE(gp.icon, c.icon, '💸') AS icon,
                   COALESCE(SUM(t.base_amount_minor),0) AS s
            FROM fin_transactions t
            LEFT JOIN fin_categories c ON c.id = t.category_id
            LEFT JOIN fin_categories gp ON gp.id = c.parent_id
            WHERE t.type='expense' AND t.date >= ? AND t.date <= ?
            GROUP BY COALESCE(gp.name, c.name, 'Без категории'), COALESCE(gp.icon, c.icon, '💸')
            ORDER BY s DESC LIMIT 8
        `, [ms, me]);
        const topTotal = topCats.reduce((a, c) => a + Number(c.s || 0), 0) || 1;

        const dynRows = allRows(`
            SELECT substr(date,1,7) AS ym, type, COALESCE(SUM(base_amount_minor),0) AS s
            FROM fin_transactions WHERE type IN ('income','expense') AND date >= ? AND date <= ? GROUP BY ym, type
        `, [ms, me]);
        const dynMap = {};
        dynRows.forEach(r => { if (!dynMap[r.ym]) dynMap[r.ym] = { income: 0, expense: 0 }; dynMap[r.ym][r.type] = Number(r.s || 0); });
        const dynKeys = Object.keys(dynMap).sort();

        const budgets = allRows(`
        SELECT b.*, c.name AS cat_name, c.icon AS cat_icon, c.is_group AS cat_group, c.parent_id AS cat_parent
        FROM fin_budgets b LEFT JOIN fin_categories c ON c.id = b.category_id
        WHERE b.period_start = ? AND b.period_end = ? ORDER BY b.created_at
        `, [ms, me]);
        const spentByCat = {};
        allRows(`
            SELECT category_id, COALESCE(SUM(base_amount_minor),0) AS s
            FROM fin_transactions WHERE type='expense' AND date >= ? AND date <= ? GROUP BY category_id
        `, [ms, me]).forEach(r => { spentByCat[r.category_id || 'unknown'] = Number(r.s || 0); });
        const catsAll = allRows('SELECT id, parent_id, is_group FROM fin_categories');
        const catMap2 = new Map(catsAll.map(c => [c.id, c]));
        const children2 = new Map();
        catsAll.forEach(c => { const pid = c.parent_id || ''; if (!children2.has(pid)) children2.set(pid, []); children2.get(pid).push(c); });
        function leavesOf2(id) {
            const cat = catMap2.get(id);
            if (!cat || !cat.is_group) return [id];
            const out = []; const stack = [id]; const seen = new Set();
            while (stack.length) { const cur = stack.pop(); if (!cur || seen.has(cur)) continue; seen.add(cur);
                (children2.get(cur) || []).forEach(k => { if (k.is_group) stack.push(k.id); else out.push(k.id); }); }
            return out.length ? out : [id];
        }

        const genAt = new Date().toLocaleString('ru-RU');

        const topHtml = topCats.map(c => {
            const pct = Math.round((Number(c.s || 0) / topTotal) * 100);
            return `<tr><td>${finEsc(c.icon)} ${finEsc(c.label)}</td><td class="r">${finEsc(finFmtMoney(c.s, sym))}</td><td class="r">${pct}%</td><td><div class="bar"><span style="width:${Math.min(100, pct)}%"></span></div></td></tr>`;
        }).join('') || `<tr><td colspan="4" class="muted">Нет трат за период</td></tr>`;

        const dynHtml = dynKeys.map(ym => {
            const d = dynMap[ym];
            return `<tr><td>${finEsc(ym)}</td><td class="r pos">${finEsc(finFmtMoney(d.income, sym))}</td><td class="r neg">${finEsc(finFmtMoney(d.expense, sym))}</td><td class="r">${finEsc(finFmtMoney(d.income - d.expense, sym))}</td></tr>`;
        }).join('') || `<tr><td colspan="4" class="muted">Нет данных</td></tr>`;

        const budHtml = budgets.map(b => {
            const leaves = b.cat_group ? leavesOf2(b.category_id) : [b.category_id];
            const spent = leaves.reduce((a, id) => a + Number(spentByCat[id] || 0), 0);
            const lim = Number(b.limit_minor || 0);
            const pct = lim > 0 ? Math.round((spent / lim) * 100) : 0;
            const cls = pct > 100 ? 'neg' : pct >= 80 ? 'warn' : 'pos';
            const name = b.cat_group ? `${finEsc(b.cat_icon)} ${finEsc(b.cat_name)} (группа)` : `${finEsc(b.cat_icon || '')} ${finEsc(b.cat_name || 'категория')}`;
            return `<tr><td>${name}</td><td class="r">${finEsc(finFmtMoney(lim, sym))}</td><td class="r">${finEsc(finFmtMoney(spent, sym))}</td><td class="r ${cls}">${pct}%</td></tr>`;
        }).join('') || `<tr><td colspan="4" class="muted">Бюджеты на период не заданы</td></tr>`;

        const html = `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><title>Monolith · Отчёт ${finEsc(period.label)}</title>
<style>
*{box-sizing:border-box} body{font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1f2937;background:#fff;margin:0;padding:32px}
h1{font-size:22px;margin:0 0 4px} h2{font-size:15px;margin:26px 0 8px;color:#374151;border-bottom:1px solid #e5e7eb;padding-bottom:4px}
.meta{color:#6b7280;font-size:12px;margin-bottom:18px}
.cards{display:flex;gap:12px;flex-wrap:wrap;margin-bottom:8px}
.card{flex:1;min-width:150px;border:1px solid #e5e7eb;border-radius:10px;padding:12px 14px}
.card .l{font-size:11px;color:#6b7280;text-transform:uppercase;letter-spacing:.4px}
.card .v{font-size:18px;font-weight:700;margin-top:4px}
.pos{color:#15803d}.neg{color:#b91c1c}.warn{color:#b45309}.muted{color:#9ca3af}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{text-align:left;padding:7px 8px;border-bottom:1px solid #f1f5f9}
th{font-size:11px;text-transform:uppercase;color:#6b7280;letter-spacing:.3px}
td.r,th.r{text-align:right;white-space:nowrap}
.bar{height:8px;background:#f1f5f9;border-radius:99px;overflow:hidden;min-width:80px}
.bar span{display:block;height:100%;background:#3b82f6}
.foot{margin-top:26px;color:#9ca3af;font-size:11px}
@media print{body{padding:16px}}
</style></head><body>
<h1>MONOLITH · Финансовый отчёт</h1>
<div class="meta">Период: <b>${finEsc(period.label)}</b> (${finEsc(period.start)} — ${finEsc(period.end)}) · Базовая валюта: ${finEsc(base)} · Создан: ${finEsc(genAt)}</div>

<h2>Итоги</h2>
<div class="cards">
<div class="card"><div class="l">Доходы</div><div class="v pos">${finEsc(finFmtMoney(sums.income, sym))}</div></div>
<div class="card"><div class="l">Расходы</div><div class="v neg">${finEsc(finFmtMoney(sums.expense, sym))}</div></div>
<div class="card"><div class="l">Остаток</div><div class="v ${net >= 0 ? 'pos' : 'neg'}">${finEsc(finFmtMoney(net, sym))}</div></div>
<div class="card"><div class="l">Средний расход/день</div><div class="v">${finEsc(finFmtMoney(avgDay, sym))}</div></div>
</div>

<h2>Топ категорий расходов</h2>
<table><thead><tr><th>Категория</th><th class="r">Сумма</th><th class="r">Доля</th><th></th></tr></thead><tbody>${topHtml}</tbody></table>

<h2>Динамика по месяцам</h2>
<table><thead><tr><th>Месяц</th><th class="r">Доходы</th><th class="r">Расходы</th><th class="r">Остаток</th></tr></thead><tbody>${dynHtml}</tbody></table>

<h2>Бюджеты периода</h2>
<table><thead><tr><th>Категория</th><th class="r">Лимит</th><th class="r">Потрачено</th><th class="r">Прогресс</th></tr></thead><tbody>${budHtml}</tbody></table>

<div class="foot">Сформировано локально приложением Monolith. Все данные хранятся на вашем компьютере.</div>
</body></html>`;

        return { ok: true, html, period_label: period.label, period_start: period.start, period_end: period.end };
    });

    ipcMain.handle('finance-save-report-html', async (event, payload) => {
        if (!db) return { ok: false, error: 'no_db' };
        const html = String((payload && payload.html) || '');
        if (!html) return { ok: false, error: 'empty' };
        const safe = String((payload && payload.name) || 'monolith-report').replace(/[\\/:*?"<>|]/g, '_');
        const res = await dialog.showSaveDialog(mainWindow, {
            defaultPath: path.join(app.getPath('documents'), `${safe}.html`),
            filters: [{ name: 'HTML', extensions: ['html'] }]
        });
        if (res.canceled || !res.filePath) return { ok: false, canceled: true };
        try { fs.writeFileSync(res.filePath, html, 'utf8'); return { ok: true, path: res.filePath }; }
        catch (e) { logCrash(e); return { ok: false, error: 'write' }; }
    });

    ipcMain.handle('finance-export-report-pdf', async (event, payload) => {
        if (!db) return { ok: false, error: 'no_db' };
        const html = String((payload && payload.html) || '');
        if (!html) return { ok: false, error: 'empty' };

        const tmp = path.join(DATA_DIR, `report_tmp_${Date.now()}.html`);
        let win = null;
        try {
            fs.writeFileSync(tmp, html, 'utf8');
            win = new BrowserWindow({ show: false, width: 1000, height: 1400, webPreferences: { contextIsolation: true, nodeIntegration: false } });
            await win.loadFile(tmp);
            const pdf = await win.webContents.printToPDF({ pageSize: 'A4', printBackground: true, marginsType: 1 });

            const stamp = new Date().toISOString().slice(0, 10);
            const res = await dialog.showSaveDialog(mainWindow, {
                defaultPath: path.join(app.getPath('documents'), `monolith-report-${stamp}.pdf`),
                filters: [{ name: 'PDF', extensions: ['pdf'] }]
            });
            if (res.canceled || !res.filePath) return { ok: false, canceled: true };
            fs.writeFileSync(res.filePath, pdf);
            return { ok: true, path: res.filePath };
        } catch (e) {
            logCrash(e);
            return { ok: false, error: 'pdf' };
        } finally {
            if (win && !win.isDestroyed()) win.close();
            try { fs.unlinkSync(tmp); } catch (_) {}
        }
    });
    ipcMain.handle('finance-export-csv', async () => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;

        const result = await dialog.showSaveDialog(mainWindow, {
            defaultPath: path.join(
                app.getPath('documents'),
                `monolith-finance-${new Date().toISOString().slice(0, 10)}.csv`
            ),
            filters: [{ name: 'CSV', extensions: ['csv'] }]
        });

        if (result.canceled || !result.filePath) return { ok: false, canceled: true };

        const settings = finGetSettings();
        const base = settings.base_currency || 'RUB';

        const rows = allRows(`
            SELECT
                t.date,
                t.type,
                t.amount_minor,
                t.currency,
                t.base_amount_minor,
                a.name AS account_name,
                ta.name AS to_account_name,
                c.name AS category_name,
                gp.name AS group_name,
                t.comment
            FROM fin_transactions t
            LEFT JOIN fin_accounts a ON a.id = t.account_id
            LEFT JOIN fin_accounts ta ON ta.id = t.to_account_id
            LEFT JOIN fin_categories c ON c.id = t.category_id
            LEFT JOIN fin_categories gp ON gp.id = c.parent_id
            ORDER BY t.date DESC, t.created_at DESC
        `);

        const header = [
            'Дата',
            'Тип',
            'Сумма',
            'Валюта',
            'Сумма в базовой валюте',
            'Базовая валюта',
            'Счёт',
            'Счёт назначения',
            'Категория',
            'Группа',
            'Комментарий'
        ];

        const lines = [header.join(';')];

        rows.forEach(r => {
            const amount = (Number(r.amount_minor || 0) / 100).toFixed(2).replace('.', ',');
            const baseAmount = r.base_amount_minor != null
                ? (Number(r.base_amount_minor) / 100).toFixed(2).replace('.', ',')
                : '';

            const typeLabel = r.type === 'income'
                ? 'Доход'
                : r.type === 'expense'
                    ? 'Расход'
                    : 'Перевод';

            lines.push([
                r.date || '',
                typeLabel,
                amount,
                r.currency || '',
                baseAmount,
                base,
                r.account_name || '',
                r.to_account_name || '',
                r.category_name || '',
                r.group_name || '',
                r.comment || ''
            ].map(finCsvEscape).join(';'));
        });

        try {
            fs.writeFileSync(
                result.filePath,
                '\uFEFF' + lines.join('\r\n'),
                'utf8'
            );
            return { ok: true, path: result.filePath, count: rows.length };
        } catch (err) {
            console.error('[Finance CSV Export Error]', err);
            return { ok: false, error: 'write' };
        }
    });
    ipcMain.handle('finance-create-budget', async (event, payload) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;

        const p = payload || {};
        const period = finPeriodBoundsFromPayload(p);

        const categoryId = String(p.category_id || '');
        const limit = Number(p.limit_minor);

        if (!categoryId) return { ok: false, error: 'category' };
        if (!Number.isSafeInteger(limit) || limit <= 0) return { ok: false, error: 'limit' };

        const cat = allRows('SELECT * FROM fin_categories WHERE id = ?', [categoryId])[0];
        if (!cat || cat.archived) return { ok: false, error: 'category' };
        if (cat.kind !== 'expense') return { ok: false, error: 'kind' };

        const exists = allRows(`
            SELECT id FROM fin_budgets
            WHERE category_id = ? AND period_start = ? AND period_end = ?
        `, [categoryId, period.start, period.end])[0];

        if (exists) return { ok: false, error: 'exists' };

        const id = finUid('bud');

        db.run(`
            INSERT INTO fin_budgets
            (id, category_id, period_type, period_start, period_end, limit_minor)
            VALUES (?, ?, ?, ?, ?, ?)
        `, [id, categoryId, period.period_type, period.start, period.end, limit]);

        persist();
        return { ok: true, id, period_start: period.start, period_end: period.end, period_label: period.label };
    });

    ipcMain.handle('finance-update-budget', async (event, payload) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;

        const p = payload || {};
        const id = String(p.id || '');
        const limit = Number(p.limit_minor);

        const existing = allRows('SELECT * FROM fin_budgets WHERE id = ?', [id])[0];
        if (!existing) return { ok: false, error: 'budget' };
        if (!Number.isSafeInteger(limit) || limit <= 0) return { ok: false, error: 'limit' };

        db.run(`
            UPDATE fin_budgets
            SET limit_minor = ?, updated_at = datetime('now','localtime')
            WHERE id = ?
        `, [limit, id]);

        persist();
        return { ok: true };
    });

    ipcMain.handle('finance-delete-budget', async (event, id) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;

        const budgetId = String(id || '');
        const existing = allRows('SELECT id FROM fin_budgets WHERE id = ?', [budgetId])[0];
        if (!existing) return { ok: false, error: 'budget' };

        db.run('DELETE FROM fin_budgets WHERE id = ?', [budgetId]);
        persist();
        return { ok: true };
    });
    ipcMain.handle('finance-create-transaction', async (event, payload) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;

        const type = String((payload && payload.type) || '');
        if (!['income', 'expense', 'transfer'].includes(type)) return { ok: false, error: 'type' };

        const amount = Number(payload && payload.amount_minor);
        if (!Number.isSafeInteger(amount) || amount <= 0) return { ok: false, error: 'amount' };

        const date = /^\d{4}-\d{2}-\d{2}$/.test(String(payload.date || '')) ? String(payload.date) : finToDateISO(new Date());
        const accountId = String((payload && payload.account_id) || '');
        const acc = allRows('SELECT * FROM fin_accounts WHERE id = ?', [accountId])[0];
        if (!acc || acc.archived) return { ok: false, error: 'account' };

        const settings = finGetSettings();
        const map = finCurrencyMap();
        const currency = acc.currency;
        if (currency !== settings.base_currency && (!map[currency] || map[currency].rate_to_base == null || map[currency].rate_to_base <= 0)) {
            return { ok: false, error: 'rate' };
        }

        const baseAmount = finConvertToBase(amount, currency, map, settings.base_currency);
        if (baseAmount == null) return { ok: false, error: 'rate' };

        let toAccountId = null;
        if (type === 'transfer') {
            toAccountId = String((payload && payload.to_account_id) || '');
            const to = allRows('SELECT * FROM fin_accounts WHERE id = ?', [toAccountId])[0];
            if (!to || to.archived || to.id === acc.id || to.currency !== currency) return { ok: false, error: 'to_account' };
        }

        let categoryId = null;
        if (type !== 'transfer') {
            categoryId = String((payload && payload.category_id) || '');
            const cat = allRows('SELECT * FROM fin_categories WHERE id = ?', [categoryId])[0];
            if (!cat || cat.archived || cat.is_group) return { ok: false, error: 'category' };
            if (cat.kind !== type) return { ok: false, error: 'category_kind' };
        }

        const comment = String((payload && payload.comment) || '').slice(0, 500);
        const id = finUid('tx');

        db.run(`
            INSERT INTO fin_transactions
            (id, date, type, amount_minor, currency, base_amount_minor, account_id, to_account_id, category_id, comment)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [id, date, type, amount, currency, baseAmount, accountId, toAccountId, categoryId, comment || null]);

        persist();
        return { ok: true, id };
    });

    ipcMain.handle('finance-update-transaction', async (event, payload) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;

        const id = String((payload && payload.id) || '');
        const old = allRows('SELECT * FROM fin_transactions WHERE id = ?', [id])[0];
        if (!old) return { ok: false, error: 'tx' };

        const type = payload.type != null ? String(payload.type) : old.type;
        if (!['income', 'expense', 'transfer'].includes(type)) return { ok: false, error: 'type' };

        const amount = payload.amount_minor != null ? Number(payload.amount_minor) : old.amount_minor;
        if (!Number.isSafeInteger(amount) || amount <= 0) return { ok: false, error: 'amount' };

        const date = payload.date != null && /^\d{4}-\d{2}-\d{2}$/.test(String(payload.date)) ? String(payload.date) : old.date;
        const accountId = payload.account_id != null ? String(payload.account_id) : old.account_id;
        const acc = allRows('SELECT * FROM fin_accounts WHERE id = ?', [accountId])[0];
        if (!acc || acc.archived) return { ok: false, error: 'account' };

        const settings = finGetSettings();
        const map = finCurrencyMap();
        const currency = acc.currency;
        if (currency !== settings.base_currency && (!map[currency] || map[currency].rate_to_base == null || map[currency].rate_to_base <= 0)) {
            return { ok: false, error: 'rate' };
        }

        const baseAmount = finConvertToBase(amount, currency, map, settings.base_currency);
        if (baseAmount == null) return { ok: false, error: 'rate' };

        let toAccountId = null;
        if (type === 'transfer') {
            toAccountId = payload.to_account_id != null ? String(payload.to_account_id) : old.to_account_id;
            const to = allRows('SELECT * FROM fin_accounts WHERE id = ?', [toAccountId])[0];
            if (!to || to.archived || to.id === acc.id || to.currency !== currency) return { ok: false, error: 'to_account' };
        }

        let categoryId = null;
        if (type !== 'transfer') {
            categoryId = payload.category_id != null ? String(payload.category_id) : old.category_id;
            const cat = allRows('SELECT * FROM fin_categories WHERE id = ?', [categoryId])[0];
            if (!cat || cat.archived || cat.is_group) return { ok: false, error: 'category' };
            if (cat.kind !== type) return { ok: false, error: 'category_kind' };
        }

        const comment = payload.comment !== undefined ? String(payload.comment || '').slice(0, 500) : (old.comment || '');

        db.run(`
            UPDATE fin_transactions
            SET date = ?, type = ?, amount_minor = ?, currency = ?, base_amount_minor = ?,
                account_id = ?, to_account_id = ?, category_id = ?, comment = ?,
                updated_at = datetime('now','localtime')
            WHERE id = ?
        `, [date, type, amount, currency, baseAmount, accountId, toAccountId, categoryId, comment || null, id]);

        persist();
        return { ok: true };
    });

    ipcMain.handle('finance-delete-transaction', async (event, id) => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;

        const txId = String(id || '');
        db.run('DELETE FROM fin_transactions WHERE id = ?', [txId]);
        persist();
        return { ok: true };
    });

    ipcMain.handle('finance-demo-fill', async () => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;
        finEnsureSeed();

        const settings = finGetSettings();
        const map = finCurrencyMap();
        const base = settings.base_currency;

        let accounts = allRows('SELECT * FROM fin_accounts WHERE archived = 0 AND currency = ?', [base]);

        if (!accounts.length) {
            const dormant = allRows('SELECT * FROM fin_accounts WHERE currency = ?', [base])[0];
            if (dormant) {
                db.run(`UPDATE fin_accounts SET archived = 0, updated_at = datetime('now','localtime') WHERE id = ?`, [dormant.id]);
            } else {
                const maxSort = allRows('SELECT COALESCE(MAX(sort_order),0) AS m FROM fin_accounts')[0].m || 0;
                db.run(`
                    INSERT OR IGNORE INTO fin_accounts
                    (id, name, type, currency, starting_balance_minor, icon, color, archived, sort_order)
                    VALUES ('acc_demo_base', 'Демо счёт (базовая валюта)', 'cash', ?, 0, '💵', NULL, 0, ?)
                `, [base, maxSort + 1]);
                db.run(`UPDATE fin_accounts SET archived = 0 WHERE id = 'acc_demo_base'`);
            }
            accounts = allRows('SELECT * FROM fin_accounts WHERE archived = 0 AND currency = ?', [base]);
        }

        if (!accounts.length) return { ok: false, error: 'no_base_account' };

        const incomeCats = allRows(`SELECT id FROM fin_categories WHERE kind = 'income' AND is_group = 0 AND archived = 0`);
        const expenseCats = allRows(`SELECT id FROM fin_categories WHERE kind = 'expense' AND is_group = 0 AND archived = 0`);
        if (!incomeCats.length || !expenseCats.length) return { ok: false, error: 'categories' };

        const pick = arr => arr[Math.floor(Math.random() * arr.length)];
        const insertSql = `
INSERT INTO fin_transactions
(id, date, type, amount_minor, currency, base_amount_minor, account_id, category_id, comment)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

try {
db.transaction(() => {
const stmt = db.prepare(insertSql);

try {
for (let i = 0; i < 160; i++) {
const d = new Date();
d.setDate(d.getDate() - Math.floor(Math.random() * 90));
const date = finToDateISO(d);
const isIncome = Math.random() < 0.32;
const type = isIncome ? 'income' : 'expense';
const cat = pick(isIncome ? incomeCats : expenseCats);
const acc = pick(accounts);
const amount = isIncome
? Math.floor(Math.random() * 12000000) + 3000000
: Math.floor(Math.random() * 1200000) + 5000;
const baseAmount = finConvertToBase(amount, acc.currency, map, base);
if (baseAmount == null) continue;

stmt.run([
finUid('tx'),
date,
type,
amount,
acc.currency,
baseAmount,
acc.id,
cat.id,
isIncome ? 'Демо доход' : 'Демо трата'
]);
}
} finally {
stmt.free();
}
});

persist();
return { ok: true };
} catch (err) {
console.error('[Finance Demo Fill Error]', err);
return { ok: false, error: 'demo_fill' };
}
});

    ipcMain.handle('finance-demo-clear', async () => {
        if (!db) return { ok: false, error: 'no_db' };
        await dbReady;
        // MONOLITH 2.0 FIX: удаляем ТОЛЬКО демо-транзакции (маркер в комментарии).
        // Раньше очищались все 5 таблиц целиком — реальные данные уничтожались.
        db.run("DELETE FROM fin_transactions WHERE comment IN ('Демо доход','Демо трата')");
        persist();
        return { ok: true };
    });

    // --- DATA ---
    ipcMain.handle('get-notes', async () => {
        if (!db) return { categories: [], notes: [] };
        await dbReady;
        const categories = allRows('SELECT * FROM categories').map(r => ({ id: r.id, name: r.name, icon: r.icon, parentId: r.parent_id || null, isSystem: r.is_system === 1, color: r.color || undefined }));
        const notes = allRows('SELECT * FROM notes').map(r => ({
            id: r.id, title: r.title, content: r.content, categoryId: r.category_id || null, icon: r.icon, color: r.color,
            pinned: r.pinned === 1, updatedAt: r.updated_at || '', desc: r.note_desc || '',
            cover: r.cover || null, coverX: r.cover_x ?? 50, coverY: r.cover_y ?? 50,
            deleted: r.deleted === 1, trashFrom: r.trash_from || null
        }));
        return { categories, notes };
    });
    ipcMain.handle('save-notes', async (event, payload) => {
if (!db) return { success: false };
await dbReady;

// === ЗАЩИТА ОТ ПУСТОЙ ПЕРЕЗАПИСИ ===
// Если renderer пришлёт пустой payload поверх непустой БД — это почти всегда
// баг, а не намеренное удаление всех заметок. Отказываем и логируем.
// Чтобы действительно очистить всё, renderer должен явно передать force: true.
{
    const catsIn = Array.isArray(payload && payload.categories) ? payload.categories : [];
    const notesIn = Array.isArray(payload && payload.notes) ? payload.notes : [];
    const force = payload && payload.force === true;

    if (!force && catsIn.length === 0 && notesIn.length === 0) {
        const existingNotes = allRows('SELECT COUNT(*) AS c FROM notes')[0].c || 0;
        const existingCats = allRows('SELECT COUNT(*) AS c FROM categories')[0].c || 0;
        if (existingNotes > 0 || existingCats > 0) {
            logCrash(new Error(`save-notes refused: empty payload over existing notes=${existingNotes} cats=${existingCats}`));
            return { success: false, error: 'refused_empty_overwrite', existing: { notes: existingNotes, cats: existingCats } };
        }
    }
}

try {
db.transaction(() => {
db.run('DELETE FROM categories');
db.run('DELETE FROM notes');

const insCat = db.prepare('INSERT INTO categories (id,name,icon,parent_id,is_system,color) VALUES (?,?,?,?,?,?)');
try {
(payload.categories || []).forEach(c => insCat.run([
String(c.id),
c.name,
c.icon || '📁',
c.parentId ? String(c.parentId) : null,
c.isSystem ? 1 : 0,
c.color || null
]));
} finally {
insCat.free();
}

const insNote = db.prepare(`INSERT INTO notes (id,title,content,category_id,icon,color,pinned,cover,cover_x,cover_y,deleted,trash_from,note_desc,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now','localtime'))`);
try {
(payload.notes || []).forEach(n => insNote.run([
String(n.id),
n.title || 'Без названия',
n.content || '',
n.categoryId ? String(n.categoryId) : null,
n.icon || '📄',
n.color || '#3498db',
n.pinned ? 1 : 0,
n.cover || null,
n.coverX ?? 50,
n.coverY ?? 50,
n.deleted ? 1 : 0,
n.trashFrom ? String(n.trashFrom) : null,
n.desc || null
]));
} finally {
insNote.free();
}
});

persist();
return { success: true };
} catch (err) {
console.error('[Save Notes Error]', err);
throw err;
}
    // === CRUD: ЗАМЕТКИ ===
    // Точечные операции вместо полной перезаписи. После миграции renderer на эти
    // каналы старые save-notes / save-tasks можно удалить.
    ipcMain.handle('note-upsert', async (event, n) => {
        if (!db || !n) return { ok: false, error: 'no_db' };
        await dbReady;
        try {
            const id = String(n.id || '');
            if (!id) return { ok: false, error: 'id' };

            db.run(`
                INSERT INTO notes
                    (id,title,content,category_id,icon,color,pinned,cover,cover_x,cover_y,deleted,trash_from,note_desc,updated_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now','localtime'))
                ON CONFLICT(id) DO UPDATE SET
                    title       = excluded.title,
                    content     = excluded.content,
                    category_id = excluded.category_id,
                    icon        = excluded.icon,
                    color       = excluded.color,
                    pinned      = excluded.pinned,
                    cover       = excluded.cover,
                    cover_x     = excluded.cover_x,
                    cover_y     = excluded.cover_y,
                    deleted     = excluded.deleted,
                    trash_from  = excluded.trash_from,
                    note_desc   = excluded.note_desc,
                    updated_at  = datetime('now','localtime')
            `, [
                id,
                n.title || 'Без названия',
                n.content || '',
                n.categoryId ? String(n.categoryId) : null,
                n.icon || '📄',
                n.color || '#3498db',
                n.pinned ? 1 : 0,
                n.cover || null,
                n.coverX ?? 50,
                n.coverY ?? 50,
                n.deleted ? 1 : 0,
                n.trashFrom ? String(n.trashFrom) : null,
                n.desc || null
            ]);
            persist();
            return { ok: true };
        } catch (err) {
            logCrash(err);
            return { ok: false, error: 'db' };
        }
    });

    ipcMain.handle('note-delete', async (event, id) => {
        if (!db) return { ok: false };
        await dbReady;
        try {
            const noteId = String(id || '');
            if (!noteId) return { ok: false, error: 'id' };
            db.run('DELETE FROM notes WHERE id = ?', [noteId]);
            persist();
            return { ok: true };
        } catch (err) {
            logCrash(err);
            return { ok: false, error: 'db' };
        }
    });

    // Bulk-upsert: для начальной синхронизации или массовых операций.
    // Всё в одной транзакции, чтобы не получить половинчатое состояние.
    ipcMain.handle('notes-bulk-upsert', async (event, list) => {
        if (!db || !Array.isArray(list)) return { ok: false, error: 'no_db' };
        await dbReady;
        try {
            const stmt = db.prepare(`
                INSERT INTO notes
                    (id,title,content,category_id,icon,color,pinned,cover,cover_x,cover_y,deleted,trash_from,note_desc,updated_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now','localtime'))
                ON CONFLICT(id) DO UPDATE SET
                    title       = excluded.title,
                    content     = excluded.content,
                    category_id = excluded.category_id,
                    icon        = excluded.icon,
                    color       = excluded.color,
                    pinned      = excluded.pinned,
                    cover       = excluded.cover,
                    cover_x     = excluded.cover_x,
                    cover_y     = excluded.cover_y,
                    deleted     = excluded.deleted,
                    trash_from  = excluded.trash_from,
                    note_desc   = excluded.note_desc,
                    updated_at  = datetime('now','localtime')
            `);
            try {
                db.transaction(() => {
                    list.forEach(n => {
                        if (!n || !n.id) return;
                        stmt.run([
                            String(n.id),
                            n.title || 'Без названия',
                            n.content || '',
                            n.categoryId ? String(n.categoryId) : null,
                            n.icon || '📄',
                            n.color || '#3498db',
                            n.pinned ? 1 : 0,
                            n.cover || null,
                            n.coverX ?? 50,
                            n.coverY ?? 50,
                            n.deleted ? 1 : 0,
                            n.trashFrom ? String(n.trashFrom) : null,
                            n.desc || null
                        ]);
                    });
                });
            } finally {
                stmt.free();
            }
            persist();
            return { ok: true, count: list.length };
        } catch (err) {
            logCrash(err);
            return { ok: false, error: 'db' };
        }
    });

    // === CRUD: ПАПКИ ===
    ipcMain.handle('category-upsert', async (event, c) => {
        if (!db || !c) return { ok: false, error: 'no_db' };
        await dbReady;
        try {
            const id = String(c.id || '');
            if (!id) return { ok: false, error: 'id' };

            db.run(`
                INSERT INTO categories (id,name,icon,parent_id,is_system,color)
                VALUES (?,?,?,?,?,?)
                ON CONFLICT(id) DO UPDATE SET
                    name      = excluded.name,
                    icon      = excluded.icon,
                    parent_id = excluded.parent_id,
                    is_system = excluded.is_system,
                    color     = excluded.color
            `, [
                id,
                c.name || 'Папка',
                c.icon || '📁',
                c.parentId ? String(c.parentId) : null,
                c.isSystem ? 1 : 0,
                c.color || null
            ]);
            persist();
            return { ok: true };
        } catch (err) {
            logCrash(err);
            return { ok: false, error: 'db' };
        }
    });

    ipcMain.handle('category-delete', async (event, payload) => {
        if (!db) return { ok: false };
        await dbReady;
        try {
            // payload: либо строка id, либо { id, mode: 'reparent'|'cascade' }
            const p = typeof payload === 'string' ? { id: payload } : (payload || {});
            const catId = String(p.id || '');
            if (!catId) return { ok: false, error: 'id' };
            const mode = p.mode === 'cascade' ? 'cascade' : 'reparent';

            if (mode === 'cascade') {
                // Удаляем подкатегории и их заметки рекурсивно
                const ids = [catId];
                let guard = 0;
                while (guard++ < 20) {
                    const placeholders = ids.map(() => '?').join(',');
                    const kids = allRows(`SELECT id FROM categories WHERE parent_id IN (${placeholders})`, ids);
                    if (!kids.length) break;
                    for (const k of kids) ids.push(String(k.id));
                }
                const ph = ids.map(() => '?').join(',');
                db.transaction(() => {
                    db.run(`DELETE FROM notes WHERE category_id IN (${ph})`, ids);
                    db.run(`DELETE FROM categories WHERE id IN (${ph})`, ids);
                });
            } else {
                // reparent: дети переходят в корень, заметки тоже
                db.transaction(() => {
                    db.run('UPDATE categories SET parent_id = NULL WHERE parent_id = ?', [catId]);
                    db.run('UPDATE notes SET category_id = NULL WHERE category_id = ?', [catId]);
                    db.run('DELETE FROM categories WHERE id = ?', [catId]);
                });
            }

            persist();
            return { ok: true, mode };
        } catch (err) {
            logCrash(err);
            return { ok: false, error: 'db' };
        }
    });

    // === CRUD: ЗАДАЧИ ===
    ipcMain.handle('task-upsert', async (event, t) => {
        if (!db || !t) return { ok: false, error: 'no_db' };
        await dbReady;
        try {
            const id = String(t.id || '');
            if (!id) return { ok: false, error: 'id' };

            db.run(`
                INSERT INTO tasks (id,title,date,"start","end","desc",color,remind,done)
                VALUES (?,?,?,?,?,?,?,?,?)
                ON CONFLICT(id) DO UPDATE SET
                    title  = excluded.title,
                    date   = excluded.date,
                    "start" = excluded."start",
                    "end"   = excluded."end",
                    "desc"  = excluded."desc",
                    color  = excluded.color,
                    remind = excluded.remind,
                    done   = excluded.done
            `, [
                id,
                t.title || 'Задача',
                t.date || dateStr(new Date()),
                t.start || '00:00',
                t.end || null,
                t.desc || null,
                t.color || '#e74c3c',
                t.remind || 0,
                t.done ? 1 : 0
            ]);
            persist();
            return { ok: true };
        } catch (err) {
            logCrash(err);
            return { ok: false, error: 'db' };
        }
    });

    ipcMain.handle('task-delete', async (event, id) => {
        if (!db) return { ok: false };
        await dbReady;
        try {
            const taskId = String(id || '');
            if (!taskId) return { ok: false, error: 'id' };
            db.run('DELETE FROM tasks WHERE id = ?', [taskId]);
            persist();
            return { ok: true };
        } catch (err) {
            logCrash(err);
            return { ok: false, error: 'db' };
        }
    });

    ipcMain.handle('tasks-bulk-upsert', async (event, list) => {
        if (!db || !Array.isArray(list)) return { ok: false, error: 'no_db' };
        await dbReady;
        try {
            const stmt = db.prepare(`
                INSERT INTO tasks (id,title,date,"start","end","desc",color,remind,done)
                VALUES (?,?,?,?,?,?,?,?,?)
                ON CONFLICT(id) DO UPDATE SET
                    title  = excluded.title,
                    date   = excluded.date,
                    "start" = excluded."start",
                    "end"   = excluded."end",
                    "desc"  = excluded."desc",
                    color  = excluded.color,
                    remind = excluded.remind,
                    done   = excluded.done
            `);
            try {
                db.transaction(() => {
                    list.forEach(t => {
                        if (!t || !t.id) return;
                        stmt.run([
                            String(t.id),
                            t.title || 'Задача',
                            t.date || dateStr(new Date()),
                            t.start || '00:00',
                            t.end || null,
                            t.desc || null,
                            t.color || '#e74c3c',
                            t.remind || 0,
                            t.done ? 1 : 0
                        ]);
                    });
                });
            } finally {
                stmt.free();
            }
            persist();
            return { ok: true, count: list.length };
        } catch (err) {
            logCrash(err);
            return { ok: false, error: 'db' };
        }
    });
});
    ipcMain.handle('get-tasks', async () => {
        if (!db) return [];
        await dbReady;
        return allRows('SELECT * FROM tasks').map(r => ({ id: r.id, title: r.title, date: r.date, start: r.start, end: r.end || '', desc: r.desc || '', color: r.color, remind: r.remind || 0, done: r.done === 1 }));
    });
    ipcMain.handle('save-tasks', async (event, payload) => {
if (!db) return { success: false };
await dbReady;

// === ЗАЩИТА ОТ ПУСТОЙ ПЕРЕЗАПИСИ ===
{
    const tasksIn = Array.isArray(payload) ? payload : [];
    const force = payload && payload.force === true;

    if (!force && tasksIn.length === 0) {
        const existing = allRows('SELECT COUNT(*) AS c FROM tasks')[0].c || 0;
        if (existing > 0) {
            logCrash(new Error(`save-tasks refused: empty payload over existing tasks=${existing}`));
            return { success: false, error: 'refused_empty_overwrite', existing: { tasks: existing } };
        }
    }
}

try {
db.transaction(() => {
db.run('DELETE FROM tasks');

const ins = db.prepare('INSERT INTO tasks (id,title,date,"start","end","desc",color,remind,done) VALUES (?,?,?,?,?,?,?,?,?)');
try {
tasksIn.forEach(t => ins.run([
String(t.id),
t.title,
t.date,
t.start,
t.end || null,
t.desc || null,
t.color || '#e74c3c',
t.remind || 0,
t.done ? 1 : 0
]));
} finally {
ins.free();
}
});

persist();
return { success: true };
} catch (err) {
console.error('[Save Tasks Error]', err);
throw err;
}
});
    ipcMain.handle('upload-image', async () => {
        const store = getAttachmentStore();
        if (!store) return null;
        const result = await dialog.showOpenDialog(mainWindow, { properties: ['openFile'], filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'gif', 'webp'] }] });
        if (result.canceled || result.filePaths.length === 0) return null;
        try {
            return store.importFile(result.filePaths[0]).url;
        } catch (err) {
            return reportAttachmentError(err);
        }
    });
    ipcMain.handle('process-dropped-file', async (event, filePath) => {
        const store = getAttachmentStore();
        if (!store) return null;
        try {
            return store.importFile(filePath).url;
        } catch (err) {
            return reportAttachmentError(err);
        }
    });
    ipcMain.handle('save-image-buffer', async (event, payload) => {
        try {
            const store = getAttachmentStore();
            if (!store || !payload || !payload.buffer) return null;

            // Проверка размера ДО создания Buffer, чтобы избежать аллокации
            // огромного буфера (DoS-защита). ArrayBuffer.byteLength и
            // TypedArray.length работают одинаково для обоих типов.
            const rawSize = payload.buffer.byteLength != null
                ? payload.buffer.byteLength
                : (payload.buffer.length || 0);
            if (rawSize > MAX_IMAGE_BYTES) {
                const err = new AttachmentError(
                    'too_large',
                    `Файл больше допустимого размера ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)} МБ`
                );
                logCrash(new Error(`save-image-buffer: rejected before alloc, size=${rawSize}`));
                return reportAttachmentError(err);
            }

            const buf = Buffer.from(payload.buffer);
            if (buf.byteLength > MAX_IMAGE_BYTES) {
                const err = new AttachmentError(
                    'too_large',
                    `Файл больше допустимого размера ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)} МБ`
                );
                logCrash(new Error(`save-image-buffer: too large ${buf.byteLength}`));
                return reportAttachmentError(err);
            }

            const ext = ['.jpg', '.jpeg', '.png', '.gif', '.webp'].includes(payload.ext) ? payload.ext : '.png';
            return store.importBuffer(buf, { originalName: `screenshot${ext}` }).url;
        } catch (err) { return reportAttachmentError(err); }
    });
    ipcMain.handle('open-external', async (event, url) => {
  const { shell } = require('electron');
  const s = String(url || '');

  if (!/^https?:\/\//i.test(s)) return { ok: false, reason: 'protocol' };
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, reason: 'no_window' };

  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    buttons: ['Отменить', 'Открыть в браузере'],
    defaultId: 0,
    cancelId: 0,
    title: 'Ссылка ведёт в сеть',
    message: 'Monolith изолирован от сети. Эта ссылка откроется во внешнем браузере вашего устройства.',
    detail: `${s}
Дальнейшие действия выполняет уже внешний браузер — они вне контроля приложения и на вашем решении.`
  });

  if (response !== 1) return { ok: false, reason: 'canceled' };

  try {
    await shell.openExternal(s);
    return { ok: true };
  } catch (e) {
    logCrash(e);
    return { ok: false, reason: 'shell' };
  }
});
        // === БАГ-РЕПОРТЫ ===
    ipcMain.handle('get-reports-path', async () => REPORTS_DIR);
        ipcMain.handle('attach-file', async () => {
        const store = getAttachmentStore();
        if (!store) return null; // Защита: вызов до логина
        const result = await dialog.showOpenDialog(mainWindow, { properties: ['openFile'] });
        if (result.canceled || result.filePaths.length === 0) return null;
        const p = result.filePaths[0];
        try {
            const attachment = store.importFile(p, { allowNonImage: true });
            return { name: attachment.originalName || path.basename(p), url: attachment.url };
        } catch (err) { return reportAttachmentError(err); }
    });

        ipcMain.handle('clean-reports', async (event, days) => {
        try {
            const d = parseInt(days, 10) || 0;
            if (d <= 0 || !fs.existsSync(REPORTS_DIR)) return { ok: true, removed: 0 };
            const now = Date.now();
            let removed = 0;
            fs.readdirSync(REPORTS_DIR).forEach(f => {
                const m = f.match(/^report_(\d{4}-\d{2}-\d{2})/);
                if (!m) return;
                const t = new Date(m[1] + 'T00:00:00').getTime();
                if (now - t > d * 86400000) {
                    try { fs.rmSync(path.join(REPORTS_DIR, f), { recursive: true, force: true }); removed++; } catch (e2) {}
                }
            });
            return { ok: true, removed };
        } catch (err) { return { ok: false, removed: 0 }; }
    });

    ipcMain.handle('capture-window', async () => {
        try {
            if (!mainWindow || mainWindow.isDestroyed()) return null;
            const image = await mainWindow.capturePage();
            return image.toDataURL();
        } catch (e) { return null; }
    });

ipcMain.handle('read-image-base64', async (event, urlOrPath) => {
  try {
    let p = String(urlOrPath || '');

    if (/^(monolith-asset:|att-[a-f0-9]{32}$)/i.test(p)) {
      const store = getAttachmentStore();
      const result = store && store.readAsDataUrl(p);
      return result && /^image\/(png|jpeg|gif|webp)$/.test(result.mime) ? result.dataUrl : null;
    }

    if (p.startsWith('file://')) {
      const { fileURLToPath } = require('url');
      p = fileURLToPath(p);
    }

    if (!p || !UPLOADS_DIR) return null;

    const abs = path.resolve(p);
    const base = path.resolve(UPLOADS_DIR);

    if (abs !== base && !abs.startsWith(base + path.sep)) return null;

    const ext = path.extname(abs).slice(1).toLowerCase();
    if (!['jpg', 'jpeg', 'png', 'gif', 'webp'].includes(ext)) return null;

    // Унифицируем: и .jpg, и .jpeg должны давать MIME-подтип 'jpeg'.
    // Это каноническое имя по RFC 2046 / IANA. Браузеры и canvas.toDataURL()
    // используют именно 'image/jpeg', поэтому 'image/jpg' — нестандартный вариант.
    const mime = ext === 'jpg' || ext === 'jpeg' ? 'jpeg' : ext;
    return `data:image/${mime};base64,${fs.readFileSync(abs).toString('base64')}`;
  } catch (err) {
    return null;
  }
});

    ipcMain.handle('submit-report', async (event, payload) => {
        try {
            const { type, text, images, logs } = payload || {};
            const kind = type === 'suggestion' ? 'suggestion' : 'bug';
            if (!fs.existsSync(REPORTS_DIR)) fs.mkdirSync(REPORTS_DIR, { recursive: true });
            const ts = new Date();
            const stamp = `${ts.getFullYear()}-${String(ts.getMonth() + 1).padStart(2, '0')}-${String(ts.getDate()).padStart(2, '0')}_${String(ts.getHours()).padStart(2, '0')}-${String(ts.getMinutes()).padStart(2, '0')}-${String(ts.getSeconds()).padStart(2, '0')}`;
            const dir = path.join(REPORTS_DIR, `report_${stamp}_${kind}`);
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({
                type: kind,
                date: ts.toISOString(),
                appVersion: app.getVersion(),
                text: String(text || ''),
                reportsLocation: REPORTS_DIR
            }, null, 2), 'utf8');
            if (kind === 'bug') {
                fs.writeFileSync(path.join(dir, 'logs.txt'), String(logs || 'Нет логов'), 'utf8');
                try {
                    const crashPath = path.join(DATA_DIR, 'crash.log');
                    if (fs.existsSync(crashPath)) {
                        const crash = fs.readFileSync(crashPath, 'utf8');
                        fs.writeFileSync(path.join(dir, 'crash.log'), crash.slice(-100000), 'utf8');
                    }
                } catch (e) {}
            }
            (images || []).forEach((img, i) => {
                try {
                    const m = String(img.dataUrl || '').match(/^data:image\/(\w+);base64,(.+)$/);
                    if (!m) return;
                    // Лимит: не более 5 МБ на изображение
                    if (m[2].length > 7 * 1024 * 1024) return;
                    const ext = ['jpg', 'jpeg', 'png', 'gif', 'webp'].includes(m[1]) ? m[1] : 'png';
                    fs.writeFileSync(path.join(dir, `image_${i + 1}.${ext}`), Buffer.from(m[2], 'base64'));
                } catch (e) {}
            });
            fs.writeFileSync(path.join(dir, 'README.txt'),
                `Отчёт: ${kind === 'bug' ? 'БАГ' : 'ПРЕДЛОЖЕНИЕ'}\nДата: ${ts.toLocaleString('ru-RU')}\nВсе отчёты хранятся здесь: ${REPORTS_DIR}\nЧтобы отправить разработчику — запакуйте эту папку в архив.`, 'utf8');
            return { ok: true, path: dir };
        } catch (err) {
            console.error('[Report Error]', err);
            return { ok: false };
        }
    });
    ipcMain.handle('export-data', async () => {
  if (!db) return { ok: false };
  await dbReady;

  const result = await dialog.showSaveDialog(mainWindow, {
    defaultPath: path.join(
      app.getPath('documents'),
      `monolith-backup-${new Date().toISOString().slice(0, 10)}.json`
    ),
    filters: [{ name: 'Monolith Backup', extensions: ['json'] }]
  });

  if (result.canceled || !result.filePath) return { ok: false };

  const images = {};

  if (UPLOADS_DIR && fs.existsSync(UPLOADS_DIR)) {
    // Защита от OOM: пропускаем файлы больше 10 МБ
    const MAX_EXPORT_IMAGE = 10 * 1024 * 1024;
    fs.readdirSync(UPLOADS_DIR).forEach(f => {
      try {
        const filePath = path.join(UPLOADS_DIR, f);
        const st = fs.statSync(filePath);
        if (st.size > MAX_EXPORT_IMAGE) {
          console.warn(`[Export] Skipping large image: ${f} (${st.size} bytes)`);
          return;
        }
        images[f] = fs.readFileSync(filePath).toString('base64');
      } catch (e) {}
    });
  }


  const payload = {
    app: 'Monolith',
    version: 3,
    exportedAt: new Date().toISOString(),
    weather: (() => { try { return JSON.parse(fs.readFileSync(WEATHER_FILE, 'utf8')); } catch (e) { return null; } })(),
    categories: allRows('SELECT * FROM categories'),
    notes: allRows('SELECT * FROM notes'),
    tasks: allRows('SELECT * FROM tasks'),
    boards: allRows('SELECT * FROM boards'),
    board_items: allRows('SELECT * FROM board_items'),
    finance: finExportFinance(),
    images
  };

  fs.writeFileSync(result.filePath, JSON.stringify(payload, null, 2), 'utf8');

  return { ok: true };
});
    ipcMain.handle('import-data', async () => {
    if (!db) return { ok: false };
    await dbReady;

    const result = await dialog.showOpenDialog(mainWindow, {
        properties: ['openFile'],
        filters: [{ name: 'Monolith Backup', extensions: ['json'] }]
    });

    if (result.canceled || result.filePaths.length === 0) return { ok: false };

    let raw;
    try {
        raw = JSON.parse(fs.readFileSync(result.filePaths[0], 'utf-8'));
    } catch (e) {
        return { ok: false, error: 'not-monolith' };
    }

    if (!raw || raw.app !== 'Monolith') {
        return { ok: false, error: 'not-monolith' };
    }

    if (!UPLOADS_DIR) {
        return { ok: false, error: 'no_user' };
    }

    Object.entries(raw.images || {}).forEach(([f, b64]) => {
  try {
    const name = path.basename(String(f || ''));
    if (!name) return;

    const dest = path.resolve(UPLOADS_DIR, name);
    const base = path.resolve(UPLOADS_DIR);

    if (dest !== base && !dest.startsWith(base + path.sep)) return;

    fs.writeFileSync(dest, Buffer.from(b64, 'base64'));
  } catch (e) {}
});

    try {
  db.transaction(() => {
    db.run('DELETE FROM categories');
    db.run('DELETE FROM notes');
    db.run('DELETE FROM tasks');

    FIN_DELETE_ORDER.forEach((t) => {
      db.run(`DELETE FROM ${t}`);
    });

    (raw.categories || []).forEach((r) => {
      db.run(
        'INSERT OR IGNORE INTO categories (id,name,icon,parent_id,is_system,color) VALUES (?,?,?,?,?,?)',
        [
          r.id,
          r.name,
          r.icon || '📁',
          r.parent_id || null,
          r.is_system ? 1 : 0,
          r.color || null
        ]
      );
    });

    (raw.notes || []).forEach((r) => {
      db.run(
        'INSERT OR IGNORE INTO notes (id,title,content,category_id,icon,color,pinned,cover,cover_x,cover_y,deleted,trash_from,note_desc) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [
          r.id,
          r.title,
          r.content || '',
          r.category_id || null,
          r.icon || '📄',
          r.color || '#3498db',
          r.pinned ? 1 : 0,
          r.cover || null,
          r.cover_x ?? 50,
          r.cover_y ?? 50,
          r.deleted ? 1 : 0,
          r.trash_from || null,
          r.note_desc || null
        ]
      );
    });

    (raw.tasks || []).forEach((r) => {
      db.run(
        'INSERT OR IGNORE INTO tasks (id,title,date,"start","end","desc",color,remind,done) VALUES (?,?,?,?,?,?,?,?,?)',
        [
          r.id,
          r.title,
          r.date,
          r.start,
          r.end || null,
          r.desc || null,
          r.color || '#e74c3c',
          r.remind ?? 10,
          r.done ? 1 : 0
        ]
      );
    });

    finImportFinance(raw.finance);
  });

  persist();
  return { ok: true };
} catch (e) {
  console.error('[Import Data Error]', e);
  throw e;
}
});
    ipcMain.handle('show-context-menu', async (event, args) => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        const { type, id, isSystem, isPinned } = args || {};
        if (!type) return;
        let template = [];
        if (type === 'note') {
            template = [
                { label: '📂 Открыть', click: () => mainWindow.webContents.send('context-menu-action', 'open-note', id) },
                { label: '✏️ Переименовать', click: () => mainWindow.webContents.send('context-menu-action', 'edit-note', id) },
                { label: isPinned ? '📌 Открепить' : '📌 Закрепить', click: () => mainWindow.webContents.send('context-menu-action', 'toggle-pin', id) },
                { label: '📄 Дублировать', click: () => mainWindow.webContents.send('context-menu-action', 'duplicate-note', id) },
                { label: '⬇ Экспорт в Markdown', click: () => mainWindow.webContents.send('context-menu-action', 'export-md', id) },
                { type: 'separator' },
                { label: '🗑️ В корзину', click: () => mainWindow.webContents.send('context-menu-action', 'delete-note', id) }
            ];
        } else if (type === 'task') {
            template = [
                { label: '👁 Открыть', click: () => mainWindow.webContents.send('context-menu-action', 'open-task', id) },
                { label: '📄 Копировать задачу', click: () => mainWindow.webContents.send('context-menu-action', 'copy-task', id) },
                { type: 'separator' },
                { label: '🗑 Удалить', click: () => mainWindow.webContents.send('context-menu-action', 'delete-task', id) }
            ];
        } else if (type === 'category') {
            template = [
                { label: '📂 Открыть', click: () => mainWindow.webContents.send('context-menu-action', 'navigate', id) },
                { label: '➕ Создать подпапку', click: () => mainWindow.webContents.send('context-menu-action', 'create-subfolder', id) },
                { label: '✏️ Переименовать', click: () => mainWindow.webContents.send('context-menu-action', 'edit-category', id) },
            ];
            if (!isSystem) { template.push({ type: 'separator' }); template.push({ label: '🗑️ Удалить', click: () => mainWindow.webContents.send('context-menu-action', 'delete-category', id) }); }
        }
        if (template.length > 0) Menu.buildFromTemplate(template).popup({ window: mainWindow });
    });
}

    function sendToWindow(channel, ...args) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, ...args);
  }
}

function registerShortcuts() {
    const map = [
        ['CommandOrControl+N', 'shortcut-new-note'],
        ['CommandOrControl+S', 'shortcut-save'],
        ['CommandOrControl+F', 'shortcut-search']
    ];
    map.forEach(([acc, ch]) => {
        try { globalShortcut.register(acc, () => sendToWindow(ch)); } catch (e) { logCrash(e); }
    });
    try {
        globalShortcut.register('CommandOrControl+Alt+N', () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.show();
                sendToWindow('shortcut-quick-note');
            }
        });
    } catch (e) { logCrash(e); }
}
ipcMain.on('register-shortcuts', () => {
    try { registerShortcuts(); } catch (e) { logCrash(e); }
});
// === НАПОМИНАНИЯ / REMINDERS ===
const notifiedTasks = new Set();
function startReminderSystem() {
  setInterval(() => {
    try {
      if (!db) return;

      const now = new Date();
      const todayStr = dateStr(now);
      const nowMinutes = now.getHours() * 60 + now.getMinutes();

      allRows('SELECT * FROM tasks WHERE date = ?', [todayStr]).forEach((t) => {
        const remind = t.remind || 0;

        if (!remind || t.done === 1 || !t.start) return;

        const parts = String(t.start || '0:0').split(':').map(Number);
        const taskMinutes = (parts[0] || 0) * 60 + (parts[1] || 0);
        const diff = taskMinutes - nowMinutes;

        if (diff >= 0 && diff <= remind && !notifiedTasks.has(t.id)) {
          notifiedTasks.add(t.id);

          console.log('[Reminder] fired:', t.title);

          if (Notification.isSupported()) {
            const n = new Notification({
              title: '⏰ Monolith: скоро задача',
              body: `${t.title} в ${t.start} (через ${diff} мин)`
            });

            n.on('click', () => {
              if (mainWindow) {
                mainWindow.show();
                mainWindow.focus();
              }
            });

            n.show();
          }
        }
      });
    } catch (e) {
      console.error('[Reminder Error]', e);
    }
  }, 15000);
}

// === MONOLITH 2.0: ПОГОДА (Open-Meteo, без ключей) ===
const WEATHER_FILE = path.join(DATA_DIR, 'weather.json');
const WEATHER_TTL = 30 * 60 * 1000;
let weatherCache = null; // { city, lat, lon, ts, data }

function weatherLoadCfg() {
    try { return JSON.parse(fs.readFileSync(WEATHER_FILE, 'utf-8')); } catch (e) {}
    return { city: 'Самара' };
}
function weatherSaveCfg(cfg) {
    try { fs.writeFileSync(WEATHER_FILE, JSON.stringify(cfg, null, 2), 'utf8'); } catch (e) { logCrash(e); }
}
function fetchJson(url) {
    const https = require('https');
    return new Promise((resolve, reject) => {
        const req = https.get(url, { headers: { 'User-Agent': 'Monolith/2.0' } }, res => {
            if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
            let buf = '';
            res.setEncoding('utf8');
            res.on('data', c => { buf += c; if (buf.length > 2000000) req.destroy(new Error('response too big')); });
            res.on('end', () => { try { resolve(JSON.parse(buf)); } catch (e) { reject(e); } });
        });
        req.on('error', reject);
        req.setTimeout(15000, () => req.destroy(new Error('timeout')));
    });
}
async function weatherGeocode(city) {
    const url = 'https://geocoding-api.open-meteo.com/v1/search?name=' + encodeURIComponent(city) + '&count=1&language=ru&format=json';
    const j = await fetchJson(url);
    const g = j && j.results && j.results[0];
    if (!g) throw new Error('city_not_found');
    return { name: g.name, lat: g.latitude, lon: g.longitude };
}
async function weatherFetch(city) {
    const g = await weatherGeocode(city);
    const url = 'https://api.open-meteo.com/v1/forecast?latitude=' + g.lat + '&longitude=' + g.lon
        + '&daily=weather_code,temperature_2m_max,temperature_2m_min&current=temperature_2m&timezone=auto&forecast_days=1';
    const j = await fetchJson(url);
    const d = j && j.daily;
    if (!d || !d.time || !d.time.length) throw new Error('bad_response');
    return {
        city: g.name,
        date: d.time[0],
        tmin: Math.round(d.temperature_2m_min[0]),
        tmax: Math.round(d.temperature_2m_max[0]),
        code: d.weather_code[0],
        now: j.current ? Math.round(j.current.temperature_2m) : null
    };
}
ipcMain.handle('weather-get', async (event, forceCity) => {
    const cfg = weatherLoadCfg();
    const city = String(forceCity || cfg.city || 'Самара').trim().slice(0, 60) || 'Самара';
    const fresh = weatherCache && weatherCache.city === city && (Date.now() - weatherCache.ts) < WEATHER_TTL;
    if (fresh) return { ok: true, data: weatherCache.data, cached: true };
    try {
        const data = await weatherFetch(city);
        weatherCache = { city, ts: Date.now(), data };
        return { ok: true, data };
    } catch (e) {
        logCrash(e);
        if (weatherCache && weatherCache.city === city) {
            return { ok: true, data: weatherCache.data, cached: true, stale: true };
        }
        return { ok: false, error: String(e.message || e) };
    }
});
ipcMain.handle('weather-set-city', async (event, city) => {
    const name = String(city || '').trim().slice(0, 60);
    if (!name) return { ok: false, error: 'empty' };
    try {
        const data = await weatherFetch(name); // проверяем, что город находится
        weatherSaveCfg({ city: name });
        weatherCache = { city: name, ts: Date.now(), data };
        return { ok: true, data };
    } catch (e) {
        return { ok: false, error: String(e.message || e) };
    }
});

// === MONOLITH 2.0: НОВОСТИ (RSS, без зависимостей) ===
const NEWS_TTL = 15 * 60 * 1000;
let newsCache = { ts: 0, items: [] };
const NEWS_FEEDS = [
    { url: 'https://rssexport.rbc.ru/rbcnews/news/30/full.rss', source: 'РБК', cat: 'business' },
    { url: 'https://habr.com/ru/rss/articles/?fl=ru', source: 'Habr', cat: 'it' },
    { url: 'https://habr.com/ru/rss/hubs/artificial_intelligence/articles/all/?fl=ru', source: 'Habr AI', cat: 'ai' },
    { url: 'https://dtf.ru/rss', source: 'DTF', cat: 'games' },
    { url: 'https://rss.stopgame.ru/rss_news.xml', source: 'StopGame', cat: 'games' }
];
function newsFetchText(url, redirectsLeft) {
    const https = require('https');
    if (redirectsLeft == null) redirectsLeft = 3;
    return new Promise((resolve, reject) => {
        const req = https.get(url, { headers: { 'User-Agent': 'Monolith/2.0' } }, res => {
            if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
                res.resume();
                const next = new URL(res.headers.location, url).toString();
                return resolve(newsFetchText(next, redirectsLeft - 1));
            }
            if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
            let buf = '';
            res.setEncoding('utf8');
            res.on('data', c => { buf += c; if (buf.length > 4000000) req.destroy(new Error('feed too big')); });
            res.on('end', () => resolve(buf));
        });
        req.on('error', reject);
        req.setTimeout(15000, () => req.destroy(new Error('timeout')));
    });
}
function newsDecode(s) {
    return String(s || '')
        .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
        .replace(/&#0?39;/g, "'").replace(/&apos;/g, "'")
        .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
        .trim();
}
function newsParse(xml, feed) {
    const out = [];
    const itemRe = /<item[\s>][\s\S]*?<\/item>/g;
    let m;
    while ((m = itemRe.exec(xml)) && out.length < 50) {
        const block = m[0];
        const pick = (name) => {
            const t = block.match(new RegExp('<' + name + '[^>]*>([\\s\\S]*?)</' + name + '>'));
            return t ? newsDecode(t[1]) : '';
        };
        const title = pick('title');
        const link = pick('link');
        if (!title || !/^https?:\/\//i.test(link)) continue;
        const pub = pick('pubDate');
        const ts = Date.parse(pub) || 0;
        out.push({ title: title.slice(0, 200), link, ts, source: feed.source, cat: feed.cat });
    }
    return out;
}
ipcMain.handle('news-get', async () => {
    if (newsCache.items.length && Date.now() - newsCache.ts < NEWS_TTL) {
        return { ok: true, items: newsCache.items, cached: true };
    }
    const results = await Promise.allSettled(NEWS_FEEDS.map(async f => newsParse(await newsFetchText(f.url), f)));
    let items = [];
    results.forEach(r => { if (r.status === 'fulfilled') items = items.concat(r.value); });
    const seen = new Set();
    items = items.filter(x => { const k = x.link.split('?')[0]; if (seen.has(k)) return false; seen.add(k); return true; });
    items.sort((a, b) => b.ts - a.ts);
    items = items.slice(0, 300);
    if (items.length) {
        newsCache = { ts: Date.now(), items };
        return { ok: true, items };
    }
    if (newsCache.items.length) return { ok: true, items: newsCache.items, cached: true, stale: true };
    return { ok: false, error: 'all_feeds_failed' };
});

// === ЗАПУСК / START ===
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }
app.on('second-instance', () => {
    if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.show(); mainWindow.focus(); }
});

app.whenReady().then(() => {
    app.setAppUserModelId('Monolith');
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    
    // Инициализируем пути и базу данных при запуске
    setAppPaths();
    try {
        initDatabase();
        console.log('✅ База данных успешно инициализирована при старте');
    } catch (e) {
        console.error('❌ Ошибка инициализации БД при старте:', e);
    }

    setupIPC();
    try {
        protocol.handle(ASSET_SCHEME, (request) => {
            return createAssetProtocolHandler(getAttachmentStore())(request);
        });
    } catch (e) {
        logCrash(e);
    }
    createWindow();
    if (process.argv.includes('--hidden')) mainWindow.hide();
    createTray();
    registerShortcuts();
    startBackupSystem();
    startReminderSystem();
    scheduleLearningMigrationOnStartup();
    
    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
        else mainWindow.show();
    });
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  clearInterval(backupTimer);
  try { if (db) persist(); } catch (e) {}
  try { if (db) db.close(); } catch (e) {}
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
