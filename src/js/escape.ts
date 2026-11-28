// Единый экранировщик для вставки пользовательских строк в innerHTML/атрибуты.
// Закрывает XSS-границы вне редактора (списки/сайдбар notes.ts), куда не достаёт sanitize.ts.
const HTML_ESC: Record<string, string> = {
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
};

export function escapeHtml(s: unknown): string {
    return String(s ?? '').replace(/[&<>"']/g, (m) => HTML_ESC[m]);
}

// Для значений внутри HTML-атрибутов в кавычках ("..." или '...'):
// кавычки и & кодируются, поэтому значение не может «сломать» атрибут.
export function escapeAttr(s: unknown): string {
    return escapeHtml(s);
}