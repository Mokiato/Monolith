import { showToast, confirmDialog } from '../ui';
import { escapeHtml } from '../escape';

export interface CityDeps {
    track: (event: string, payload?: string) => void;
}

interface CityState {
    isUnlocked: boolean;
    buildings: any[];
    districts: { id: number; buildings: number; level: number }[];
    activeTimer: {
        districtId: number;
        focusTask: string;
        startTime: number;
        duration: number;
        endTime: number;
    } | null;
    nextDistrictIndex: number;
    totalBuildings: number;
    cityExp: number;
    lastHourlyExpTime: number;
}

const DISTRICT_NAMES = [
    'Жилой район',
    'Коммерческий район',
    'Промышленный район',
    'Научный район',
    'Деловой район',
    'Развлекательный район',
    'Порт',
    'Аэропорт',
    'Заповедник',
    'Дипломатический район'
];

const DISTRICT_REQUIREMENTS = [
    { level: 10, buildings: 0 },
    { level: 15, buildings: 15 },
    { level: 20, buildings: 20 },
    { level: 25, buildings: 25 },
    { level: 30, buildings: 30 },
    { level: 35, buildings: 35 },
    { level: 40, buildings: 40 },
    { level: 45, buildings: 45 },
    { level: 50, buildings: 50 },
    { level: 80, buildings: 80 }
];

const CITY_LEVELS = [
    { buildings: 1, name: 'Кордон' },
    { buildings: 10, name: 'Починок' },
    { buildings: 30, name: 'Выселок' },
    { buildings: 50, name: 'Полустанок' },
    { buildings: 70, name: 'Деревня' },
    { buildings: 80, name: 'Село' },
    { buildings: 100, name: 'Посёлок' },
    { buildings: 150, name: 'Большой посёлок' },
    { buildings: 200, name: 'Посёлок городского типа' },
    { buildings: 250, name: 'Малый город' },
    { buildings: 300, name: 'Средний город' },
    { buildings: 350, name: 'Крупный город' },
    { buildings: 400, name: 'Город-миллионник' },
    { buildings: 500, name: 'Мегаполис' },
    { buildings: 600, name: 'Столица' },
    { buildings: 700, name: 'Культурная столица' },
    { buildings: 800, name: 'Свободный город' },
    { buildings: 900, name: 'Ганза' },
    { buildings: 1000, name: 'Индустриальный гигант' },
    { buildings: 1250, name: 'Имперский город' },
    { buildings: 1500, name: 'Технополис' },
    { buildings: 2000, name: 'Город-мечта' },
    { buildings: 5000, name: 'Некрополь' },
    { buildings: 7500, name: 'Цитадель' },
    { buildings: 10000, name: 'Асгард' }
];
const BUILDING_NAMES: Record<number, Record<string, string>> = {
    0: { small: 'Домик', medium: 'Таунхаус', large: 'Жилой комплекс', huge: 'Небоскрёб «Уют»' },
    1: { small: 'Лавка', medium: 'Универмаг', large: 'Торговый центр', huge: '«Торговый терминал»' },
    2: { small: 'Кузница', medium: 'Фабрика', large: 'Завод «Молот»', huge: '«Индустриальный комплекс»' },
    3: { small: 'Лаборатория', medium: 'НИИ', large: 'Технопарк', huge: '«Квантовый центр»' },
    4: { small: 'Офис', medium: 'Бизнес-центр', large: 'Штаб-квартира', huge: '«Городская биржа»' },
    5: { small: 'Кинотеатр', medium: 'Аквапарк', large: 'Парк аттракционов', huge: 'Стадион «Гром»' },
    6: { small: 'Пирс', medium: 'Пакгауз', large: 'Морской вокзал', huge: 'Порт «Золотой якорь»' },
    7: { small: 'Взлётная полоса', medium: 'Ангар', large: 'Пассажирский терминал', huge: 'Грузовой терминал' },
    8: { small: 'Беседка', medium: 'Вольер', large: 'Ботанический сад', huge: '«Зелёный заповедник»' },
    9: { small: 'Консульство', medium: 'Посольство', large: 'Дворец приёмов', huge: '«Министерство»' }
};

function getBuildingName(districtId: number, size: string): string {
    const d = BUILDING_NAMES[districtId];
    return (d && d[size]) || 'Здание';
}

const DISTRICT_ICONS = ['🏘️', '🏬', '🏭', '🔬', '', '🎠', '⚓', '✈️', '🌿', '🏛️'];

const BUILDING_EMOJI: Record<number, Record<string, string>> = {
    0: { small: '🏠', medium: '🏘️', large: '🏢', huge: '🏙️' },
    1: { small: '🏪', medium: '🏬', large: '🛍️', huge: '🌆' },
    2: { small: '🚧', medium: '🏗️', large: '🔩', huge: '⚙️' },
    3: { small: '🔬', medium: '🧪', large: '⚗️', huge: '🧬' },
    4: { small: '💼', medium: '🏢', large: '🏦', huge: '🌐' },
    5: { small: '🎬', medium: '🏊', large: '🎢', huge: '🏟️' },
    6: { small: '🛶', medium: '📦', large: '🚢', huge: '⚓' },
    7: { small: '🛩️', medium: '🛠️', large: '🛫', huge: '🚀' },
    8: { small: '⛺', medium: '🦁', large: '🌺', huge: '🌳' },
    9: { small: '🏡', medium: '🏛️', large: '🏰', huge: '🌍' }
};

const DISTRICT_UPGRADE_THRESHOLDS = [10, 25, 40, 60, 80, 100, 150, 200, 250, 300];

const STAGE_COLORS = ['#555555', '#7a5c2e', '#8a6d1f', '#9c7c1c', '#b08d1e', '#c9a227', '#e0b62f', '#f1c40f', '#ffd75e', '#ffe89a', '#fff7d6'];

const STAGE_DECOR = ['🌱', '🌲', '🛤️', '🏠', '🚗', '', '🌳', '🛣️', '🏬', '🌆'];

export function initCity(deps: CityDeps) {
    const { track } = deps;
    
    let cityState: CityState | null = null;
    let timerInterval: ReturnType<typeof setInterval> | null = null;
    let hourlyInterval: ReturnType<typeof setInterval> | null = null;
    let timerWindow: HTMLElement | null = null;
    let timerBackdrop: HTMLElement | null = null;
    
    async function loadCity() {
        if (!window.electronAPI || !window.electronAPI.getCity) return;
        cityState = await window.electronAPI.getCity();
        // Восстановить окно таймера, если он был активен
        if (cityState && cityState.activeTimer) {
            const { districtId, duration, endTime, focusTask } = cityState.activeTimer;
            const remaining = endTime - Date.now();
            if (remaining > 0) {
                const minutes = Math.floor(duration / 60000);
                const size = getBuildingSize(minutes);
                showTimerWindow(minutes, districtId, size, focusTask);
                startTimerCheck();
            }
        }
        return cityState;
    }
    
    function isDistrictOpen(districtId: number): boolean {
        if (!cityState) return false;
        const req = DISTRICT_REQUIREMENTS[districtId];
        const level = getCurrentLevel();
        return level >= req.level && cityState.totalBuildings >= req.buildings;
    }
    
    function getCurrentLevel(): number {
        // Читаем из стора, а не из DOM — иначе уровень неверный, пока
        // плашка не отрисована, и ломается, если DOM перерисовали.
        const w = window as any;
        const plate = w.store && w.store.get ? w.store.get()?.plate : null;
        if (plate && typeof plate.level === 'number') return plate.level;
        const el = document.getElementById('plateLevel');
        return el ? parseInt(el.textContent || '1', 10) : 1;
    }
    
    function getOpenDistricts(): number[] {
        if (!cityState) return [];
        return cityState.districts
            .map((d, i) => i)
            .filter(i => isDistrictOpen(i));
    }
    
    function getNextDistrict(): number | null {
        const openDistricts = getOpenDistricts();
        if (openDistricts.length === 0) return null;
        return openDistricts[cityState!.nextDistrictIndex % openDistricts.length];
    }
    
    function getBuildingSize(minutes: number): 'small' | 'medium' | 'large' | 'huge' {
        if (minutes < 60) return 'small';
        if (minutes < 180) return 'medium';
        if (minutes < 300) return 'large';
        return 'huge';
    }
    
    function getCityLevel(): { level: number; name: string } {
        if (!cityState) return { level: 0, name: 'Не открыт' };
        let current = CITY_LEVELS[0];
        for (const lvl of CITY_LEVELS) {
            if (cityState.totalBuildings >= lvl.buildings) {
                current = lvl;
            } else {
                break;
            }
        }
        const levelIndex = CITY_LEVELS.indexOf(current);
        return { level: levelIndex + 1, name: current.name };
    }
    
    async function startBuilding(minutes: number, focusTask: string = '') {
        if (!cityState || cityState.activeTimer) {
            showToast('Уже идёт стройка', true);
            return;
        }
        
        const districtId = getNextDistrict();
        if (districtId === null) {
            showToast('Нет доступных районов', true);
            return;
        }
        
        const size = getBuildingSize(minutes);
        await window.electronAPI.startCityTimer({ minutes, districtId, focusTask });
        
        cityState.activeTimer = {
            districtId,
            focusTask,
            startTime: Date.now(),
            duration: minutes * 60 * 1000,
            endTime: Date.now() + minutes * 60 * 1000
        };
        
        showTimerWindow(minutes, districtId, size, focusTask);
        startTimerCheck();
        
        showToast(`Фокусировка началась: ${DISTRICT_NAMES[districtId]}`, false);
    }
    
    async function cancelBuilding() {
        if (!cityState || !cityState.activeTimer) return;

        const res = await window.electronAPI.cancelCityTimer();
        cityState.activeTimer = null;
        hideTimerWindow();

        showToast('Стройка отменена', true);
        handleCityResult(res);
    }

    async function requestCancelBuilding() {
        if (!cityState || !cityState.activeTimer) return;
        const ok = await confirmDialog('Отменить стройку? Здание не достроится.');
        if (!ok) return;
        await cancelBuilding();
    }
    
    async function completeBuilding() {
        if (!cityState || !cityState.activeTimer) return;

        const { districtId, duration } = cityState.activeTimer;
        const minutes = Math.floor(duration / 60000);
        const size = getBuildingSize(minutes);

        const prevOpenCount = getOpenDistricts().length;
        const prevCityLevel = getCityLevel().level;

        const res = await window.electronAPI.completeCityTimer({ size });
        cityState.activeTimer = null;
        hideTimerWindow();

        await loadCity();
        const cityModalEl = document.getElementById('cityModal');
        if (cityModalEl && !cityModalEl.classList.contains('hidden')) renderCityMap();

        showToast(`🏗 Построено: ${getBuildingName(districtId, size)}!`, false);
        if (res && (res as any).bonus) showToast(`⚡ +${(res as any).bonus} XP за завершённый таймер`, false);

        const newOpen = getOpenDistricts();
        if (newOpen.length > prevOpenCount) {
            newOpen.slice(prevOpenCount).forEach(i => showToast(`🎉 Открыт район: ${DISTRICT_NAMES[i]}!`, false));
        }
        const newCityLevel = getCityLevel();
        if (newCityLevel.level > prevCityLevel) {
            showToast(`🏙 Новый уровень города: «${newCityLevel.name}»!`, false);
        }

        handleCityResult(res);
    }
    
    function showTimerWindow(minutes: number, districtId: number, size: string, focusTask: string = '') {
        if (timerWindow) timerWindow.remove();
        if (timerBackdrop) timerBackdrop.remove();

        timerBackdrop = document.createElement('div');
        timerBackdrop.className = 'city-timer-backdrop';
        document.body.appendChild(timerBackdrop);

        timerWindow = document.createElement('div');
        timerWindow.className = 'city-timer-window';
        const focusHtml = focusTask 
            ? `<div class="city-timer-focus">${escapeHtml(focusTask)}</div><div class="city-timer-label">, а в это время строится</div>` 
            : '';        timerWindow.innerHTML = `
            <div class="city-timer-header">
                <h3>🎯 Фокусировка</h3>
                <button class="city-timer-close" title="Отменить стройку">✕</button>
            </div>
            <div class="city-timer-body">
                <div class="city-timer-emoji">🏗️</div>
                ${focusHtml}
                <div class="city-timer-district">${getBuildingName(districtId, size)}</div>
                <div class="city-timer-countdown" id="cityTimerCountdown">--:--:--</div>
            </div>
        `;
        document.body.appendChild(timerWindow);
        makeTimerWindowDraggable(timerWindow);

        const closeBtn = timerWindow.querySelector('.city-timer-close');
        closeBtn?.addEventListener('click', requestCancelBuilding);

        updateTimerCountdown();
    }

    function makeTimerWindowDraggable(win: HTMLElement) {
        let drag: { sx: number; sy: number; ox: number; oy: number } | null = null;
        win.addEventListener('mousedown', (e) => {
            if ((e.target as HTMLElement).closest('button')) return;
            e.preventDefault();
            const r = win.getBoundingClientRect();
            win.style.left = r.left + 'px';
            win.style.top = r.top + 'px';
            win.style.transform = 'none';
            drag = { sx: e.clientX, sy: e.clientY, ox: r.left, oy: r.top };
        });
        document.addEventListener('mousemove', (e) => {
            if (!drag) return;
            win.style.left = (drag.ox + (e.clientX - drag.sx)) + 'px';
            win.style.top = (drag.oy + (e.clientY - drag.sy)) + 'px';
        });
        document.addEventListener('mouseup', () => { drag = null; });
    }
    
    function hideTimerWindow() {
        if (timerWindow) {
            timerWindow.remove();
            timerWindow = null;
        }
        if (timerBackdrop) {
            timerBackdrop.remove();
            timerBackdrop = null;
        }
        if (timerInterval) {
            clearInterval(timerInterval);
            timerInterval = null;
        }
    }
    
    function getBuildingSizeLabel(size: string): string {
        const labels: Record<string, string> = {
            'small': 'Маленькое',
            'medium': 'Среднее',
            'large': 'Большое',
            'huge': 'Огромное'
        };
        return labels[size] || size;
    }
    
    function updateTimerCountdown() {
        if (!cityState || !cityState.activeTimer) return;
        
        const countdownEl = document.getElementById('cityTimerCountdown');
        if (!countdownEl) return;
        
        const remaining = cityState.activeTimer.endTime - Date.now();
        
        if (remaining <= 0) {
            completeBuilding();
            return;
        }
        
        const hours = Math.floor(remaining / 3600000);
        const minutes = Math.floor((remaining % 3600000) / 60000);
        const seconds = Math.floor((remaining % 60000) / 1000);
        
        countdownEl.textContent = `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
    }
    
    function startTimerCheck() {
        if (timerInterval) clearInterval(timerInterval);
        timerInterval = setInterval(updateTimerCountdown, 1000);
    }
    
    function startHourlyBonus() {
        if (hourlyInterval) clearInterval(hourlyInterval);
        
        hourlyInterval = setInterval(async () => {
            if (!cityState || !cityState.isUnlocked) return;
            if (document.hidden) return;
            
            const now = Date.now();
            const lastTime = cityState.lastHourlyExpTime || 0;
            const hourPassed = now - lastTime >= 3600000;
            
            if (!hourPassed) return;
            
            const bonusExp = getHourlyBonus();
            
            if (bonusExp > 0) {
                cityState.cityExp += bonusExp;
                cityState.lastHourlyExpTime = now;
                const res = await window.electronAPI.saveCity(cityState);
                showToast(`⚡ +${bonusExp} XP за город`, false);
                handleCityResult(res);
            }
        }, 60000); // Проверка каждую минуту
    }
    
    function getState() {
        return cityState;
    }
    
    function getDistrictName(id: number): string {
        return DISTRICT_NAMES[id] || `Район ${id}`;
    }
    
    function getCityLevelInfo() {
        return getCityLevel();
    }
        function getDistrictLevel(b: number): number {
        let lvl = 0;
        for (const t of DISTRICT_UPGRADE_THRESHOLDS) { if (b >= t) lvl++; else break; }
        return lvl;
    }

    function getHourlyBonus(): number {
        const open = getOpenDistricts();
        const hasDiplomatic = open.includes(9);
        return open.filter(i => i !== 9).length * 10 + (hasDiplomatic ? 50 : 0);
    }

    function openCityModal() {
        const modal = document.getElementById('cityModal');
        if (!modal) return;
        renderCityMap();
        modal.classList.remove('hidden');
    }

    function renderCityMap() {
        if (!cityState) return;
        const title = document.getElementById('cityModalTitle');
        const stats = document.getElementById('cityStats');
        const map = document.getElementById('cityMap');
        if (!title || !stats || !map) return;

        const lvlInfo = getCityLevel();
        title.textContent = `🏙 Мой город — ${lvlInfo.name}`;

        const abandoned = (cityState as any).abandoned || 0;
        let curTh = CITY_LEVELS[0];
        for (const l of CITY_LEVELS) { if (cityState.totalBuildings >= l.buildings) curTh = l; else break; }
        const nextTh = CITY_LEVELS.find(l => l.buildings > cityState!.totalBuildings) || null;
        const pct = nextTh ? Math.min(100, Math.round(((cityState.totalBuildings - curTh.buildings) / (nextTh.buildings - curTh.buildings)) * 100)) : 100;
        const progressHtml = nextTh
            ? `<div class="city-progress-wrap"><div class="city-progress-label">До «${nextTh.name}»: ${cityState.totalBuildings}/${nextTh.buildings} зданий</div><div class="city-progress-bar"><div class="city-progress-fill" style="width:${pct}%"></div></div></div>`
            : `<div class="city-progress-wrap"><div class="city-progress-label">🏆 Максимальный уровень города: Асгард!</div></div>`;

        stats.innerHTML = `
            <span>🏛 Уровень города: <b>${lvlInfo.level}</b> «${lvlInfo.name}»</span>
            <span>🏗 Зданий: <b>${cityState.totalBuildings}</b></span>
            <span>🚧 Заброшек: <b>${abandoned}</b></span>
            <span>⚡ Бонус: <b>+${getHourlyBonus()} XP/час</b></span>
            ${progressHtml}
        `;

        map.innerHTML = '';
        cityState.districts.forEach((d, i) => {
            const open = isDistrictOpen(i);
            const stage = getDistrictLevel(d.buildings);
            const req = DISTRICT_REQUIREMENTS[i];
            const levelOk = getCurrentLevel() >= req.level;
            const bOk = cityState!.totalBuildings >= req.buildings;
            const inProgress = cityState!.activeTimer && cityState!.activeTimer.districtId === i ? ' <span class="city-crane">🏗️</span>' : '';

            const bList = (cityState!.buildings || [])
                .filter((b: any) => b.districtId === i)
                .slice(-12)
                .map((b: any) => `<span class="city-bld city-bld-${b.size}">${(BUILDING_EMOJI[i] || {})[b.size] || '🏠'}</span>`)
                .join('');

            const card = document.createElement('div');
            card.className = 'city-district' + (open ? '' : ' locked');
            card.style.borderColor = open ? STAGE_COLORS[stage] : 'var(--border-color)';
            if (open && stage > 0) {
                card.style.background = `linear-gradient(180deg, rgba(241,196,15,${(stage * 0.03).toFixed(3)}), rgba(241,196,15,0.02))`;
            }
            const decor = open ? STAGE_DECOR.slice(0, stage).join(' ') : '';
            card.innerHTML = `
                <div class="city-district-head">${DISTRICT_ICONS[i]} ${DISTRICT_NAMES[i]}${inProgress}</div>
                <div class="city-district-sub">${open ? `Улучшение ${stage}/10 · Зданий: ${d.buildings}` : `🔒 Уровень ${req.level}${levelOk ? ' ✅' : ''} · Здания ${Math.min(cityState!.totalBuildings, req.buildings)}/${req.buildings}${bOk ? ' ✅' : ''}`}</div>
                <div class="city-district-buildings">${open && bList ? bList : '—'}</div>
                ${decor ? `<div class="city-district-decor">${decor}</div>` : ''}
            `;            map.appendChild(card);
        });
    }
        function handleCityResult(res: any) {
        if (!res) return;
        const w = window as any;
        if (res.plate && w.updatePlate) w.updatePlate(res.plate);
        if (res.unlocked && res.unlocked.length && w.handleUnlocked) w.handleUnlocked(res);
    }

    return {
        loadCity,
        startBuilding,
        cancelBuilding,
        getState,
        getDistrictName,
        isDistrictOpen,
        getOpenDistricts,
        getCityLevelInfo,
        startHourlyBonus,
        openCityModal,
        renderCityMap
    };
}