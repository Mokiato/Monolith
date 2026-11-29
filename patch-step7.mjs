import fs from 'node:fs';

function edit(file, fn) {
    let s = fs.readFileSync(file, 'utf8');
    const out = fn(s);
    if (out === s) throw new Error('NO CHANGE: ' + file);
    fs.writeFileSync(file, out, 'utf8');
    console.log('patched:', file);
}
function sub1(s, re, rep, label) {
    const ms = [...s.matchAll(re)];
    if (ms.length !== 1) throw new Error(`STOP ${label}: anchor x${ms.length}`);
    return s.slice(0, ms[0].index) + rep + s.slice(ms[0].index + ms[0][0].length);
}

// ---------- main.js ----------
const NEWS_MAIN = `// === MONOLITH 2.0: НОВОСТИ (RSS/Atom, без зависимостей) ===
const NEWS_TTL = 15 * 60 * 1000;
const NEWS_FEEDS = [
    { id: 'ft',    source: 'Financial Times',     category: 'business', url: 'https://www.ft.com/?format=rss' },
    { id: 'hf',    source: 'Hugging Face',        category: 'ai',       url: 'https://huggingface.co/blog/feed.xml' },
    { id: 'ign',   source: 'IGN',                 category: 'games',    url: 'https://feeds.ign.com/ign/all', fallback: 'https://feeds.feedburner.com/ign/all' },
    { id: 'thr',   source: 'Hollywood Reporter',  category: 'cinema',   url: 'https://www.hollywoodreporter.com/feed/' },
    { id: 'tc',    source: 'TechCrunch',          category: 'it',       url: 'https://techcrunch.com/feed/' },
    { id: 'verge', source: 'The Verge',           category: 'it',       url: 'https://www.theverge.com/rss/index.xml' },
    { id: 'hn',    source: 'Hacker News',         category: 'it',       url: 'https://hnrss.org/newest?points=100' }
];
const newsCache = new Map(); // id -> { ts, items }

function fetchText(url, redirectsLeft) {
    const https = require('https');
    const http = require('http');
    if (redirectsLeft == null) redirectsLeft = 5;
    return new Promise((resolve, reject) => {
        const mod = url.startsWith('http:') ? http : https;
        const req = mod.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 Monolith/2.0', 'Accept': 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*' } }, res => {
            if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
                res.resume();
                const next = new URL(res.headers.location, url).toString();
                return resolve(fetchText(next, redirectsLeft - 1));
            }
            if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
            let buf = '';
            res.setEncoding('utf8');
            res.on('data', c => { buf += c; if (buf.length > 4000000) req.destroy(new Error('response too big')); });
            res.on('end', () => resolve(buf));
        });
        req.on('error', reject);
        req.setTimeout(15000, () => req.destroy(new Error('timeout')));
    });
}
function xmlDecode(s) {
    return String(s || '')
        .replace(/<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>/g, '$1')
        .replace(/&#x([0-9a-fA-F]+);/g, (m, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch (e) { return m; } })
        .replace(/&#(\\d+);/g, (m, d) => { try { return String.fromCodePoint(parseInt(d, 10)); } catch (e) { return m; } })
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}
function xmlTag(block, name) {
    const m = block.match(new RegExp('<' + name + '(?:\\\\s[^>]*)?>([\\\\s\\\\S]*?)</' + name + '>'));
    return m ? xmlDecode(m[1]).trim() : '';
}
function atomLink(block) {
    const re = /<link\\b([^>]*?)\\/?>/g;
    let m;
    while ((m = re.exec(block))) {
        const href = (m[1].match(/href="([^"]+)"/) || [])[1];
        const rel = (m[1].match(/rel="([^"]+)"/) || [])[1];
        if (href && (!rel || rel === 'alternate')) return xmlDecode(href);
    }
    return '';
}
function parseFeed(xml, feed) {
    const items = [];
    const push = (title, link, dateStr) => {
        title = String(title || '').replace(/<[^>]*>/g, '').replace(/\\s+/g, ' ').trim().slice(0, 200);
        link = String(link || '').trim();
        if (!title || !/^https?:\\/\\//i.test(link)) return;
        let ts = Date.parse(dateStr || '');
        if (!Number.isFinite(ts)) ts = 0;
        items.push({ title, link, ts, source: feed.source, category: feed.category });
    };
    let m;
    const itemRe = /<item(?:\\s[^>]*)?>([\\s\\S]*?)<\\/item>/g;
    while ((m = itemRe.exec(xml))) {
        const b = m[1];
        push(xmlTag(b, 'title'), xmlTag(b, 'link'), xmlTag(b, 'pubDate') || xmlTag(b, 'dc:date'));
    }
    if (!items.length) {
        const entryRe = /<entry(?:\\s[^>]*)?>([\\s\\S]*?)<\\/entry>/g;
        while ((m = entryRe.exec(xml))) {
            const b = m[1];
            push(xmlTag(b, 'title'), atomLink(b), xmlTag(b, 'published') || xmlTag(b, 'updated'));
        }
    }
    return items.slice(0, 8);
}
async function newsFetchFeed(feed) {
    const cached = newsCache.get(feed.id);
    if (cached && Date.now() - cached.ts < NEWS_TTL) return { items: cached.items, stale: false };
    try {
        let xml;
        try { xml = await fetchText(feed.url); }
        catch (e) {
            if (feed.fallback) xml = await fetchText(feed.fallback);
            else throw e;
        }
        const items = parseFeed(xml, feed);
        if (!items.length) throw new Error('empty_feed');
        newsCache.set(feed.id, { ts: Date.now(), items });
        return { items, stale: false };
    } catch (e) {
        logCrash(new Error('news ' + feed.id + ': ' + (e.message || e)));
        if (cached) return { items: cached.items, stale: true };
        return { items: [], error: String(e.message || e) };
    }
}
ipcMain.handle('news-get', async (event, opts) => {
    const category = String((opts && opts.category) || 'all');
    const feeds = category === 'all' ? NEWS_FEEDS : NEWS_FEEDS.filter(f => f.category === category);
    const results = await Promise.all(feeds.map(newsFetchFeed));
    const seen = new Set();
    const items = [];
    let stale = false, failed = 0;
    results.forEach(r => {
        if (r.stale) stale = true;
        if (r.error) failed++;
        r.items.forEach(it => {
            if (seen.has(it.link)) return;
            seen.add(it.link);
            items.push(it);
        });
    });
    items.sort((a, b) => b.ts - a.ts);
    return { ok: failed < feeds.length, items: items.slice(0, 40), stale, failed, total: feeds.length };
});

`;
edit('src/main.js', s => sub1(s,
    /\/\/ === MONOLITH 2\.0: ПОГОДА \(Open-Meteo, без ключей\) ===/g,
    NEWS_MAIN + '// === MONOLITH 2.0: ПОГОДА (Open-Meteo, без ключей) ===', 'main:news'));

// ---------- preload.js ----------
edit('src/preload.js', s => sub1(s,
    /    weatherSetCity: \(city\) => ipcRenderer\.invoke\('weather-set-city', city\),/g,
    "    weatherSetCity: (city) => ipcRenderer.invoke('weather-set-city', city),\n    newsGet: (opts) => ipcRenderer.invoke('news-get', opts),",
    'preload:news'));

// ---------- index.html ----------
edit('src/index.html', s => sub1(s,
    /<h4 class="home-card-title">Новости<\/h4>/g,
    '<h4 class="home-card-title">Новости</h4>\n                        <div id="homeNewsFilters" class="home-news-filters"></div>',
    'html:filters'));

// ---------- app.js ----------
const NEWS_APP = `
    // --- MONOLITH 2.0: новости на Главной ---
    const NEWS_CATS = [
        ['all', 'Все'], ['business', 'Бизнес'], ['ai', 'ИИ'],
        ['games', 'Игры'], ['cinema', 'Кино'], ['it', 'IT']
    ];
    let newsCategory = localStorage.getItem('monolith_news_cat') || 'all';
    let newsLoading = false;
    function renderNewsFilters() {
        const box = document.getElementById('homeNewsFilters');
        if (!box) return;
        box.innerHTML = '';
        NEWS_CATS.forEach(([id, label]) => {
            const b = document.createElement('button');
            b.className = 'news-chip' + (newsCategory === id ? ' active' : '');
            b.textContent = label;
            b.addEventListener('click', () => {
                if (newsCategory === id) return;
                newsCategory = id;
                localStorage.setItem('monolith_news_cat', id);
                renderNewsFilters();
                loadHomeNews();
            });
            box.appendChild(b);
        });
    }
    function renderHomeNews(res) {
        const box = document.getElementById('homeNewsList');
        if (!box) return;
        box.innerHTML = '';
        if (!res || !res.items || !res.items.length) {
            box.textContent = res && res.failed ? 'Новости недоступны (нет сети?)' : 'Пока пусто.';
            return;
        }
        res.items.forEach(it => {
            const row = document.createElement('div');
            row.className = 'news-row';
            const meta = document.createElement('span');
            meta.className = 'news-meta';
            const d = it.ts ? new Date(it.ts) : null;
            meta.textContent = it.source + (d ? ' · ' + d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' }) : '');
            const title = document.createElement('span');
            title.className = 'news-title';
            title.textContent = it.title;
            title.addEventListener('click', () => {
                if (window.electronAPI && window.electronAPI.openExternal) window.electronAPI.openExternal(it.link);
            });
            row.appendChild(meta); row.appendChild(title);
            box.appendChild(row);
        });
        if (res.stale) {
            const note = document.createElement('div');
            note.className = 'news-stale';
            note.textContent = 'часть лент из кэша (офлайн)';
            box.appendChild(note);
        }
    }
    async function loadHomeNews() {
        if (newsLoading) return;
        if (!isElectron || !window.electronAPI || !window.electronAPI.newsGet) { renderHomeNews(null); return; }
        newsLoading = true;
        const box = document.getElementById('homeNewsList');
        if (box && !box.children.length) box.textContent = 'Загрузка лент…';
        try {
            const res = await window.electronAPI.newsGet({ category: newsCategory });
            renderHomeNews(res);
        } catch (e) {
            renderHomeNews(null);
        } finally {
            newsLoading = false;
        }
    }
    renderNewsFilters();
    loadHomeNews();
    setInterval(loadHomeNews, 15 * 60 * 1000);
`;
edit('src/app.js', s => sub1(s,
    /    setInterval\(loadHomeWeather, 30 \* 60 \* 1000\);/g,
    "    setInterval(loadHomeWeather, 30 * 60 * 1000);\n" + NEWS_APP, 'app:news'));

// ---------- styles.css ----------
edit('src/styles.css', s => {
    if (s.includes('MONOLITH 2.0 news')) throw new Error('already applied');
    return s + \`
/* ===== MONOLITH 2.0 news ===== */
.home-news-filters { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 14px; }
.news-chip { border: 1px solid var(--border-color); background: transparent; color: var(--text-muted); padding: 4px 12px; font-size: 12px; letter-spacing: 0.06em; cursor: pointer; transition: 0.15s; }
.news-chip:hover { background: var(--bg-hover); color: var(--text-main); }
.news-chip.active { background: var(--accent-color); color: #fff; border-color: var(--accent-color); }
.news-row { display: flex; flex-direction: column; gap: 2px; padding: 10px 0; border-bottom: 1px solid var(--border-color); }
.news-row:last-child { border-bottom: none; }
.news-meta { font-size: 11px; color: var(--text-muted); letter-spacing: 0.08em; text-transform: uppercase; }
.news-title { font-size: 14px; color: var(--text-main); cursor: pointer; }
.news-title:hover { color: var(--accent-color); }
.news-stale { margin-top: 10px; font-size: 11px; color: var(--text-muted); }
\`;
});

console.log('STEP 7 OK');