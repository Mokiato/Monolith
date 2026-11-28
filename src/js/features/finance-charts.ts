import { escapeHtml } from './finance-utils';

export interface DonutSegment {
    id?: string;
    label: string;
    value: number;
    color: string;
}

export function donutSVG(segments: DonutSegment[], centerMain = '', centerSub = ''): string {
    const safe = segments.filter(s => Number(s.value) > 0);
    const total = safe.reduce((sum, s) => sum + Number(s.value), 0);
    const r = 46;
    const sw = 12;
    const c = 2 * Math.PI * r;

    if (!safe.length || total <= 0) {
        return `
            <svg viewBox="0 0 120 120" class="donut-svg empty">
                <circle cx="60" cy="60" r="${r}" fill="none" stroke="var(--border-color)" stroke-width="${sw}" />
                <text x="60" y="64" text-anchor="middle" class="donut-sub">Нет данных</text>
            </svg>
        `;
    }

    let offset = 0;

    const segs = safe.map(seg => {
        const len = (Number(seg.value) / total) * c;
        const html = `
            <circle
                class="donut-seg"
                data-donut-id="${escapeHtml(seg.id || seg.label)}"
                cx="60"
                cy="60"
                r="${r}"
                fill="none"
                stroke="${escapeHtml(seg.color)}"
                stroke-width="${sw}"
                stroke-dasharray="${len.toFixed(2)} ${(c - len).toFixed(2)}"
                stroke-dashoffset="${(-offset).toFixed(2)}"
                transform="rotate(-90 60 60)"
            />
        `;
        offset += len;
        return html;
    }).join('');

    return `
        <svg viewBox="0 0 120 120" class="donut-svg">
            ${segs}
            <text x="60" y="57" text-anchor="middle" class="donut-main">${escapeHtml(centerMain)}</text>
            <text x="60" y="73" text-anchor="middle" class="donut-sub">${escapeHtml(centerSub)}</text>
        </svg>
    `;
}

export function progressBar(percent: number, label = '', color = 'var(--accent-color)'): string {
    const p = Math.max(0, Math.round(Number(percent) || 0));
    const width = Math.min(100, p);
    const cls = p > 100 ? ' over' : '';

    return `
        <div class="fin-progress-row">
            <div class="fin-progress-label">
                <span>${escapeHtml(label)}</span>
                <span>${p}%</span>
            </div>
            <div class="fin-progress-bar${cls}">
                <div class="fin-progress-fill" style="width:${width}%; background:${escapeHtml(color)}"></div>
            </div>
        </div>
    `;
}
export function lineSVG(values: number[], labels: string[] = [], formatMoney?: (minor: number) => string): string {
    if (!values.length) return `<div class="fin-chart-empty">Нет данных</div>`;

    const w = 320;
    const h = 120;
    const p = 12;

    const min = Math.min(...values);
    const max = Math.max(...values);
    const range = max - min || 1;

    const pts = values.map((v, i) => {
        const x = p + i * ((w - 2 * p) / Math.max(1, values.length - 1));
        const y = h - p - ((v - min) / range) * (h - 2 * p);
        return { x, y, v, label: labels[i] || '' };
    });

    const line = pts.map(pt => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' ');
    const firstX = pts[0].x.toFixed(1);
    const lastX = pts[pts.length - 1].x.toFixed(1);
    const area = `M ${firstX},${h - p} L ${line.split(' ').join(' L ')} L ${lastX},${h - p} Z`;

    const dots = pts.map(pt => {
        const title = pt.label + (formatMoney ? ` · ${formatMoney(pt.v)}` : '');
        return `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="2.5" fill="var(--accent-color)"><title>${escapeHtml(title)}</title></circle>`;
    }).join('');

    return `
        <svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" class="fin-line-svg">
            <path d="${area}" fill="var(--accent-color)" opacity="0.12" />
            <polyline points="${line}" fill="none" stroke="var(--accent-color)" stroke-width="2" vector-effect="non-scaling-stroke" />
            ${dots}
        </svg>
    `;
}

export function barsSVG(
    labels: string[],
    income: number[],
    expense: number[],
    formatMoney?: (minor: number) => string
): string {
    if (!labels.length) return `<div class="fin-chart-empty">Нет данных</div>`;

    const max = Math.max(1, ...income, ...expense);
    const w = labels.length * 58;
    const h = 130;
    const baseY = 100;

    const bars = labels.map((label, i) => {
        const x = i * 58 + 10;
        const inc = Number(income[i] || 0);
        const exp = Number(expense[i] || 0);
        const ih = (inc / max) * 78;
        const eh = (exp / max) * 78;

        const incTitle = `${label} · доход${formatMoney ? ` ${formatMoney(inc)}` : ''}`;
        const expTitle = `${label} · расход${formatMoney ? ` ${formatMoney(exp)}` : ''}`;

        return `
            <rect x="${x}" y="${baseY - ih}" width="15" height="${ih}" rx="2" fill="var(--fin-income)">
                <title>${escapeHtml(incTitle)}</title>
            </rect>
            <rect x="${x + 19}" y="${baseY - eh}" width="15" height="${eh}" rx="2" fill="var(--fin-expense)">
                <title>${escapeHtml(expTitle)}</title>
            </rect>
            <text x="${x + 17}" y="118" text-anchor="middle" class="fin-bar-label">${escapeHtml(label)}</text>
        `;
    }).join('');

    return `
        <svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="xMidYMid meet" class="fin-bars-svg">
            <line x1="0" y1="${baseY}" x2="${w}" y2="${baseY}" stroke="var(--border-color)" stroke-width="1" />
            ${bars}
        </svg>
    `;
}

export function heatGrid(days: Array<{ date: string; value: number }>, formatMoney?: (minor: number) => string): string {
    if (!days.length) return `<div class="fin-chart-empty">Нет данных</div>`;

    const max = Math.max(1, ...days.map(d => Number(d.value || 0)));

    const cells = days.map(d => {
        const heat = Number(d.value || 0) / max;
        const title = `${d.date}${formatMoney ? ` · ${formatMoney(Number(d.value || 0))}` : ''}`;
        return `<div class="fin-heat-cell" style="--heat:${heat.toFixed(2)}" title="${escapeHtml(title)}"></div>`;
    }).join('');

    return `<div class="fin-heat-grid">${cells}</div>`;
}

export function miniCalendarHTML(
    cal: {
        month_label: string;
        first_day: number;
        days_in_month: number;
        cells: Array<{ day: number; value: number }>;
    },
    formatMoney?: (minor: number) => string
): string {
    const max = Math.max(1, ...(cal.cells || []).map(c => Number(c.value || 0)));

    let html = `
        <div class="fin-cal-title">${escapeHtml(cal.month_label || '')}</div>
        <div class="fin-cal-head">
            <span>Пн</span><span>Вт</span><span>Ср</span><span>Чт</span><span>Пт</span><span>Сб</span><span>Вс</span>
        </div>
        <div class="fin-cal-grid">
    `;

    for (let i = 0; i < cal.first_day; i++) {
        html += `<div class="fin-cal-day empty"></div>`;
    }

    (cal.cells || []).forEach(c => {
        const value = Number(c.value || 0);
        const heat = value / max;
        const title = `${c.day}${formatMoney && value ? ` · ${formatMoney(value)}` : ''}`;
        html += `
            <div class="fin-cal-day" style="--heat:${heat.toFixed(2)}" title="${escapeHtml(title)}">
                <span>${c.day}</span>
                <b>${value ? Math.round(value / 100) : ''}</b>
            </div>
        `;
    });

    html += `</div>`;
    return html;
}