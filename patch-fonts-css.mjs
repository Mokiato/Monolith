import fs from 'node:fs';

let s = fs.readFileSync('src/styles.css', 'utf8');
if (s.includes('MONOLITH 2.0 local fonts')) throw new Error('already applied');

// Inter -> InterVariable первым в гротеск-стеке (variable: веса 100-900)
const old = 'font-family: Inter, "Helvetica Neue", Arial, sans-serif;';
const n = s.split(old).length - 1;
if (n !== 1) throw new Error('STOP inter-stack: x' + n);
s = s.replace(old, 'font-family: InterVariable, Inter, "Helvetica Neue", Arial, sans-serif;');

// @font-face в самое начало (до всех правил)
const faces = [
'/* ===== MONOLITH 2.0 local fonts (SIL OFL, see assets/fonts/OFL-*.txt) ===== */',
'@font-face { font-family: "JetBrains Mono"; src: url("assets/fonts/JetBrainsMono-Regular.woff2") format("woff2"); font-weight: 400; font-style: normal; font-display: swap; }',
'@font-face { font-family: "JetBrains Mono"; src: url("assets/fonts/JetBrainsMono-Bold.woff2") format("woff2"); font-weight: 700; font-style: normal; font-display: swap; }',
'@font-face { font-family: "JetBrains Mono"; src: url("assets/fonts/JetBrainsMono-Italic.woff2") format("woff2"); font-weight: 400; font-style: italic; font-display: swap; }',
'@font-face { font-family: "JetBrains Mono"; src: url("assets/fonts/JetBrainsMono-BoldItalic.woff2") format("woff2"); font-weight: 700; font-style: italic; font-display: swap; }',
'@font-face { font-family: InterVariable; src: url("assets/fonts/InterVariable.woff2") format("woff2"); font-weight: 100 900; font-style: normal; font-display: swap; }',
'@font-face { font-family: InterVariable; src: url("assets/fonts/InterVariable-Italic.woff2") format("woff2"); font-weight: 100 900; font-style: italic; font-display: swap; }',
''
].join('\n');

fs.writeFileSync('src/styles.css', faces + s, 'utf8');
console.log('FONTS CSS OK');