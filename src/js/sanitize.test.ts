import { describe, expect, it } from 'vitest';
import { sanitizeNoteHtml } from './sanitize';

describe('sanitizeNoteHtml: monolith-asset', () => {
    const valid = `monolith-asset://att-${'a'.repeat(32)}`;

    it('разрешает img src только с корректным ID вложения', () => {
        const out = sanitizeNoteHtml(`<img src="${valid}" alt="pic">`);
        expect(out).toContain(`src="${valid}"`);
        expect(out).toContain('alt="pic"');
    });

    it('удаляет произвольные пути, лишние сегменты и неизвестные ID', () => {
        const bad = [
            `monolith-asset://att-${'a'.repeat(32)}/../../secret`,
            `monolith-asset://att-${'z'.repeat(32)}`,
            `monolith-asset://att-${'a'.repeat(31)}`,
            `monolith-asset://att-${'a'.repeat(32)}?x=1`,
            'monolith-asset://../file.png',
            'https://example.com/x.png',
            'javascript:alert(1)',
        ];
        for (const src of bad) {
            const out = sanitizeNoteHtml(`<img src="${src}">`);
            expect(out).not.toContain('src=');
            expect(out).not.toContain('monolith-asset');
        }
    });

    it('сохраняет прежние разрешённые источники', () => {
        expect(sanitizeNoteHtml('<img src="file:///C:/x.png">')).toContain('src="file:///C:/x.png"');
        expect(sanitizeNoteHtml('<img src="data:image/png;base64,AAAA">')).toContain('src="data:image/png;base64,AAAA"');
    });
});
