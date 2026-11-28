import { ICON_CATEGORIES, RANKS_CLIENT } from './constants';

export function plural(n: number, f: [string, string, string]): string {
    const a = n % 10, b = n % 100;
    if (a === 1 && b !== 11) return f[0];
    if (a >= 2 && a <= 4 && (b < 10 || b >= 20)) return f[1];
    return f[2];
}

export function formatDate(y: number, m: number, d: number): string {
    return `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function levelColor(l: number): string {
    if (l >= 200) return '#ff00ff'; // MVP — фуксия
    if (l >= 150) return '#eab308'; // VIP — яркое золото
    if (l >= 100) return '#ffd700';
    if (l >= 95) return '#a855f7';
    if (l >= 90) return '#800020';
    if (l >= 80) return '#ef4444';
    if (l >= 70) return '#f97316';
    if (l >= 60) return '#eab308';
    if (l >= 50) return '#15803d';
    if (l >= 40) return '#22c55e';
    if (l >= 30) return '#a3e635';
    if (l >= 20) return '#14b8a6';
    if (l >= 10) return '#1e40af';
    return '#3b82f6';
}

export function xpForLevelClient(n: number): number {
    if (n <= 1) return 0;
    if (n <= 30) return 20 * n * n + 80 * n - 100;
    if (n <= 80) return Math.round(11.5 * n * n + 395 * n - 1900);
    const a = 26800 / 380, b = 2700 - 199 * a, c = 103300 - 6400 * a - 80 * b;
    return Math.round(a * n * n + b * n + c);
}

export function rankClient(l: number): string {
    const idx = Math.max(0, Math.min(RANKS_CLIENT.length - 1, (l | 0) - 1));
    return RANKS_CLIENT[idx][1];
}
export function seasonalLogo(): string {
    const now = new Date();
    const sp: { m: number; d: number; i: string }[] = [
        { m: 7, d: 9, i: '🎂' }, { m: 9, d: 31, i: '🎃' }, { m: 11, d: 31, i: '🎄' }
    ];
    for (const s of sp) {
        for (const y of [now.getFullYear() - 1, now.getFullYear(), now.getFullYear() + 1]) {
            const d = Math.round((now.getTime() - new Date(y, s.m, s.d).getTime()) / 86400000);
            if (d >= -7 && d <= 7) return s.i;
        }
    }
    return '⬛';
}

export function sizedSpan(px: number): HTMLSpanElement {
    const s = document.createElement('span');
    s.style.fontSize = px + 'px';
    return s;
}

export function makeBlockToolbar(html: string): HTMLDivElement {
    const t = document.createElement('div');
    t.className = 'block-toolbar';
    t.innerHTML = html;
    document.body.appendChild(t);
    return t;
}

export function buildIconPicker(container: HTMLElement, current: string, onSelect: (icon: string) => void): void {
    container.innerHTML = '';
    ICON_CATEGORIES.forEach(cat => {
        const w = document.createElement('div'); w.className = 'icon-cat';
        w.innerHTML = '<div class="icon-cat-title">' + cat.name + '</div>';
        const g = document.createElement('div'); g.className = 'icon-cat-grid';
        cat.icons.forEach(ic => {
            const d = document.createElement('div');
            d.className = 'icon-option' + (ic === current ? ' active' : '');
            d.textContent = ic;
            d.onclick = () => { container.querySelectorAll('.icon-option').forEach(el => el.classList.remove('active')); d.classList.add('active'); onSelect(ic); };
            g.appendChild(d);
        });
                w.appendChild(g); container.appendChild(w);
    });
}

// Извлекает теги вида #слово из текста/HTML заметки.
export function extractTags(html: string): string[] {
    if (!html) return [];
    // Убираем HTML-теги целиком. Раньше был отдельный шаг для hex-цветов в src/color,
    // но финальный strip тегов и так их удаляет вместе с атрибутами.
    const stripped = html.replace(/<[^>]+>/g, ' ');
    const re = /(?:^|[\s(\[{.,;:!?])#([a-zа-яё_][a-zа-яё0-9_\-]{1,40})/giu;
    const set = new Set<string>();
    let m: RegExpExecArray | null;
    while ((m = re.exec(stripped))) set.add(m[1].toLowerCase());
    return [...set].sort();
}

export function collectTags(notes: Array<{ content?: string }>): Map<string, number> {
    const map = new Map<string, number>();
    for (const n of notes) {
        for (const t of extractTags(n.content || '')) {
            map.set(t, (map.get(t) || 0) + 1);
        }
    }
    return map;
}