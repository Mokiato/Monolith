// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

describe('навигация: единый helper и фактическая разметка', () => {
    it('index.html содержит .nav-pill[data-nav] и не содержит .nav-btn', () => {
        const html = read('src/index.html');
        expect(html).toContain('class="nav-pill active" data-nav="home"');
        expect(html).toContain('data-nav="learning"');
        expect(html).not.toMatch(/nav-btn/);
    });

    it('app.js ведёт логотип, ярлыки, пилюли, доски и обучение через navigateToTab', () => {
        const app = read('src/app.js');
        expect(app).not.toMatch(/\.nav-btn/);
        expect(app).toMatch(/function navigateToTab\(tab\)/);
        expect(app).toMatch(/\.top-bar-left h1[\s\S]{0,120}navigateToTab\('home'\)/);
        expect(app).toMatch(/\.home-shortcut[\s\S]{0,200}navigateToTab\(el\.dataset\.goto\)/);
        expect(app).toMatch(/getNavPills\(\)/);
        expect(app).toMatch(/window\.__openNoteFromBoard =[\s\S]{0,120}navigateToTab\('notes'\)/);
        expect(app).toMatch(/window\.__openLearningEntity =[\s\S]{0,900}navigateToTab\('notes'\)/);
        expect(app).toMatch(/window\.__openBoardFromNote =[\s\S]{0,120}navigateToTab\('board'\)/);
    });

    it('wiki-ссылки и обучение используют глобальные переходы, а не прямые клики по .nav-btn', () => {
        const editor = read('src/js/features/editor.ts');
        const learning = read('src/js/features/learning-canvas.ts');
        expect(editor).toMatch(/__openBoardFromNote/);
        expect(editor).toMatch(/__openNoteFromBoard/);
        expect(learning).toMatch(/__openLearningEntity/);
    });
});
