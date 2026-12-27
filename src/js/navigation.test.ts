import { beforeEach, describe, expect, it } from 'vitest';
import {
    NAV_PILL_SELECTOR,
    findNavPill,
    getNavPills,
    isNavTab,
} from './navigation';

beforeEach(() => {
    document.body.innerHTML = `
        <nav>
            <button class="nav-pill active" data-nav="home"><span class="nav-lbl">Домой</span></button>
            <button class="nav-pill" data-nav="notes"><span class="nav-lbl">Заметки</span></button>
            <button class="nav-pill" data-nav="board"><span class="nav-lbl">Проекты</span></button>
            <button class="nav-btn" data-tab="notes"><span class="nav-lbl">Старая кнопка</span></button>
        </nav>
    `;
});

describe('navigation: единый селектор .nav-pill[data-nav]', () => {
    it('возвращает только фактические пилюли и игнорирует .nav-btn', () => {
        expect(NAV_PILL_SELECTOR).toBe('.nav-pill[data-nav]');
        expect(getNavPills().map((el) => el.getAttribute('data-nav'))).toEqual([
            'home',
            'notes',
            'board',
        ]);
    });

    it('находит пилюлю по вкладке и проверяет известные вкладки', () => {
        expect(findNavPill(document, 'notes')?.textContent).toContain('Заметки');
        expect(findNavPill(document, 'missing')).toBeNull();
        expect(isNavTab('learning')).toBe(true);
        expect(isNavTab('extensions')).toBe(false);
    });
});
