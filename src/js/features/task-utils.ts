// Нормализация ID и валидация полей задач.
// ID задач в БД хранятся как TEXT, поэтому все сравнения идут через строку.
import type { Task } from '../types';

export const DEFAULT_TASK_COLOR = '#8e8e93';

// Палитра из формы задачи (src/index.html, input[name="taskColor"]).
export const TASK_COLOR_PALETTE: readonly string[] = [
    '#800000', '#e74c3c', '#e67e22', '#f1c40f', '#a3e635', '#2ecc71',
    '#15803d', '#1abc9c', '#38bdf8', '#2563eb', '#d946ef', '#9b59b6'
];

const SAFE_TASK_HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const TASK_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const TASK_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function normalizeTaskId(value: unknown): string {
    if (value === null || value === undefined) return '';
    return String(value);
}

export function sameTaskId(a: unknown, b: unknown): boolean {
    if (a === null || a === undefined || b === null || b === undefined) return false;
    return String(a) === String(b);
}

export function newTaskId(): string {
    const c = (globalThis as { crypto?: Crypto }).crypto;
    if (c && typeof c.randomUUID === 'function') return c.randomUUID();
    return `task_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function isSafeTaskColor(value: unknown): boolean {
    return typeof value === 'string' && SAFE_TASK_HEX_RE.test(value.trim());
}

export function safeTaskColor(value: unknown): string {
    if (typeof value !== 'string') return DEFAULT_TASK_COLOR;
    const v = value.trim();
    return SAFE_TASK_HEX_RE.test(v) ? v : DEFAULT_TASK_COLOR;
}

export function normalizeTaskColor(value: unknown): string {
    if (typeof value !== 'string') return DEFAULT_TASK_COLOR;
    const v = value.trim();
    if (TASK_COLOR_PALETTE.includes(v) || SAFE_TASK_HEX_RE.test(v)) return v;
    return DEFAULT_TASK_COLOR;
}

export function isValidTaskTime(value: unknown): value is string {
    return typeof value === 'string' && TASK_TIME_RE.test(value.trim());
}

// Валидное время в минутах от полуночи; null для пустого или некорректного значения.
export function parseTaskTime(value: unknown): number | null {
    if (!isValidTaskTime(value)) return null;
    const [h, m] = value.trim().split(':').map(Number);
    return h * 60 + m;
}

export function isRealTaskDate(value: unknown): value is string {
    if (typeof value !== 'string') return false;
    const m = TASK_DATE_RE.exec(value.trim());
    if (!m) return false;
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return false;
    const d = new Date(year, month - 1, day);
    return d.getFullYear() === year && d.getMonth() === month - 1 && d.getDate() === day;
}

export function normalizeTaskRemind(value: unknown): number {
    const n = typeof value === 'number' ? value : parseInt(String(value ?? ''), 10);
    if (!Number.isFinite(n)) return 0;
    return Math.min(720, Math.max(0, Math.trunc(n)));
}

export interface ValidatedTaskFields {
    title: string;
    date: string;
    start: string;
    end: string;
    desc: string;
    color: string;
    remind: number;
}

export function validateTaskInput(input: {
    title: unknown;
    date: unknown;
    start: unknown;
    end: unknown;
    desc: unknown;
    color: unknown;
    remind: unknown;
    hasTime: boolean;
}): { ok: true; value: ValidatedTaskFields } | { ok: false; error: string } {
    const title = String(input.title ?? '').trim();
    if (!title) return { ok: false, error: 'title_required' };
    const date = String(input.date ?? '').trim();
    if (!isRealTaskDate(date)) return { ok: false, error: 'invalid_date' };
    const start = input.hasTime ? String(input.start ?? '').trim() : '';
    const end = input.hasTime ? String(input.end ?? '').trim() : '';
    if (input.hasTime && !isValidTaskTime(start)) return { ok: false, error: 'invalid_start_time' };
    if (end && !isValidTaskTime(end)) return { ok: false, error: 'invalid_end_time' };
    if (end && input.hasTime) {
        const startMin = parseTaskTime(start);
        const endMin = parseTaskTime(end);
        if (startMin !== null && endMin !== null && endMin < startMin) {
            return { ok: false, error: 'end_before_start' };
        }
    }
    const color = isSafeTaskColor(input.color) ? String(input.color).trim() : DEFAULT_TASK_COLOR;
    return {
        ok: true,
        value: {
            title,
            date,
            start,
            end,
            desc: String(input.desc ?? ''),
            color,
            remind: normalizeTaskRemind(input.remind)
        }
    };
}

export function isTaskOverdue(task: Pick<Task, 'start' | 'done' | 'date'>, now: Date): boolean {
    if (!task.start || task.done) return false;
    const taskMinutes = parseTaskTime(task.start);
    if (taskMinutes === null) return false;
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    if (task.date !== today) return false;
    return taskMinutes < now.getHours() * 60 + now.getMinutes();
}
