import { levelColor } from './utils';
import { DEFAULT_AVATAR } from './constants';

export interface PlateData {
    nick: string;
    login: string;
    avatar: string | null;
    level: number;
    rank: string;
    xp: number;
    prevXp: number;
    nextXp: number;
}

export interface AchievementToast {
    icon?: string;
    name: string;
    exp: number;
}

export interface UnlockedResult {
    unlocked?: AchievementToast[];
    leveledUp?: boolean;
    plate?: PlateData;
}

export interface PromptField {
    id: string;
    label: string;
    value?: string;
    placeholder?: string;
    type?: string;
}

// DOM-ссылки (инициализируются один раз при старте)
let promptModal: HTMLElement;
let promptModalTitle: HTMLElement;
let promptModalFields: HTMLElement;
let promptOkBtn: HTMLButtonElement;
let promptCancelBtn: HTMLButtonElement;

let promptResolve: ((value: Record<string, string> | null) => void) | null = null;
let toastStack: HTMLElement | null = null;

function getStack(): HTMLElement {
    if (!toastStack) {
        toastStack = document.createElement('div');
        toastStack.id = 'toastStack';
        document.body.appendChild(toastStack);
    }
    return toastStack;
}

export function showToast(m: string, err: boolean = false): void {
    const t = document.createElement('div');
    t.className = 'ach-toast';
    t.style.borderColor = err ? 'var(--danger-color)' : 'var(--accent-color)';
    const icon = document.createElement('span');
    icon.className = 'ach-toast-icon';
    icon.textContent = err ? '⚠️' : '✅';
    const body = document.createElement('span');
    body.className = 'ach-toast-body';
    const name = document.createElement('span');
    name.className = 'ach-toast-name';
    name.textContent = m; // ← textContent вместо innerHTML
    body.appendChild(name);
    t.appendChild(icon);
    t.appendChild(body);
    getStack().appendChild(t);
    setTimeout(() => t.classList.add('show'), 10);
    setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 300); }, 2500);
}

export function showAchievementToast(a: AchievementToast): void {
    const t = document.createElement('div');
    t.className = 'ach-toast';
    const icon = document.createElement('span');
    icon.className = 'ach-toast-icon';
    icon.textContent = a.icon || '🏆';
    const body = document.createElement('span');
    body.className = 'ach-toast-body';
    const name = document.createElement('span');
    name.className = 'ach-toast-name';
    name.textContent = a.name;
    const exp = document.createElement('span');
    exp.className = 'ach-toast-exp';
    exp.textContent = '+' + a.exp + ' XP';
    body.appendChild(name);
    body.appendChild(exp);
    t.appendChild(icon);
    t.appendChild(body);
    getStack().appendChild(t);
    setTimeout(() => t.classList.add('show'), 10);
    setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 300); }, 3500);
}

export function showLevelUpFx(p: PlateData): void {
    const l = document.getElementById('plateLevel')!;
    l.classList.remove('pulse');
    void l.offsetWidth;
    l.classList.add('pulse');
    const f = document.createElement('span');
    f.className = 'level-flame';
    f.textContent = '🔥';
    document.getElementById('userPlate')!.appendChild(f);
    setTimeout(() => f.remove(), 1200);
    showToast('⬆️ Новый уровень: ' + p.level + ' · ' + p.rank);
}

export function updatePlate(p: PlateData | null): void {
    if (!p) return;
    const c = levelColor(p.level);
    document.getElementById('userPlate')!.classList.remove('hidden');
    (document.getElementById('plateAvatar') as HTMLImageElement).src = p.avatar || DEFAULT_AVATAR;
    document.getElementById('plateNick')!.textContent = p.nick;
    const l = document.getElementById('plateLevel')!;
    l.textContent = String(p.level);
    l.style.background = c;
    const s = Math.max(1, p.nextXp - p.prevXp);
    const f = document.getElementById('plateBarFill') as HTMLElement;
    f.style.width = Math.min(100, ((p.xp - p.prevXp) / s) * 100) + '%';
    f.style.background = c;
}

export function handleUnlocked(res: UnlockedResult | null): void {
    if (!res) return;
    (res.unlocked || []).forEach(showAchievementToast);
    if (res.leveledUp && res.plate) showLevelUpFx(res.plate);
    if (res.plate) updatePlate(res.plate);
}

export function promptDialog(title: string, fields: PromptField[], okText: string = 'OK'): Promise<Record<string, string> | null> {
    if (!promptModal) return Promise.resolve(null);
    return new Promise(res => {
        promptResolve = res;
        promptModalTitle.textContent = title;
        promptOkBtn.textContent = okText;
        promptModalFields.innerHTML = '';
        (fields || []).forEach(f => {
            const g = document.createElement('div');
            g.className = 'form-group';
            const label = document.createElement('label');
            label.textContent = f.label;
            g.appendChild(label);
            const i = document.createElement('input');
            i.type = f.type || 'text';
            i.value = f.value || '';
            i.placeholder = f.placeholder || '';
            i.dataset.field = f.id;
            g.appendChild(i);
            promptModalFields.appendChild(g);
        });
        promptModal.classList.remove('hidden');
        const first = promptModalFields.querySelector('input') as HTMLInputElement | null;
        if (first) setTimeout(() => first.focus(), 50);
    });
}

export function finishPrompt(v: Record<string, string> | null): void {
    promptModal.classList.add('hidden');
    if (promptResolve) {
        const r = promptResolve;
        promptResolve = null;
        r(v);
    }
}

export function confirmDialog(m: string): Promise<boolean> {
    return promptDialog(m, [], 'Да').then(r => r !== null);
}

(function initUI() {
    const pm = document.getElementById('promptModal');
    if (!pm) return;
    promptModal = pm;
    promptModalTitle = document.getElementById('promptModalTitle')!;
    promptModalFields = document.getElementById('promptModalFields')!;
    promptOkBtn = document.getElementById('promptOkBtn') as HTMLButtonElement;
    promptCancelBtn = document.getElementById('promptCancelBtn') as HTMLButtonElement;
    const closePromptModal = document.querySelector('.close-prompt-modal') as HTMLElement;

    promptOkBtn.onclick = () => {
        const v: Record<string, string> = {};
        promptModalFields.querySelectorAll('input').forEach(i => {
            v[(i as HTMLInputElement).dataset.field!] = (i as HTMLInputElement).value.trim();
        });
        finishPrompt(v);
    };
    promptCancelBtn.onclick = () => finishPrompt(null);
    closePromptModal.onclick = () => finishPrompt(null);
    promptModalFields.addEventListener('keydown', (e: Event) => {
        const ke = e as KeyboardEvent;
        if (ke.key === 'Enter') { e.preventDefault(); promptOkBtn.click(); }
        if (ke.key === 'Escape') finishPrompt(null);
    });
})();