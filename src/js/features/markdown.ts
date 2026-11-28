import type { Category, Note } from '../types';

function nodeToMd(node: Node): string {
    if (node.nodeType === Node.TEXT_NODE) {
        return (node.textContent || '').replace(/\s+/g, ' ');
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return '';
    const el = node as HTMLElement;
    const tag = el.tagName.toLowerCase();
    const children = () => Array.from(el.childNodes).map(nodeToMd).join('');

    switch (tag) {
        case 'br': return '\n';
        case 'hr': return '\n\n---\n\n';
        case 'strong': case 'b': return `**${children()}**`;
        case 'em': case 'i': return `*${children()}*`;
        case 's': case 'strike': case 'del': return `~~${children()}~~`;
        case 'u': return children();
        case 'code': return `\`${children()}\``;
        case 'a': return `[${children()}](${el.getAttribute('href') || ''})`;
        case 'img': return `![](${el.getAttribute('src') || ''})`;
        case 'span': {
            if (el.classList.contains('wiki-link')) {
                const m = (el.textContent || '').match(/\[\[([^\]]+)\]\]/);
                return m ? `[[${m[1]}]]` : children();
            }
            return children();
        }
        case 'p': case 'div': {
            if (el.classList.contains('checklist-item')) {
                const cb = el.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
                const done = cb ? (cb.checked || cb.hasAttribute('checked')) : false;
                const text = Array.from(el.childNodes).filter(n => n !== cb).map(nodeToMd).join('').trim();
                return `\n${done ? '- [x]' : '- [ ]'} ${text}`;
            }
            const inner = children().trim();
            return inner ? `\n\n${inner}` : '';
        }
        case 'blockquote': {
            const inner = children().trim();
            return '\n\n' + inner.split('\n').map(l => `> ${l}`).join('\n');
        }
        case 'pre': {
            const text = el.textContent || '';
            return `\n\n\`\`\`\n${text}\n\`\`\``;
        }
        case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': {
            const n = Number(tag[1]);
            return `\n\n${'#'.repeat(n)} ${children().trim()}`;
        }
        case 'ul': {
            const items = Array.from(el.children).map(li =>
                `\n- ${Array.from(li.childNodes).map(nodeToMd).join('').trim()}`
            ).join('');
            return `\n${items}`;
        }
        case 'ol': {
            const items = Array.from(el.children).map((li, i) =>
                `\n${i + 1}. ${Array.from(li.childNodes).map(nodeToMd).join('').trim()}`
            ).join('');
            return `\n${items}`;
        }
        case 'table': {
            const rows = Array.from(el.querySelectorAll('tr')).map(tr =>
                Array.from(tr.querySelectorAll('td,th')).map(td => (td.textContent || '').replace(/\|/g, '\\|').trim())
            );
            if (!rows.length) return '';
            const head = rows[0];
            const lines = [
                `\n\n| ${head.join(' | ')} |`,
                `| ${head.map(() => '---').join(' | ')} |`
            ];
            rows.slice(1).forEach(r => lines.push(`| ${r.join(' | ')} |`));
            return lines.join('\n');
        }
        default: return children();
    }
}

export function htmlToMarkdown(html: string): string {
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    const raw = Array.from(tpl.content.childNodes).map(nodeToMd).join('');
    return raw.replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

export function noteToMarkdown(note: Note, categories: Category[]): string {
    const cat = categories.find(c => c.id === note.categoryId);
    const lines: string[] = [];
    // \n в заголовке сломает Markdown-структуру: `# foo\nbar` — уже не заголовок.
    const safeTitle = String(note.title || 'Без названия').replace(/[\r\n]+/g, ' ').trim() || 'Без названия';
    lines.push(`# ${safeTitle}`);
    lines.push('');
    lines.push(`> Папка: ${cat ? cat.name : 'Без категории'} · Обновлено: ${note.updatedAt || ''}`);
    lines.push('');
    lines.push(htmlToMarkdown(note.content || ''));
    return lines.join('\n');
}

export function fileNameFor(title: string): string {
    return (title || 'заметка').replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 80) || 'заметка';
}