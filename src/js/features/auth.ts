import { showToast, confirmDialog, updatePlate, handleUnlocked } from '../ui.js';
import { levelColor } from '../utils';
import { DEFAULT_AVATAR } from '../constants';
const ESC_MAP: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function esc(s: unknown): string { return String(s ?? '').replace(/[&<>"']/g, (m) => ESC_MAP[m]); }

// Универсальный перевод для полей достижений: name/name_en, desc/desc_en
function achT(a: any, field: 'name' | 'desc'): string {
    const w = window as any;
    const lang = (typeof localStorage !== 'undefined' && localStorage.getItem('monolith_lang')) || 'ru';
    if (lang === 'en' && a[field + '_en']) return a[field + '_en'];
    if (w.__t && a[field + '_en']) return w.__t(a[field], a[field + '_en']);
    return a[field] || '';
}

export interface AuthDeps {
    loadData: () => Promise<void> | void;
}

export interface AuthApi {
    initAuth: () => Promise<void>;
}

interface AuthUser {
    login: string;
    nick: string;
    avatar?: string;
    hasPin?: boolean;
}

export function initAuthModule({ loadData }: AuthDeps): AuthApi {
    const authScreen = document.getElementById('authScreen')!;
    const authUsersList = document.getElementById('authUsersList')!;
    const loginForm = document.getElementById('loginForm') as HTMLFormElement;
    const registerForm = document.getElementById('registerForm') as HTMLFormElement;
    let authUsers: AuthUser[] = [];
    let authSelectedLogin: string | null = null;

    async function initAuth(): Promise<void> {
        const res = await window.electronAPI.getUsers();
        authUsers = res.users || [];
        renderAuthScreen();
    }

    function renderAuthScreen() {
        authScreen.classList.remove('hidden');
        loginForm.classList.add('hidden');
        registerForm.classList.add('hidden');
        document.getElementById('loginError')!.textContent = '';
        document.getElementById('regError')!.textContent = '';
        authUsersList.classList.remove('hidden');
        if (authUsers.length === 0) {
            authUsersList.classList.add('hidden');
            registerForm.classList.remove('hidden');
            document.getElementById('showRegisterBtn')!.classList.add('hidden');
            document.getElementById('showUsersBtn')!.classList.add('hidden');
        } else {
            authUsersList.innerHTML = '';
            authUsers.forEach(u => {
                const card = document.createElement('div');
                card.className = 'auth-user-card';
                card.innerHTML = `<img class="auth-avatar" src="${esc(u.avatar || DEFAULT_AVATAR)}"><span>${esc(u.nick)}</span>`;
                card.onclick = () => {
                    authSelectedLogin = u.login;
                    document.getElementById('loginNick')!.textContent = u.nick + (u.hasPin ? ' 🔑' : '');
                    authUsersList.classList.add('hidden');
                    loginForm.classList.remove('hidden');
                    (document.getElementById('loginPassword') as HTMLInputElement).value = '';
                    (document.getElementById('loginPassword') as HTMLInputElement).focus();
                };
                authUsersList.appendChild(card);
            });
            document.getElementById('showRegisterBtn')!.classList.remove('hidden');
            document.getElementById('showUsersBtn')!.classList.add('hidden');
        }
    }

    document.getElementById('backToUsersBtn')!.onclick = () => { authUsersList.classList.remove('hidden'); loginForm.classList.add('hidden'); };
    document.getElementById('showRegisterBtn')!.onclick = () => {
        authUsersList.classList.add('hidden');
        registerForm.classList.remove('hidden');
        document.getElementById('showRegisterBtn')!.classList.add('hidden');
        document.getElementById('showUsersBtn')!.classList.remove('hidden');
    };
    document.getElementById('showUsersBtn')!.onclick = () => { renderAuthScreen(); };

    loginForm.onsubmit = async (e) => {
        e.preventDefault();
        const submitBtn = loginForm.querySelector('button[type="submit"]') as HTMLButtonElement | null;
        const pwdInput = document.getElementById('loginPassword') as HTMLInputElement;
        const secret = pwdInput.value;
        if (submitBtn) submitBtn.disabled = true;
        try {
            const res = await window.electronAPI.loginUser({ login: authSelectedLogin, secret });
            if (res.ok) onLoggedIn(res);
            else if (res.locked) document.getElementById('loginError')!.textContent = `Слишком много попыток. Подождите ${res.locked} сек.`;
            else document.getElementById('loginError')!.textContent = `Неверный пароль или PIN (осталось попыток: ${res.attemptsLeft ?? '-'})`;
        } finally {
            if (submitBtn) submitBtn.disabled = false;
        }
    };

    registerForm.onsubmit = async (e) => {
        e.preventDefault();
        const login = (document.getElementById('regLogin') as HTMLInputElement).value.trim();
        const nick = (document.getElementById('regNick') as HTMLInputElement).value.trim().slice(0, 40);
        const p1 = (document.getElementById('regPassword') as HTMLInputElement).value;
        const p2 = (document.getElementById('regPassword2') as HTMLInputElement).value;
        if (p1.length < 4) { document.getElementById('regError')!.textContent = 'Пароль минимум 4 символа'; return; }
        if (p1 !== p2) { document.getElementById('regError')!.textContent = 'Пароли не совпадают'; return; }
        const res = await window.electronAPI.registerUser({ login, nick, password: p1 });
        if (res.ok) onLoggedIn(res);
        else document.getElementById('regError')!.textContent = res.error === 'exists' ? 'Такой логин уже занят' : 'Некорректный логин (a-z, 0-9, _, -, 3-20)';
    };

    function onLoggedIn(res: any) {
        authScreen.classList.add('hidden');
        updatePlate(res.plate);
        const savedColor = (res.plate && res.plate.level >= 150) ? localStorage.getItem('monolith_titleColor_' + (res.plate.login || '')) : null;
        if (savedColor) {
            const pl = document.getElementById('plateLevel');
            if (pl) pl.style.color = savedColor;
        }
        handleUnlocked(res);
        loadData();
    }

    // --- ПРОФИЛЬ ---
    const profileModal = document.getElementById('profileModal')!;
    document.getElementById('userPlate')!.onclick = async () => {
        const p = await window.electronAPI.getProfile();
        if (!p) return;
        (document.getElementById('profileAvatar') as HTMLImageElement).src = p.plate.avatar || DEFAULT_AVATAR;
        document.getElementById('profileNick')!.textContent = p.plate.nick;
        document.getElementById('profileLogin')!.textContent = 'Логин: ' + (p.plate.login || p.login || '');
        const profileRankEl = document.getElementById('profileRank')!;
        profileRankEl.textContent = `Уровень ${p.plate.level} · ${p.plate.rank}`;
        const loginKey = (p.plate.login || p.login || '');
        const savedTitleColor = (p.plate.level >= 150) ? localStorage.getItem('monolith_titleColor_' + loginKey) : null;
        profileRankEl.style.color = savedTitleColor || levelColor(p.plate.level);

        // Блок смены цвета титула (VIP, 150+)
        const titleColorBlock = document.getElementById('titleColorBlock')!;
        if (p.plate.level >= 150) {
            titleColorBlock.classList.remove('hidden');
            const picker = document.getElementById('titleColorPicker') as HTMLInputElement;
            const preview = document.getElementById('titleColorPreview')!;
            const cur = savedTitleColor || levelColor(p.plate.level);
            picker.value = cur;
            preview.style.color = cur;
        } else {
            titleColorBlock.classList.add('hidden');
        }
        const span = Math.max(1, p.plate.nextXp - p.plate.prevXp);
        const pFill = document.getElementById('profileBarFill')!;
        pFill.style.width = Math.min(100, ((p.plate.xp - p.plate.prevXp) / span) * 100) + '%';
        pFill.style.background = levelColor(p.plate.level);
        document.getElementById('profileXp')!.textContent = `${p.plate.xp} XP · до следующего уровня: ${Math.max(0, p.plate.nextXp - p.plate.xp)} XP`;
        const en = (localStorage.getItem('monolith_lang') || 'ru') === 'en';
        document.getElementById('profileStreak')!.textContent = en
            ? `🔥 Streak: ${p.streak.current || 0} days (record ${p.streak.max || 0})`
            : `🔥 Серия: ${p.streak.current || 0} дн. (рекорд ${p.streak.max || 0})`;
        const achCounter = document.getElementById('achCounter');
        if (achCounter) achCounter.textContent = en
            ? ` · ${p.unlocked.length} / ${p.catalog.length} unlocked`
            : ` · ${p.unlocked.length} / ${p.catalog.length}`;
        const grid = document.getElementById('achievementsGrid')!;
        grid.innerHTML = '';        const sortedCatalog = [...p.catalog].sort((a: any, b: any) => {
            const ua = p.unlocked.includes(a.id) ? 0 : 1;
            const ub = p.unlocked.includes(b.id) ? 0 : 1;
            if (ua !== ub) return ua - ub;
            return a.exp - b.exp;
        });
        sortedCatalog.forEach((a: any) => {
            const open = p.unlocked.includes(a.id);
            const cell = document.createElement('div');
            cell.className = 'ach-cell' + (open ? ' open' : '');
            cell.style.cursor = 'pointer';
            cell.onclick = () => showAchInfo(a, open);
            const prog = !open && a.progress
                ? `<div class="ach-progress"><div class="ach-progress-fill" style="width:${Math.min(100, Math.round((a.progress.cur / a.progress.target) * 100))}%"></div></div><span class="ach-progress-label">${a.progress.cur}/${a.progress.target}</span>`
                : '';
            cell.innerHTML = `<span class="ach-icon">${a.icon}</span><span class="ach-name">${achT(a, 'name')}</span><span class="ach-exp">+${a.exp} XP</span>${prog}`;
            grid.appendChild(cell);
        });
        const as = await window.electronAPI.getAutostart();
        (document.getElementById('autostartChk') as HTMLInputElement).checked = !!as.on;
        profileModal.classList.remove('hidden');
    };
    (document.querySelector('.close-profile-modal') as HTMLElement).onclick = () => profileModal.classList.add('hidden');
    document.getElementById('changeAvatarBtn')!.onclick = async () => {
        const res = await window.electronAPI.setAvatar();
        if (res) {
            handleUnlocked(res);
            if (res.plate && res.plate.avatar) (document.getElementById('profileAvatar') as HTMLImageElement).src = res.plate.avatar;
        }
    };
    const autostartChk = document.getElementById('autostartChk') as HTMLInputElement;
    autostartChk.addEventListener('change', async () => {
        await window.electronAPI.setAutostart(autostartChk.checked);
        showToast(autostartChk.checked ? 'Автозапуск включён ✅' : 'Автозапуск выключен');
    });
    document.getElementById('saveSecurityBtn')!.onclick = async () => {
        const cur = (document.getElementById('curPassword') as HTMLInputElement).value;
        const next = (document.getElementById('newPassword') as HTMLInputElement).value;
        const pin = (document.getElementById('newPin') as HTMLInputElement).value;
        if (next) {
            if (!cur) { showToast('Введите текущий пароль', true); return; }
            const r = await window.electronAPI.changePassword({ current: cur, next });
            if (!r.ok) { showToast('Неверный текущий пароль', true); return; }
        }
        if (pin && !/^\d{4,6}$/.test(pin)) { showToast('PIN — 4-6 цифр', true); return; }
        await window.electronAPI.setPin({ pin: pin || '' });
        (document.getElementById('curPassword') as HTMLInputElement).value = '';
        (document.getElementById('newPassword') as HTMLInputElement).value = '';
        (document.getElementById('newPin') as HTMLInputElement).value = '';
        showToast('Настройки безопасности сохранены ✅');
    };
    document.getElementById('logoutBtn')!.onclick = async () => {
        await window.electronAPI.logout();
        location.reload();
    };

    // --- Справочник всех уровней ---
    const levelsModal = document.getElementById('levelsModal')!;
    const profileRankEl = document.getElementById('profileRank')!;
    profileRankEl.style.cursor = 'pointer';
    profileRankEl.title = 'Открыть список всех уровней';
    profileRankEl.onclick = async () => {
        const p = await window.electronAPI.getProfile();
        if (!p || !p.levels) return;
        const list = document.getElementById('levelsList')!;
        list.innerHTML = '';
        p.levels.forEach((row: any) => {
            const color = levelColor(row.level);
            const div = document.createElement('div');
            div.className = 'level-row';
            div.innerHTML = `<span class="lv-num" style="color:${color}">Уровень ${row.level}</span><span class="lv-xp" style="color:${color}">${row.xp} XP</span><span class="lv-rank" style="color:${color}">${row.rank}</span>`;
            list.appendChild(div);
        });
        levelsModal.classList.remove('hidden');
    };
    (document.querySelector('.close-levels-modal') as HTMLElement).onclick = () => levelsModal.classList.add('hidden');

    // --- Окно с условием достижения ---
    const achInfoModal = document.getElementById('achInfoModal')!;
    function showAchInfo(a: any, open: boolean) {
        const en = (localStorage.getItem('monolith_lang') || 'ru') === 'en';
        document.getElementById('achInfoIcon')!.textContent = a.icon;
        document.getElementById('achInfoName')!.textContent = achT(a, 'name');
        document.getElementById('achInfoDesc')!.textContent = achT(a, 'desc');
        document.getElementById('achInfoExp')!.textContent = `+${a.exp} XP`;
        document.getElementById('achInfoStatus')!.textContent = open
            ? (en ? '✅ Unlocked' : '✅ Получено')
            : (en ? '🔒 Not unlocked yet' : '🔒 Ещё не получено');
        achInfoModal.classList.remove('hidden');
    }
    (document.querySelector('.close-ach-modal') as HTMLElement).onclick = () => achInfoModal.classList.add('hidden');

    // --- Полное удаление всех данных ---
    const wipeFlow = async () => {
        if (!(await confirmDialog('Удалить ВСЕ данные: аккаунты, пароли, заметки, задачи, бэкапы? Действие НЕОБРАТИМО.'))) return;
        if (!(await confirmDialog('Точно удалить? Программа станет полностью чистой.'))) return;
        await window.electronAPI.wipeAll();
        location.reload();
    };
    const wipeProfile = document.getElementById('wipeAllBtn');
    const wipeSettings = document.getElementById('wipeAllBtnSettings');
    if (wipeProfile) wipeProfile.onclick = wipeFlow;
    if (wipeSettings) wipeSettings.onclick = wipeFlow;    // --- ЦВЕТ ТИТУЛА (VIP, 150+) ---
    const titleColorPicker = document.getElementById('titleColorPicker') as HTMLInputElement;
    const titleColorPreview = document.getElementById('titleColorPreview')!;
    const saveTitleColorBtn = document.getElementById('saveTitleColorBtn')!;
    titleColorPicker.addEventListener('input', () => {
        titleColorPreview.style.color = titleColorPicker.value;
    });
    saveTitleColorBtn.onclick = async () => {
        const p = await window.electronAPI.getProfile();
        if (!p) return;
        const login = (p.plate.login || p.login || '');
        localStorage.setItem('monolith_titleColor_' + login, titleColorPicker.value);
        document.getElementById('profileRank')!.style.color = titleColorPicker.value;
        const pl = document.getElementById('plateLevel');
        if (pl) pl.style.color = titleColorPicker.value;
        showToast('Цвет титула сохранён ✅');
    };

    // --- ПРОМОКОД ---
    const promoInput = document.getElementById('promoInput') as HTMLInputElement;
    const promoApplyBtn = document.getElementById('promoApplyBtn')!;
    promoApplyBtn.onclick = async () => {
        const code = promoInput.value.trim();
        if (!code) { showToast('Введите промокод', true); return; }
        const res = await window.electronAPI.redeemPromo(code);
        if (res && res.ok) {
            showToast(res.message || 'Промокод активирован ✅');
            promoInput.value = '';
            if (res.unlocked && res.unlocked.length) handleUnlocked(res);
        }
        else showToast((res && res.message) || 'Неизвестный промокод', true);
    };

    return { initAuth };
}