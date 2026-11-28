import { describe, it, expect } from 'vitest';
import { htmlToMarkdown, noteToMarkdown, fileNameFor } from './markdown';
import type { Note, Category } from '../types';

describe('htmlToMarkdown', () => {
    it('пустая строка → пустая с переводом', () => {
        expect(htmlToMarkdown('')).toBe('\n');
    });
    it('простой текст', () => {
        expect(htmlToMarkdown('привет мир')).toBe('привет мир\n');
    });
    it('жирный и курсив', () => {
        expect(htmlToMarkdown('<b>важно</b> и <i>курсив</i>')).toBe('**важно** и *курсив*\n');
    });
    it('ссылка', () => {
        expect(htmlToMarkdown('<a href="https://x.com">текст</a>')).toBe('[текст](https://x.com)\n');
    });
    it('картинка', () => {
        expect(htmlToMarkdown('<img src="a.png">')).toBe('![](a.png)\n');
    });
    it('wiki-ссылка сохраняется', () => {
        const md = htmlToMarkdown('<span class="wiki-link">[[Заметка]]</span>');
        expect(md).toContain('[[Заметка]]');
    });
    it('чек-лист: отмеченный и пустой', () => {
        const html = '<div class="checklist-item"><input type="checkbox" checked>Сделать</div>';
        expect(htmlToMarkdown(html)).toContain('- [x] Сделать');
    });
    it('заголовки', () => {
        expect(htmlToMarkdown('<h2>Заголовок</h2>')).toContain('## Заголовок');
    });
    it('блок кода', () => {
        expect(htmlToMarkdown('<pre>code()</pre>')).toContain('```\ncode()\n```');
    });
});

describe('noteToMarkdown', () => {
    const cats: Category[] = [
        { id: 'c1', name: 'Работа', icon: '💼', parentId: null, isSystem: false }
    ];
    const note: Note = {
        id: 1,
        title: 'Тест',
        content: '<p>текст</p>',
        categoryId: 'c1',
        icon: '📄',
        color: '#3498db',
        pinned: false,
        updatedAt: '2026-01-01 12:00:00'
    };

    it('содержит заголовок заметки', () => {
        expect(noteToMarkdown(note, cats)).toContain('# Тест');
    });
    it('содержит имя папки', () => {
        expect(noteToMarkdown(note, cats)).toContain('Папка: Работа');
    });
    it('содержит контент', () => {
        expect(noteToMarkdown(note, cats)).toContain('текст');
    });
    it('заметка без папки — «Без категории»', () => {
        const n2 = { ...note, categoryId: null } as unknown as Note;
        expect(noteToMarkdown(n2, cats)).toContain('Без категории');
    });
});

describe('fileNameFor', () => {
    it('заменяет запрещённые символы на _', () => {
        expect(fileNameFor('a:b*c?d')).toBe('a_b_c_d');
    });
    it('обрезает до 80 символов', () => {
        const long = 'a'.repeat(100);
        expect(fileNameFor(long).length).toBe(80);
    });
    it('пустая строка → "заметка"', () => {
        expect(fileNameFor('')).toBe('заметка');
    });
    it('обрезает пробелы по краям', () => {
        expect(fileNameFor('  test  ')).toBe('test');
    });
});