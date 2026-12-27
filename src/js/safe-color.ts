// Единая проверка цветов, попадающих в CSS/SVG/canvas из пользовательских данных.
// Разрешён только строгий hex-формат (#RGB, #RGBA, #RRGGBB, #RRGGBBAA) и ключевое слово transparent.
const SAFE_HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

export function safeColor(value: unknown, fallback: string = '#8e8e93'): string {
    if (typeof value !== 'string') return fallback;
    const v = value.trim();
    if (SAFE_HEX_RE.test(v)) return v;
    if (v === 'transparent') return v;
    return fallback;
}
