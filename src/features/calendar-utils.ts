// Pure helpers for the calendar week strip and hero card. No DOM access → easy to test.

export const WEEKDAYS_RU_FULL = [
    'Воскресенье', 'Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота',
] as const;

export const WEEKDAYS_RU_SHORT = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'] as const;

export const MONTHS_RU_GENITIVE = [
    'Января', 'Февраля', 'Марта', 'Апреля', 'Мая', 'Июня',
    'Июля', 'Августа', 'Сентября', 'Октября', 'Ноября', 'Декабря',
] as const;

export const MONTHS_RU_NOMINATIVE = [
    'Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь',
    'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь',
] as const;

/** Parse 'YYYY-MM-DD' as a local date (no TZ shift). */
export function parseLocalDate(dateStr: string): Date {
    const [y, m, d] = dateStr.split('-').map(Number);
    return new Date(y || 1970, (m || 1) - 1, d || 1);
}

/** Format a Date as 'YYYY-MM-DD' using local components. */
export function toLocalDateStr(d: Date): string {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

/** Return the Monday of the week containing `d`. */
export function mondayOfWeek(d: Date): Date {
    const dow = d.getDay(); // 0=Sun..6=Sat
    const offset = dow === 0 ? -6 : 1 - dow;
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset);
}

/** Percent of completed tasks for a given day; 0 when there are no tasks. */
export function completionPercent<T extends { date?: string; done?: boolean }>(
    tasks: T[],
    dateStr: string,
): number {
    const dayTasks = tasks.filter(t => t.date === dateStr);
    if (dayTasks.length === 0) return 0;
    const done = dayTasks.filter(t => t.done).length;
    return Math.round((done / dayTasks.length) * 100);
}

/** Labels for the hero card. */
export function heroLabels(dateStr: string): { weekday: string; dateText: string } {
    const d = parseLocalDate(dateStr);
    const weekday = WEEKDAYS_RU_FULL[d.getDay()];
    const isWeekend = d.getDay() === 0 || d.getDay() === 6;
    const dateText = `${d.getDate()} ${MONTHS_RU_GENITIVE[d.getMonth()]} · ${isWeekend ? 'Выходной' : 'Рабочий день'}`;
    return { weekday, dateText };
}