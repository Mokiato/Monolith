// Локальный whitelist-санитайзер HTML заметок. Сеть запрещена, поэтому без внешних зависимостей.
// Цель: закрыть XSS-границу рендера (editorContent.innerHTML = note.content) и импорт бэкапов,
// НЕ теряя легитимный контент редактора (checklist, fold-заголовки, wiki/tag span, размеры шрифта,
// обтекание картинок, таблицы, цитаты).

const DROP_TAGS = new Set([
    'script', 'style', 'iframe', 'object', 'embed', 'form', 'textarea', 'select',
    'link', 'meta', 'base', 'svg', 'math', 'frame', 'frameset', 'applet', 'noscript', 'portal'
]);

const ALLOWED_TAGS = new Set([
    'p', 'div', 'span', 'br', 'hr', 'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'del',
    'code', 'pre', 'blockquote', 'ul', 'ol', 'li', 'a', 'img', 'input', 'button', 'font',
    'table', 'thead', 'tbody', 'tr', 'td', 'th',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6'
]);

// Теги, у которых разрешён инлайн-стиль (наши шаблоны его используют). input/button — нет.
const STYLE_OK = new Set([
    'p', 'div', 'span', 'br', 'hr', 'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'del',
    'code', 'pre', 'blockquote', 'ul', 'ol', 'li', 'a', 'img',
    'table', 'thead', 'tbody', 'tr', 'td', 'th',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6'
]);

const ATTR_BY_TAG: Record<string, Set<string>> = {
    a: new Set(['href', 'title']),
    img: new Set(['src', 'alt', 'title', 'width', 'height']),
    input: new Set(['type', 'checked', 'value', 'placeholder', 'disabled']),
    button: new Set(['contenteditable', 'title', 'type']),
    font: new Set(['color']),
    td: new Set(['colspan', 'rowspan']),
    th: new Set(['colspan', 'rowspan'])
};

const BAD_STYLE = /(url\s*\(\s*['"]?(?:https?:|\/\/)|expression\s*\(|javascript\s*:|behavior\s*:|-moz-binding)/i;

function safeHref(u: string): boolean {
    const s = String(u || '').trim();
    if (!s) return false;
    if (/^(https?:|mailto:|tel:|#|\/|\.{1,2}\/)/i.test(s)) return true;
    return !/^[a-z][a-z0-9+.-]*:/i.test(s); // относительный без схемы — ок; javascript:/data: — нет
}

function safeImgSrc(u: string): boolean {
    const s = String(u || '').trim();
    if (!s) return false;
    if (/^monolith-asset:\/\/att-[a-f0-9]{32}$/i.test(s)) return true;
    if (/^(file:|data:image\/)/i.test(s)) return true;
    return !/^[a-z][a-z0-9+.-]*:/i.test(s); // только локальные/относительные, без http/https/ftp/javascript
}

function unwrap(el: Element): void {
    const parent = el.parentNode;
    if (!parent) { el.remove(); return; }
    while (el.firstChild) parent.insertBefore(el.firstChild, el);
    parent.removeChild(el);
}

function filterAttributes(el: Element, tag: string): void {
    const allowed = new Set<string>(['class']); // class не исполняет JS, нужен нашим span/div/checklist/fold
    if (STYLE_OK.has(tag)) allowed.add('style');
    const perTag = ATTR_BY_TAG[tag];
    if (perTag) perTag.forEach(a => allowed.add(a));

    Array.from(el.attributes).forEach(attr => {
        const name = attr.name.toLowerCase();
        if (name.startsWith('on')) { el.removeAttribute(attr.name); return; }      // любые обработчики
        // data-* безопасны: JS они не исполняют, но на них построены типы списков
        // (data-list-type, data-type), чек-листы (data-placeholder), кнопки (data-act)
        if (name.startsWith('data-')) return;
        if (name === 'style' && BAD_STYLE.test(attr.value)) { el.removeAttribute(attr.name); return; }
        if (name === 'href' && tag === 'a' && !safeHref(attr.value)) { el.removeAttribute(attr.name); return; }
        if (name === 'src' && tag === 'img' && !safeImgSrc(attr.value)) { el.removeAttribute(attr.name); return; }
        if (name === 'target' && tag === 'a') { el.removeAttribute(attr.name); return; } // открываем только через openExternal+диалог
        if (!allowed.has(name)) el.removeAttribute(attr.name);
    });
}

function walk(node: Node): void {
    // post-order: сначала дети, потом текущий узел — чтобы remove/unwrap не ломал итерацию
    Array.from(node.childNodes).forEach(child => {
        if (child.nodeType === Node.ELEMENT_NODE) walk(child as Element);
    });

    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();

    if (DROP_TAGS.has(tag)) { el.remove(); return; }

    if (tag === 'input') {
        // оставляем только чекбоксы чек-листов; любой другой input — вырезаем
        if ((el.getAttribute('type') || '').toLowerCase() !== 'checkbox') { el.remove(); return; }
        filterAttributes(el, 'input');
        return;
    }

    if (!ALLOWED_TAGS.has(tag)) { unwrap(el); return; } // безобидная обёртка из чужого HTML — сохраняем содержимое

    filterAttributes(el, tag);
}

export function sanitizeNoteHtml(html: string): string {
    if (!html) return '';
    const tpl = document.createElement('template');
    tpl.innerHTML = String(html);
    Array.from(tpl.content.childNodes).forEach(n => {
        if (n.nodeType === Node.ELEMENT_NODE) walk(n as Element);
    });
    return tpl.innerHTML;
}