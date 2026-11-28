export function escapeHtml(s: any): string {
    return String(s ?? '').replace(/[&<>"']/g, (m) => {
        const map: Record<string, string> = {
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#39;'
        };
        return map[m] || m;
    });
}

export function pad2(n: number): string {
    return String(n).padStart(2, '0');
}

export function todayISO(d: Date = new Date()): string {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function formatDateRu(iso?: string | null): string {
    if (!iso) return '';
    const parts = String(iso).slice(0, 10).split('-');
    if (parts.length !== 3) return String(iso);
    return `${parts[2]}.${parts[1]}.${parts[0]}`;
}

export function parseAmountToMinor(input: string, decimals = 2): number | null {
    const raw = String(input || '').trim().replace(/\s|\u00A0/g, '');
    if (!raw) return null;

    const m = raw.match(/^(-?)(\d{1,12})(?:[.,](\d{1,10}))?$/);
    if (!m) return null;

    const sign = m[1] === '-' ? -1 : 1;
    const intPart = Number(m[2]);
    const fracRaw = (m[3] || '').slice(0, decimals).padEnd(decimals, '0');
    const factor = Math.pow(10, decimals);
    const value = intPart * factor + Number(fracRaw || 0);

    if (!Number.isSafeInteger(value)) return null;
    return sign * value;
}

export function formatMinor(minor: number, symbol = '₽', decimals = 2): string {
    if (!Number.isFinite(minor)) return '—';

    const sign = minor < 0 ? '−' : '';
    const abs = Math.abs(Math.round(minor));
    const factor = Math.pow(10, decimals);
    const intPart = Math.floor(abs / factor);
    const decPart = abs % factor;

    const intFmt = new Intl.NumberFormat('ru-RU').format(intPart);
    const decFmt = String(decPart).padStart(decimals, '0');

    return `${sign}${intFmt},${decFmt} ${symbol}`;
}

export function amountToInputString(minor: number, decimals = 2): string {
    if (!Number.isFinite(minor)) return '';
    const sign = minor < 0 ? '-' : '';
    const abs = Math.abs(Math.round(minor));
    const factor = Math.pow(10, decimals);
    const intPart = Math.floor(abs / factor);
    const decPart = abs % factor;
    return `${sign}${intPart}.${String(decPart).padStart(decimals, '0')}`;
}

export function percentGrowth(curr: number, prev: number): number {
    const c = Number(curr || 0);
    const p = Number(prev || 0);
    if (p === 0) return c === 0 ? 0 : 100;
    return Math.round(((c - p) / Math.abs(p)) * 100);
}

export function clamp(n: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, n));
}
export function compactMoney(minor: number, symbol = '₽', decimals = 2, minMajor = 1_000_000): string {
    if (!Number.isFinite(minor)) return '—';

    const factor = Math.pow(10, decimals);
    const major = Math.abs(Number(minor)) / factor;
    const sign = Number(minor) < 0 ? '−' : '';

    const full = () => {
        const intPart = Math.floor(major);
        const decPart = Math.round((major - intPart) * factor);
        const intFmt = new Intl.NumberFormat('ru-RU').format(intPart);
        return `${sign}${intFmt},${String(decPart).padStart(decimals, '0')} ${symbol}`.trim();
    };

    if (major < minMajor) return full();

    const fmt = (v: number, unit: string) => {
        const s = v >= 100 ? Math.round(v).toString() : v.toFixed(1).replace(/\.0$/, '');
        return `${sign}${s} ${unit} ${symbol}`.trim();
    };

    if (major >= 1_000_000_000) return fmt(major / 1_000_000_000, 'млрд');
    if (major >= 1_000_000) return fmt(major / 1_000_000, 'млн');
    if (major >= 1_000) return fmt(major / 1_000, 'тыс');

    return full();
}