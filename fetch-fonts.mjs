import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import { execSync } from 'node:child_process';

const OUT = 'src/assets/fonts';
fs.mkdirSync(OUT, { recursive: true });

function download(url, dest, redirects = 5) {
    return new Promise((resolve, reject) => {
        https.get(url, { headers: { 'User-Agent': 'Monolith-fonts' } }, res => {
            if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
                res.resume();
                return resolve(download(new URL(res.headers.location, url).toString(), dest, redirects - 1));
            }
            if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode + ' ' + url)); }
            const f = fs.createWriteStream(dest);
            res.pipe(f);
            f.on('finish', () => f.close(resolve));
            f.on('error', reject);
        }).on('error', reject);
    });
}

const TMP = '.fonts-tmp';
fs.mkdirSync(TMP, { recursive: true });

const jobs = [
    {
        zip: 'https://github.com/JetBrains/JetBrainsMono/releases/download/v2.304/JetBrainsMono-2.304.zip',
        file: 'jb.zip',
        want: ['JetBrainsMono-Regular.woff2', 'JetBrainsMono-Bold.woff2', 'JetBrainsMono-Italic.woff2', 'JetBrainsMono-BoldItalic.woff2'],
        license: 'OFL.txt'
    },
    {
        zip: 'https://github.com/rsms/inter/releases/download/v4.1/Inter-4.1.zip',
        file: 'inter.zip',
        want: ['InterVariable.woff2', 'InterVariable-Italic.woff2'],
        license: 'LICENSE.txt'
    }
];

for (const j of jobs) {
    const zp = path.join(TMP, j.file);
    console.log('downloading', j.zip);
    await download(j.zip, zp);
    // Распаковка через tar (есть в Windows 10+ / PowerShell), понимает zip
    const exDir = path.join(TMP, j.file.replace('.zip', ''));
    fs.mkdirSync(exDir, { recursive: true });
    execSync(`tar -xf "${zp}" -C "${exDir}"`, { stdio: 'inherit' });
    // Рекурсивный поиск нужных файлов по basename
    const found = {};
    const walk = d => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) walk(p);
            else if (j.want.includes(e.name)) found[e.name] = p;
            else if (e.name === j.license && !found.__lic) found.__lic = p;
        }
    };
    walk(exDir);
    for (const w of j.want) {
        if (!found[w]) throw new Error('NOT FOUND in zip: ' + w);
        fs.copyFileSync(found[w], path.join(OUT, w));
        console.log('installed:', w);
    }
    if (found.__lic) {
        const licName = j.file.startsWith('jb') ? 'OFL-JetBrainsMono.txt' : 'OFL-Inter.txt';
        fs.copyFileSync(found.__lic, path.join(OUT, licName));
        console.log('license:', licName);
    }
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log('FONTS OK ->', OUT);