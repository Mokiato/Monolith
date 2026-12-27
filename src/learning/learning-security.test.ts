// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const INDEX_HTML = path.resolve(__dirname, '..', 'index.html');

function readCspDirectives(): Map<string, string[]> {
    const html = fs.readFileSync(INDEX_HTML, 'utf8');
    const match = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i.exec(html);
    expect(match, 'meta Content-Security-Policy должен присутствовать в index.html').not.toBeNull();
    const directives = new Map<string, string[]>();
    for (const part of match![1].split(';')) {
        const tokens = part.trim().split(/\s+/).filter(Boolean);
        if (!tokens.length) continue;
        directives.set(tokens[0].toLowerCase(), tokens.slice(1));
    }
    return directives;
}

describe('CSP renderer-а обучения', () => {
    it('не разрешает прямую загрузку внешних изображений и сетевых запросов из renderer', () => {
        const directives = readCspDirectives();

        expect(directives.get('default-src')).toEqual(["'self'"]);
        expect(directives.get('script-src')).toEqual(["'self'"]);
        expect(directives.get('connect-src')).toEqual(["'none'"]);

        const img = directives.get('img-src') || [];
        // Внутренние вложения Monolith и уже разрешённые локальные изображения заметок/глав.
        expect(img).toContain("'self'");
        expect(img).toContain('monolith-asset:');
        expect(img).toContain('data:');
        // file: убран из CSP — локальные файлы не загружаются через img-теги.
        expect(img).not.toContain('file:');
        // Внешние HTTPS-изображения грузятся только main-процессом после явного
        // действия и сохраняются как monolith-asset: — в CSP их origin не нужен.
        expect(img.some((token) => /^(https?:|\*|blob:)/i.test(token))).toBe(false);
    });
});
