import { describe, it, expect } from 'vitest';
import { extractTags, collectTags } from './utils';

describe('extractTags', () => {
    it('пустая строка', () => expect(extractTags('')).toEqual([]));
    it('один тег в начале', () => expect(extractTags('#работа задача')).toEqual(['работа']));
    it('несколько тегов', () => {
        const r = extractTags('#идея #работа #идея');
        expect(r).toEqual(['идея', 'работа']);
    });
    it('кириллица и цифры', () => {
        expect(extractTags('#проект1 #встреча_2')).toEqual(['встреча_2', 'проект1']);
    });
    it('минимум 2 символа: #a не считается', () => {
        expect(extractTags('#a #ab')).toEqual(['ab']);
    });
    it('игнорирует hex-цвета в HTML', () => {
        expect(extractTags('<span style="color:#ff0000">текст</span>')).toEqual([]);
    });
    it('тег после запятой и скобки', () => {
        expect(extractTags('текст, #tag1 (#tag2)')).toEqual(['tag1', 'tag2']);
    });
    it('нормализует регистр', () => {
        expect(extractTags('#Tag #TAG')).toEqual(['tag']);
    });
    it('не ловит # в ссылках', () => {
        expect(extractTags('<a href="https://x.com/#section">ссылка</a>')).toEqual([]);
    });
    it('дефис и подчёркивание разрешены', () => {
        expect(extractTags('#my-tag #my_tag')).toEqual(['my-tag', 'my_tag']);
    });
});

describe('collectTags', () => {
    it('считает частоты по всем заметкам', () => {
        const notes = [
            { content: '#aa #bb' },
            { content: '#aa #cc' },
            { content: '#aa' }
        ];
        const map = collectTags(notes);
        expect(map.get('aa')).toBe(3);
        expect(map.get('bb')).toBe(1);
        expect(map.get('cc')).toBe(1);
    });
    it('игнорирует удалённые заметки — нет, это делает вызывающий', () => {
        // коллектор работает со всем, что передали — фильтрация на стороне UI
        expect(collectTags([{ content: '#xx' }]).get('xx')).toBe(1);
    });
});