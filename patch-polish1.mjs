import fs from 'node:fs';

const file = 'src/styles.css';
let s = fs.readFileSync(file, 'utf8');
const orig = s;

function sub1(old, rep, label) {
    const n = s.split(old).length - 1;
    if (n !== 1) throw new Error(`STOP ${label}: x${n}`);
    s = s.replace(old, rep);
}

// 1+2: ярлыки без рамок, крупнее, hover/click анимация
sub1(
`.home-shortcuts { display: grid; grid-template-columns: repeat(4, 1fr); gap: 20px; margin-bottom: 20px; }
.home-shortcut { background: var(--bg-card); border: 1px solid var(--border-color); padding: 24px 16px; cursor: pointer; display: flex; flex-direction: column; align-items: center; gap: 10px; color: var(--text-main); transition: 0.15s; }
.home-shortcut:hover { border-color: var(--accent-color); background: var(--bg-hover); }
.home-shortcut .hs-ico { font-size: 28px; }
.home-shortcut .hs-lbl { font-size: 13px; letter-spacing: 0.08em; text-transform: uppercase; }`,
`.home-shortcuts { display: grid; grid-template-columns: repeat(4, 1fr); gap: 28px; margin-bottom: 28px; }
.home-shortcut { background: transparent; border: none; padding: 24px 16px; cursor: pointer; display: flex; flex-direction: column; align-items: center; gap: 14px; color: var(--text-main); transition: transform 0.15s ease; transform: scale(1); outline: none; }
.home-shortcut:hover { transform: scale(1.08); }
.home-shortcut:active { transform: scale(0.95); }
.home-shortcut .hs-ico { font-size: 56px; line-height: 1; }
.home-shortcut .hs-img { width: 64px; height: 64px; object-fit: contain; display: block; }
.home-shortcut .hs-lbl { font-size: 26px; letter-spacing: 0.08em; text-transform: uppercase; font-weight: 600; }`,
'shortcuts');

// 3: лимит новостей 100 (было 15)
sub1(
"        const list = newsItems.filter(x => newsFilter === 'all' || x.cat === newsFilter).slice(0, 15);",
"        const list = newsItems.filter(x => newsFilter === 'all' || x.cat === newsFilter).slice(0, 100);",
'news-limit');

// 6: отступы 15% по бокам на Главной
sub1(
`/* ===== MONOLITH 2.0 home ===== */
.home-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; margin-bottom: 20px; }`,
`/* ===== MONOLITH 2.0 home ===== */
#work-home { padding-left: 15%; padding-right: 15%; }
@media (max-width: 1200px) { #work-home { padding-left: 8%; padding-right: 8%; } }
@media (max-width: 900px) { #work-home { padding-left: 4%; padding-right: 4%; } }
.home-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; margin-bottom: 20px; }`,
'home-padding');

if (s === orig) throw new Error('NO CHANGE');
fs.writeFileSync(file, s, 'utf8');
console.log('POLISH1 OK');