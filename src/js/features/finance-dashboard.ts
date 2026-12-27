import { FinanceApi } from './finance-api';
import { escapeHtml, escapeAttr } from '../escape';
import type { FinanceOverview, FinanceRecurring, FinanceGoal, FinanceDebt, FinanceBudget } from '../types';

export function initFinanceDashboard() {
        // ЗАЩИТА ОТ ПОВТОРНОГО ЗАПУСКА
    if ((window as any).__finDashboardInit) return;
    (window as any).__finDashboardInit = true;

    // --- ПЕРЕМЕННЫЕ ---
    let currentPeriod: 'month' | 'year' = 'month';
    let currentDate = new Date();
    let currentOpType: 'expense' | 'income' = 'expense';
    let allCategories: any[] = []; 
    let selectedCategoryId: number | null = null;

    // Кастомное окно ввода (замена заблокированному prompt)
    function customPrompt(title: string, fields: { id: string, label: string, type?: string }[]): Promise<Record<string, string> | null> {
        return new Promise((resolve) => {
            // Удаляем старые окна, если они есть, чтобы не было наложения
            document.querySelectorAll('.custom-prompt-modal').forEach(m => m.remove());

            const modal = document.createElement('div');
            modal.className = 'modal custom-prompt-modal'; // Добавили класс
            modal.style.zIndex = '9999';
            modal.innerHTML = `
                <div class="modal-content" style="max-width: 400px;">
                    <h3 style="margin-bottom: 20px;">${title}</h3>
                    <form id="customPromptForm">
                        ${fields.map(f => `
                            <div class="form-group" style="margin-bottom: 15px;">
                                <label style="display: block; margin-bottom: 5px; color: var(--text-muted);">${f.label}</label>
                                <input type="${f.type || 'text'}" id="cp_${f.id}" required class="fin-input-date" style="width: 100%; padding: 10px;">
                            </div>
                        `).join('')}
                        <div style="display: flex; gap: 10px; justify-content: flex-end; margin-top: 25px;">
                            <button type="button" class="btn-secondary" id="cpCancel">Отмена</button>
                            <button type="submit" class="btn-primary">Сохранить</button>
                        </div>
                    </form>
                </div>
            `;
            document.body.appendChild(modal);

            const form = modal.querySelector('#customPromptForm') as HTMLFormElement;
            const cancel = modal.querySelector('#cpCancel') as HTMLButtonElement;

            form.onsubmit = (e) => {
                e.preventDefault();
                const result: Record<string, string> = {};
                fields.forEach(f => {
                    result[f.id] = (modal.querySelector(`#cp_${f.id}`) as HTMLInputElement).value;
                });
                document.body.removeChild(modal);
                resolve(result);
            };

            cancel.onclick = () => {
                document.body.removeChild(modal);
                resolve(null);
            };
        });
    }

    // Переключение вкладок
        // Переключение вкладок
    document.querySelectorAll('.fin-top-tab').forEach(tab => {
        tab.addEventListener('click', (e) => {
            const target = e.currentTarget as HTMLElement;
            const tabId = target.dataset.ftab;
            
            // Активная кнопка
            document.querySelectorAll('.fin-top-tab').forEach(t => t.classList.remove('active'));
            target.classList.add('active');
            
            // Показ нужного контента
            document.querySelectorAll('.fin-tab-content').forEach(c => c.classList.add('hidden'));
            const activeTab = document.getElementById(`finTab${tabId!.charAt(0).toUpperCase() + tabId!.slice(1)}`);
            
            if (activeTab) {
                activeTab.classList.remove('hidden');
                console.log(`Открыта вкладка: ${tabId}`);
            } else {
                console.error(`Не найден контейнер для вкладки: finTab${tabId!.charAt(0).toUpperCase() + tabId!.slice(1)}`);
            }
            
            // Вызов рендера
            if (tabId === 'settings') {
                console.log('Рендерим Настройки. Категорий в памяти:', allCategories.length);
                renderSettings();
            }
            if (tabId === 'budget') {
                console.log('Рендерим Бюджет');
                renderBudgetTab();
            }
            if (tabId === 'operations') {
                console.log('Рендерим Операции. Транзакций в памяти:', (window as any).__finLastTxs?.length || 0);
                renderOperationsList();
            }
        });
    });

    // Функция поиска цвета родительской категории
    function getCategoryColor(catId: string | number | null): string {
        if (!catId) return '#8e8e93';
        let cat = allCategories.find(c => String(c.id) === String(catId));
        if (!cat) return '#8e8e93';
        
        // Идем вверх по дереву, пока не найдем корневую
        while (cat.parent_id) {
            const parent = allCategories.find(c => String(c.id) === String(cat.parent_id));
            if (!parent) break;
            cat = parent;
        }
        return cat.color || '#3b82f6';
    }

        // Безопасное извлечение массива из ответа БД
    function extractArray(data: any): any[] {
        if (Array.isArray(data)) return data;
        if (!data) return [];
        if (Array.isArray(data.items)) return data.items;
        if (Array.isArray(data.budgets)) return data.budgets;
        if (Array.isArray(data.data)) return data.data;
        if (Array.isArray(data.list)) return data.list;
        return []; // Если ничего не нашли, возвращаем пустой массив
    }

    // --- DOM ЭЛЕМЕНТЫ ---
    const financeRoot = document.getElementById('financeDashboard');
    if (!financeRoot) {
        console.warn('Дашборд финансов не найден в HTML, пропускаем инициализацию');
        return;
    }

    const titleEl = document.getElementById('finPeriodTitle') as HTMLElement;
    const heroCard = document.getElementById('financeHeroCard') as HTMLElement;
    const categoriesContainer = document.getElementById('opCategoriesContainer') as HTMLElement;
    const periodBtns = document.querySelectorAll('.period-btn');
    const opBtns = document.querySelectorAll('.fin-op-btn');

    // Оставляем проверку для безопасности
    if (!titleEl || !heroCard || !categoriesContainer) {
        console.error('Не найдены элементы дашборда (проверь ID в index.html)');
        return;
    }

    // Убрали проверку if, так как восклицательные знаки выше сказали TS, что элементы есть

    // --- 1. ПЕРЕКЛЮЧАТЕЛЬ МЕСЯЦ/ГОД ---
    periodBtns.forEach(btn => {
        btn.addEventListener('click', (e) => {
            const target = e.currentTarget as HTMLElement;
            periodBtns.forEach(b => b.classList.remove('active'));
            target.classList.add('active');
            currentPeriod = target.dataset.period as 'month' | 'year';
            updateTitle();
            loadDashboardData();
        });
    });

    document.getElementById('finPrevPeriodBtn')?.addEventListener('click', () => {
        if (currentPeriod === 'month') currentDate.setMonth(currentDate.getMonth() - 1);
        else currentDate.setFullYear(currentDate.getFullYear() - 1);
        updateTitle();
        loadDashboardData();
    });

    document.getElementById('finNextPeriodBtn')?.addEventListener('click', () => {
        if (currentPeriod === 'month') currentDate.setMonth(currentDate.getMonth() + 1);
        else currentDate.setFullYear(currentDate.getFullYear() + 1);
        updateTitle();
        loadDashboardData();
    });

    // --- РЕНДЕР ВКЛАДКИ ОПЕРАЦИИ ---
    async function renderOperationsList() {
        const list = document.getElementById('finOperationsList');
        if (!list) return;
        
        list.innerHTML = '<div class="widget-empty">Загрузка...</div>';

        try {
            const rawTxs = await (FinanceApi as any).listTransactions({ 
                period: currentPeriod,
                date: currentDate.toISOString().split('T')[0] 
            });
            const txs = extractArray(rawTxs);

            if (txs.length === 0) {
                list.innerHTML = `<div class="widget-empty">Нет операций за этот ${currentPeriod === 'month' ? 'месяц' : 'год'}</div>`;
                return;
            }

            list.innerHTML = txs.map((tx: any) => {
                // Ищем категорию, чтобы взять её цвет
                const cat = allCategories.find(c => String(c.id) === String(tx.category_id));
                const color = escapeAttr(cat?.color || '#8e8e93');
                
                const amountClass = tx.type === 'income' ? 'income' : 'expense';
                const sign = tx.type === 'income' ? '+' : '-';
                // В БД комментарий в поле comment
                const title = escapeHtml(tx.comment || cat?.name || 'Операция');
                const dateFormatted = tx.date.split('-').reverse().join('.');
                const accountName = escapeHtml(tx.account_name || 'Счёт');

                return `
                    <div class="fin-op-row">
                        <div class="fin-op-info">
                            <span class="cat-color-dot" style="background: ${color};"></span>
                            <div>
                                <div style="font-weight: 600;">${title}</div>
                                <div style="font-size: 12px; color: var(--text-muted);">${dateFormatted} · ${accountName}</div>
                            </div>
                        </div>
                        <div style="display: flex; align-items: center; gap: 16px;">
                            <div class="fin-op-amount ${amountClass}">
                                ${sign}${(tx.amount_minor / 100).toLocaleString('ru-RU')} ₽
                            </div>
                            <button class="fin-op-del-btn" data-id="${escapeAttr(String(tx.id))}" title="Удалить">✕</button>
                        </div>
                    </div>
                `;
            }).join('');

            list.querySelectorAll('.fin-op-del-btn').forEach(btn => {
                btn.addEventListener('click', async (e) => {
                    if (!confirm('Удалить эту операцию?')) return;
                    const id = (e.currentTarget as HTMLElement).getAttribute('data-id');
                    try {
                        await (FinanceApi as any).deleteTransaction(id);
                        loadDashboardData(); 
                        renderOperationsList();
                    } catch (err) { console.error(err); }
                });
            });

        } catch (e) {
            console.error(e);
            list.innerHTML = '<div class="widget-empty" style="color: red;">Ошибка загрузки</div>';
        }
    }

    // --- РЕНДЕР ВКЛАДКИ НАСТРОЙКИ (КАТЕГОРИИ) ---
    function renderSettings() {
        const list = document.getElementById('finSettingsList');
        if (!list) return;

        // Обработчик создания новой категории
        const form = document.getElementById('finAddCategoryForm') as HTMLFormElement;
        if (form) {
            form.onsubmit = async (e) => {
                e.preventDefault();
                const name = (document.getElementById('finCatName') as HTMLInputElement).value;
                const type = (document.getElementById('finCatType') as HTMLSelectElement).value;
                const color = (document.getElementById('finCatColor') as HTMLInputElement).value;
                
                try {
                    // Генерируем уникальный ID для категории
                    const newCatId = 'cat_' + Date.now();
                    
                    await (FinanceApi as any).createCategory({ 
                        id: newCatId, // <-- Передаем ID!
                        name, 
                        kind: type, 
                        color, 
                        parent_id: null,
                        is_group: false
                    });
                    
                    (document.getElementById('finCatName') as HTMLInputElement).value = '';
                    await loadCategories(); 
                    renderSettings(); 
                } catch (err: any) { 
                    console.error('Ошибка создания категории:', err); 
                    alert('Ошибка БД: ' + (err?.message || JSON.stringify(err)));
                }
            };
        }

        if (allCategories.length === 0) {
            list.innerHTML = '<div class="widget-empty">Нет категорий</div>';
            return;
        }

        const rootCats = allCategories.filter(c => !c.parent_id);
        
        list.innerHTML = rootCats.map(cat => {
            const color = escapeAttr(cat.color || '#8e8e93');
            const children = allCategories.filter(c => String(c.parent_id) === String(cat.id));
            
            let childrenHTML = children.map(child => `
                <div class="fin-cat-setting-row" style="margin-left: 20px; background: var(--bg-card); border: 1px solid var(--border-color);">
                    <div class="fin-cat-setting-left">
                        <span class="cat-color-dot" style="background: ${color};"></span>
                        ${escapeHtml(child.name)}
                    </div>
                    <button class="fin-cat-del-btn" data-id="${escapeAttr(String(child.id))}" title="Удалить">✕</button>
                </div>
            `).join('');

            return `
                <div class="fin-cat-setting-row" style="flex-direction: column; align-items: stretch; gap: 8px; margin-bottom: 8px;">
                    <div style="display: flex; justify-content: space-between; align-items: center;">
                        <div class="fin-cat-setting-left">
                            <span class="cat-color-dot" style="background: ${color};"></span>
                            <strong>${escapeHtml(cat.name)}</strong>
                        </div>
                        <div style="display: flex; align-items: center; gap: 8px;">
                            <span style="font-size: 12px; color: var(--text-muted);">${cat.kind === 'income' ? 'Доход' : 'Расход'}</span>
                            <button class="fin-cat-edit-btn" data-id="${escapeAttr(String(cat.id))}" data-name="${escapeAttr(String(cat.name))}" data-kind="${escapeAttr(String(cat.kind))}" data-color="${escapeAttr(String(cat.color || '#3b82f6'))}" title="Редактировать" style="background:transparent; border:none; cursor:pointer; color:var(--text-muted); font-size:16px;">✏️</button>
                            <button class="fin-cat-del-btn" data-id="${escapeAttr(String(cat.id))}" title="Удалить">✕</button>
                        </div>
                    </div>
                    ${childrenHTML}
                </div>
            `;
        }).join('');

        list.querySelectorAll('.fin-cat-edit-btn').forEach(btn => {
            btn.addEventListener('click', async (e) => {
                const el = e.currentTarget as HTMLElement;
                const id = el.getAttribute('data-id');
                const oldName = el.getAttribute('data-name');
                const oldKind = el.getAttribute('data-kind');
                const oldColor = el.getAttribute('data-color');

                const res = await customPrompt('Редактировать категорию', [
                    { id: 'name', label: 'Название' },
                    { id: 'color', label: 'Цвет (hex)', type: 'color' }
                ]);
                if (!res) return;

                try {
                    await (FinanceApi as any).updateCategory({ id, name: res.name, kind: oldKind, color: res.color });
                    await loadCategories();
                    renderSettings();
                } catch (err) { console.error(err); alert('Ошибка обновления'); }
            });
        });
    }

    // --- РЕНДЕР ВКЛАДКИ БЮДЖЕТ (ЛИМИТЫ) ---
    async function renderBudgetTab() {
        const list = document.getElementById('finBudgetSettingsList');
        if (!list) return;

        list.innerHTML = '<div class="widget-empty">Загрузка бюджетов...</div>';

        try {
            const rawBudgets = await (FinanceApi as any).listBudgets({
                period: currentPeriod,
                date: currentDate.toISOString()
            });
            const budgets = extractArray(rawBudgets);

            const expenseCats = allCategories.filter(c => !c.parent_id && (c.type === 'expense' || c.kind === 'expense'));
            
            if (expenseCats.length === 0) {
                list.innerHTML = '<div class="widget-empty">Сначала создайте категории расходов в Настройках</div>';
                return;
            }

            list.innerHTML = expenseCats.map(cat => {
                const color = escapeAttr(getCategoryColor(cat.id));
                // Ищем существующий бюджет для этой категории
                const existing = budgets.find(b => String(b.category_id) === String(cat.id));
                const limitValue = existing ? (existing.limit_minor / 100) : '';

                return `
                    <div class="fin-prog-item" style="margin-bottom: 16px;">
                        <div class="fin-prog-header" style="margin-bottom: 8px;">
                            <span><span class="cat-color-dot" style="background: ${color}; margin-right: 8px;"></span>${escapeHtml(cat.name)}</span>
                        </div>
                        <div style="display: flex; gap: 10px;">
                            <input type="number" class="budget-input" data-cat-id="${escapeAttr(String(cat.id))}" data-budget-id="${escapeAttr(String(existing?.id || ''))}" placeholder="Лимит (₽)" value="${limitValue}" style="flex: 1; padding: 8px 12px; border-radius: 8px; border: 1px solid var(--border-color); background: var(--bg-hover); color: var(--text-main);">
                            <button class="btn-primary btn-pill save-budget-btn" data-cat-id="${escapeAttr(String(cat.id))}" data-budget-id="${escapeAttr(String(existing?.id || ''))}">Сохранить</button>
                        </div>
                    </div>
                `;
            }).join('');

            // Обработчик сохранения бюджетов
            list.querySelectorAll('.save-budget-btn').forEach(btn => {
                btn.addEventListener('click', async (e) => {
                    const el = e.currentTarget as HTMLElement;
                    const catId = el.getAttribute('data-cat-id');
                    const budgetId = el.getAttribute('data-budget-id');
                    const input = el.previousElementSibling as HTMLInputElement;
                    const amount = parseFloat(input.value);

                    if (isNaN(amount) || amount < 0) return alert('Введите корректную сумму');

                    const limitMinor = Math.round(amount * 100);

                    try {
                        if (budgetId) {
                            await (FinanceApi as any).updateBudget({ id: budgetId, limit_minor: limitMinor });
                        } else {
                            await (FinanceApi as any).createBudget({
                                category_id: catId,
                                limit_minor: limitMinor,
                                period_type: currentPeriod === 'month' ? 'monthly' : 'yearly',
                                period_start: currentDate.toISOString().split('T')[0],
                                period_end: currentDate.toISOString().split('T')[0] // Заглушка, API сам разрулит
                            });
                        }
                        alert('Бюджет сохранен!');
                        loadDashboardData(); // Обновляем главную
                    } catch (err) {
                        console.error(err);
                        alert('Ошибка сохранения бюджета');
                    }
                });
            });

        } catch (e) {
            console.error(e);
            list.innerHTML = '<div class="widget-empty">Ошибка загрузки бюджетов</div>';
        }
    }

    function updateTitle() {
        const options: Intl.DateTimeFormatOptions = currentPeriod === 'month' 
            ? { month: 'long', year: 'numeric' } 
            : { year: 'numeric' };
        titleEl.textContent = currentDate.toLocaleDateString('ru-RU', options);
        titleEl.style.textTransform = 'capitalize';
    }

    // --- 2. ПЕРЕКЛЮЧАТЕЛЬ ДОХОД/ТРАТА ---
    opBtns.forEach(btn => {
        btn.addEventListener('click', (e) => {
            const target = e.currentTarget as HTMLElement;
            opBtns.forEach(b => b.classList.remove('active'));
            target.classList.add('active');
            currentOpType = target.dataset.type as 'expense' | 'income';
            // Сбрасываем выбранную категорию при смене типа
            selectedCategoryId = null;
            categoriesContainer.innerHTML = '';
            document.querySelectorAll('.fin-cat-level').forEach(c => c.remove());
            renderCategoryLevel(null, categoriesContainer);
        });
    });

    // --- 3. ЗАГРУЗКА КАТЕГОРИЙ ---
    async function loadCategories() {
        try {
            const bootstrap = await (FinanceApi as any).getBootstrap();
            
            // 1. Загружаем категории
            const fetchedCats = bootstrap?.categories || [];
            allCategories = Array.isArray(fetchedCats) ? fetchedCats : [];

            // 2. Проверяем счета
            let accounts = bootstrap?.accounts || [];
            if (accounts.length === 0) {
                console.log('Счетов нет. Создаем дефолтный счет "Наличные"...');
                try {
                    // Генерируем уникальный ID для счета
                    const newAccId = 'acc_' + Date.now();
                    await (FinanceApi as any).createAccount({
                        id: newAccId, // <-- Передаем ID!
                        name: 'Наличные',
                        type: 'cash',
                        currency: 'RUB',
                        starting_balance_minor: 0,
                        icon: '💳',
                        color: '#3b82f6'
                    });
                    // Сохраняем ID, чтобы использовать при создании траты
                    (window as any).__defaultAccountId = newAccId;
                } catch (err) {
                    console.error('Не удалось создать счет:', err);
                }
            } else {
                // Если счет уже есть, берем его ID
                (window as any).__defaultAccountId = accounts[0].id;
            }

            // 3. Рендерим форму
            if (categoriesContainer) {
                categoriesContainer.innerHTML = ''; 
                document.querySelectorAll('.fin-cat-level').forEach(c => c.remove());
                renderCategoryLevel(null, categoriesContainer);
            }
        } catch (e) {
            console.error('Ошибка загрузки данных из БД:', e);
        }
    }

    // --- 4. РЕНДЕР КАСКАДА (ПРОДУКТЫ -> МАГНИТ -> КАРТОШКА) ---
    function renderCategoryLevel(parentId: string | null, container: HTMLElement) {
        container.innerHTML = ''; 
        
        // Фильтруем по parent_id и kind (а не type)
        const levelCats = allCategories.filter(c => 
            c.parent_id === parentId && c.kind === currentOpType
        );

        if (levelCats.length === 0) return;

        levelCats.forEach(cat => {
            const btn = document.createElement('button');
            btn.className = 'fin-cat-btn';
            btn.type = 'button';
            
            // Используем цвет из базы
            const color = escapeAttr(cat.color || '#8e8e93');
            
            btn.innerHTML = `<span class="cat-color-dot" style="background: ${color};"></span> ${escapeHtml(cat.name)}`;
            
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                container.querySelectorAll('.fin-cat-btn').forEach(b => b.classList.remove('selected'));
                btn.classList.add('selected');

                const hasChildren = allCategories.some(c => c.parent_id === cat.id);
                
                let nextLevelContainer = container.nextElementSibling as HTMLElement;
                if (!nextLevelContainer || !nextLevelContainer.classList.contains('fin-cat-level')) {
                    nextLevelContainer = document.createElement('div');
                    nextLevelContainer.className = 'fin-categories-container fin-cat-level';
                    nextLevelContainer.style.marginTop = '10px';
                    container.after(nextLevelContainer);
                }

                if (hasChildren) {
                    selectedCategoryId = null; 
                    nextLevelContainer.style.display = 'flex';
                    renderCategoryLevel(cat.id, nextLevelContainer);
                } else {
                    selectedCategoryId = cat.id;
                    if (nextLevelContainer) nextLevelContainer.innerHTML = '';
                }
            });
            
            container.appendChild(btn);
        });
    }

    // --- 5. ОТПРАВКА ФОРМЫ ---
    const form = document.getElementById('quickOpForm') as HTMLFormElement;
    if (form) {
        form.addEventListener('submit', async (e) => {
            e.preventDefault();

            const amountInput = document.getElementById('opAmount') as HTMLInputElement;
            const descInput = document.getElementById('opDesc') as HTMLInputElement;
            const dateInput = document.getElementById('opDate') as HTMLInputElement;

            const amount = parseFloat(amountInput.value);
            
            if (!amount || amount <= 0) return alert('Введите сумму');
            if (!selectedCategoryId) return alert('Выберите категорию до конца!');
            
            // Берем ID счета, который мы сохранили при загрузке
            const accId = (window as any).__defaultAccountId;
            if (!accId) return alert('Ошибка: не найден счет для привязки операции.');

            try {
                await (FinanceApi as any).createTransaction({
                    // 👇 ВОТ ЭТА СТРОКА ГЕНЕРИРУЕТ УНИКАЛЬНЫЙ ID 👇
                    id: 'tx_' + Date.now(), 
                    
                    type: currentOpType,
                    amount_minor: Math.round(amount * 100),
                    currency: 'RUB', // Добавляем валюту, она тоже обязательна в БД
                    comment: descInput.value || '', 
                    date: dateInput.value || new Date().toISOString().split('T')[0],
                    category_id: selectedCategoryId,
                    account_id: accId 
                });

                // Очищаем форму
                amountInput.value = '';
                descInput.value = '';
                selectedCategoryId = null;
                categoriesContainer.innerHTML = '';
                document.querySelectorAll('.fin-cat-level').forEach(c => c.remove());
                renderCategoryLevel(null, categoriesContainer);
                
                loadDashboardData(); // Обновляем графики и баланс
            } catch (err) {
                console.error('Ошибка', err);
                alert('Не удалось сохранить операцию');
            }
        });
    }

    // --- 6. ЗАГРУЗКА ДАННЫХ И ОТРИСОВКА ---
    async function loadDashboardData() {
        try {
            const overview = await (FinanceApi as any).getOverview({ // <-- Сначала получаем данные
                period: currentPeriod,
                date: currentDate.toISOString()
            });
            const special = await (FinanceApi as any).getSpecial();
            const rawBudgets = await (FinanceApi as any).listBudgets({
                period: currentPeriod,
                date: currentDate.toISOString()
            });

            // ТЕПЕРЬ сохраняем транзакции (overview уже существует)
            (window as any).__finLastTxs = overview?.recent_transactions || [];

            // Извлекаем массивы безопасно
            const budgets = extractArray(rawBudgets);
            const recurring = extractArray(special?.recurring);
            const debts = extractArray(special?.debts);
            const goals = extractArray(special?.goals);

            // 4. Отрисовываем всё
            renderHeroCard(overview, { recurring, debts, goals });
            renderRecurring(recurring);
            renderMiniCards(budgets, debts, goals);

        } catch (e) {
            console.error('Ошибка загрузки данных финансов:', e);
        }
    }

    // --- 7. РЕНДЕР ОБЯЗАТЕЛЬНЫХ ПЛАТЕЖЕЙ (Колонка 2) ---
    // --- 7. РЕНДЕР ОБЯЗАТЕЛЬНЫХ ПЛАТЕЖЕЙ (Колонка 2) ---
    function renderRecurring(items: FinanceRecurring[]) {
        const list = document.getElementById('recurringList');
        if (!list) return;

        if (items.length === 0) {
            list.innerHTML = '<div class="widget-empty">Нет обязательных платежей</div>';
            return;
        }

        list.innerHTML = items.map(item => `
            <div class="fin-recurring-item" data-id="${escapeAttr(String(item.id))}">
                <div class="fin-recurring-check" title="Отметить как оплаченное"></div>
                <div class="fin-recurring-info">
                    <span class="fin-recurring-title">${escapeHtml(item.title)}</span>
                    <span class="fin-recurring-cat">${item.type === 'income' ? 'Доход' : 'Расход'}</span>
                </div>
                <div class="fin-recurring-amount">${(item.amount_minor / 100).toLocaleString('ru-RU')} ₽</div>
            </div>
        `).join('');

        // Клик по кружочку — создает реальную транзакцию
        list.querySelectorAll('.fin-recurring-check').forEach(check => {
            check.addEventListener('click', async (e) => {
                const el = e.currentTarget as HTMLElement;
                if (el.classList.contains('paid')) return; // Уже оплачено

                const itemId = el.closest('.fin-recurring-item')?.getAttribute('data-id');
                const item = items.find(i => i.id === itemId);
                if (!item) return;

                el.textContent = '...'; // Индикатор загрузки
                
                try {
                    await (FinanceApi as any).createTransaction({
                        type: item.type,
                        amount_minor: item.amount_minor,
                        description: item.title,
                        date: new Date().toISOString().split('T')[0],
                        category_id: item.category_id,
                        account_id: item.account_id
                    });
                    
                    el.classList.add('paid');
                    el.textContent = '✓';
                    
                    // Перезагружаем дашборд, чтобы баланс и графики обновились
                    loadDashboardData(); 
                } catch (err) {
                    console.error(err);
                    el.textContent = '';
                    alert('Не удалось провести платеж');
                }
            });
        });
    }

    // --- 8. РЕНДЕР БЮДЖЕТОВ, ДОЛГОВ И НАКОПЛЕНИЙ (Колонка 3) ---
    function renderMiniCards(budgets: FinanceBudget[], debts: FinanceDebt[], goals: FinanceGoal[]) {
        // 1. Бюджеты
        const budgetList = document.getElementById('budgetList');
        if (budgetList) {
            if (budgets.length === 0) {
                budgetList.innerHTML = '<div class="widget-empty">Нет бюджетов</div>';
            } else {
                budgetList.innerHTML = budgets.map(b => {
                    const spent = 0; // Заглушка, свяжем с реальными тратами позже
                    const limit = b.limit_minor;
                    const percent = Math.min((spent / limit) * 100, 100);
                    const isDanger = spent > limit;

                    return `
                        <div class="fin-prog-item">
                            <div class="fin-prog-header">
                                <span>Бюджет</span>
                                <span>${(spent / 100).toLocaleString('ru-RU')} / ${(limit / 100).toLocaleString('ru-RU')} ₽</span>
                            </div>
                            <div class="fin-prog-bar"><div class="fin-prog-fill ${isDanger ? 'danger' : ''}" style="width: ${percent}%;"></div></div>
                        </div>
                    `;
                }).join('');
            }
        }

        // 2. Долги
        const debtsList = document.getElementById('debtsList');
        if (debtsList) {
            if (debts.length === 0) {
                debtsList.innerHTML = '<div class="widget-empty">Нет долгов</div>';
            } else {
                debtsList.innerHTML = debts.map(d => {
                    const percent = Math.min((d.paid_minor / d.total_minor) * 100, 100);
                    return `
                        <div class="fin-prog-item">
                            <div class="fin-prog-header">
                                <span>${escapeHtml(d.title)} <button class="fin-add-btn" data-type="debt" data-id="${escapeAttr(String(d.id))}" data-paid="${escapeAttr(String(d.paid_minor))}">+</button></span>
                                <span>${(d.paid_minor / 100).toLocaleString('ru-RU')} / ${(d.total_minor / 100).toLocaleString('ru-RU')} ₽</span>
                            </div>
                            <div class="fin-prog-bar"><div class="fin-prog-fill" style="width: ${percent}%; background: #ff9500;"></div></div>
                        </div>
                    `;
                }).join('');
            }
        }

        // 3. Накопления (Цели)
        const savingsList = document.getElementById('savingsList');
        if (savingsList) {
            if (goals.length === 0) {
                savingsList.innerHTML = '<div class="widget-empty">Нет целей</div>';
            } else {
                savingsList.innerHTML = goals.map(g => {
                    const percent = Math.min((g.saved_minor / g.target_minor) * 100, 100);
                    return `
                        <div class="fin-prog-item">
                            <div class="fin-prog-header">
                                <span>${escapeHtml(g.title)} <button class="fin-add-btn" data-type="goal" data-id="${escapeAttr(String(g.id))}" data-saved="${escapeAttr(String(g.saved_minor))}">+</button></span>
                                <span>${(g.saved_minor / 100).toLocaleString('ru-RU')} / ${(g.target_minor / 100).toLocaleString('ru-RU')} ₽</span>
                            </div>
                            <div class="fin-prog-bar"><div class="fin-prog-fill" style="width: ${percent}%; background: #34c759;"></div></div>
                        </div>
                    `;
                }).join('');
            }
        }

        // 4. Обработчик кнопок "+" (ТОЛЬКО ВНУТРИ карточек долгов и накоплений)
        document.querySelectorAll('#debtsList .fin-add-btn, #savingsList .fin-add-btn').forEach(btn => {
            btn.addEventListener('click', async (e) => {
                e.stopPropagation();
                const el = e.currentTarget as HTMLElement;
                const type = el.getAttribute('data-type');
                const id = el.getAttribute('data-id');
                
                const res = await customPrompt('Пополнение', [
                    { id: 'amount', label: 'Введите сумму (₽)', type: 'number' }
                ]);
                if (!res) return;
                const amount = parseFloat(res.amount);
                if (isNaN(amount) || amount <= 0) return;

                const amountMinor = Math.round(amount * 100);

                try {
                    if (type === 'debt') {
                        const currentPaid = Number(el.getAttribute('data-paid'));
                        await (FinanceApi as any).updateDebt({ id, paid_minor: currentPaid + amountMinor });
                    } else if (type === 'goal') {
                        const currentSaved = Number(el.getAttribute('data-saved'));
                        await (FinanceApi as any).updateGoal({ id, saved_minor: currentSaved + amountMinor });
                    }
                    loadDashboardData(); // Обновляем данные после ввода
                } catch (err) {
                    console.error(err);
                    alert('Ошибка при обновлении');
                }
            });
        });
    }

    function renderHeroCard(overview: FinanceOverview, special: any) {
        if (!overview || overview.ok === false) {
            heroCard.innerHTML = `
                <div style="width: 100%; padding: 40px 20px; text-align: center; color: var(--text-muted);">
                    <div style="font-size: 32px; margin-bottom: 10px;">📊</div>
                    <div style="font-size: 16px; font-weight: 600;">Нет данных для отображения</div>
                    <div style="font-size: 14px; margin-top: 5px;">Добавьте первую операцию, и статистика появится здесь</div>
                </div>
            `;
            return;
        }

        const income = Number(overview.month_income_minor || 0);
        const prevBalance = 0; 
        // Если доходов нет, ставим лимит равным сумме трат, чтобы шкала не ломалась
        const limit = income + prevBalance > 0 ? income + prevBalance : (overview.month_expense_minor || 1);
        
        const expenses = Number(overview.month_expense_minor || 0);
        const isOverLimit = limit > 0 && expenses > limit;

        const balance = Number(overview.total_balance_minor || 0);
        const goalsSum = (special?.goals || []).reduce((acc: number, g: FinanceGoal) => acc + (g.saved_minor || 0), 0);
        const debtsSum = (special?.debts || []).reduce((acc: number, d: FinanceDebt) => acc + (d.paid_minor || 0), 0);
        const totalCapital = balance + goalsSum - debtsSum;

        const topCats = overview.top_categories || [];
        const colors = ['#34c759', '#007aff', '#ff9500', '#ff3b30', '#af52de'];
        
        let segmentsHTML = topCats.map((c: any, i: number) => {
            const width = Math.min((c.sum_minor / limit) * 100, 100); 
            return `<div class="fin-budget-segment" style="width: ${width}%; background: ${colors[i % colors.length]};"></div>`;
        }).join('');

        let legendHTML = topCats.map((c: any, i: number) => {
            let cat = allCategories.find((ac: any) => ac.id === c.category_id);
            let catName = escapeHtml(cat ? cat.name : 'Без категории');
            const catColor = escapeAttr(cat ? getCategoryColor(cat.id) : colors[i % colors.length]);
            
            // Если не нашли, ищем в недавних транзакциях (там точно есть название)
            if (!catName && overview.recent_transactions) {
                const tx = overview.recent_transactions.find((t: any) => t.category_id === c.category_id);
                if (tx) catName = `${escapeHtml(String(tx.category_icon || ''))} ${escapeHtml(String(tx.category_name || ''))}`;
            }

            return `
            <div class="fin-legend-item">
                <span class="fin-legend-dot" style="background: ${catColor};"></span>
                ${catName}
            </div>`;
        }).join('');

        let badgesHTML = '';
        if (special?.recurring) {
            const incomes = special.recurring.filter((r: FinanceRecurring) => r.type === 'income');
            badgesHTML = incomes.map((inc: FinanceRecurring) => `
                <div class="fin-badge">${escapeHtml(inc.title)} +${(inc.amount_minor / 100).toLocaleString('ru-RU')} ₽</div>
            `).join('');
        }

        heroCard.innerHTML = `
            <div class="fin-hero-left">
                <h2>Остаток на счёте</h2>
                <div class="fin-hero-amount">${(balance / 100).toLocaleString('ru-RU')} ₽</div>
                <div class="fin-hero-sub">Суммарный капитал: ${(totalCapital / 100).toLocaleString('ru-RU')} ₽</div>
                <div class="fin-income-badges" style="margin-top: 16px; justify-content: flex-start;">${badgesHTML}</div>
            </div>
            
            <div class="fin-hero-right">
                <div class="fin-budget-bar-wrap ${isOverLimit ? 'over-limit' : ''}">
                    ${segmentsHTML || '<div style="padding: 10px; color: var(--text-muted); font-size: 14px;">Нет трат за этот период</div>'}
                </div>
                <div class="fin-legend">${legendHTML}</div>
            </div>
        `;
    }
    // --- 9. ОБРАБОТЧИКИ КНОПОК "+" ---
    document.getElementById('addRecurringBtn')?.addEventListener('click', async () => {
        const res = await customPrompt('Добавить обязательный платёж', [
            { id: 'title', label: 'Название' },
            { id: 'amount', label: 'Сумма (₽)', type: 'number' }
        ]);
        if (!res) return;
        try {
            await (FinanceApi as any).createRecurring({
                id: 'rec_' + Date.now(),
                title: res.title, amount_minor: Math.round(parseFloat(res.amount) * 100),
                type: 'expense', currency: 'RUB', category_id: null, account_id: (window as any).__defaultAccountId || 'acc_cash'
            });
            loadDashboardData();
        } catch (e) { console.error(e); alert('Ошибка добавления'); }
    });

    document.getElementById('addDebtBtn')?.addEventListener('click', async () => {
        const res = await customPrompt('Добавить долг', [
            { id: 'title', label: 'Название (например, Кредит)' },
            { id: 'amount', label: 'Сумма долга (₽)', type: 'number' }
        ]);
        if (!res) return;
        try {
            await (FinanceApi as any).createDebt({
                id: 'debt_' + Date.now(),
                title: res.title, total_minor: Math.round(parseFloat(res.amount) * 100),
                currency: 'RUB', direction: 'owe', paid_minor: 0
            });
            loadDashboardData();
        } catch (e) { console.error(e); alert('Ошибка добавления'); }
    });

    document.getElementById('addGoalBtn')?.addEventListener('click', async () => {
        const res = await customPrompt('Добавить цель', [
            { id: 'title', label: 'Название (например, Отпуск)' },
            { id: 'amount', label: 'Целевая сумма (₽)', type: 'number' }
        ]);
        if (!res) return;
        try {
            await (FinanceApi as any).createGoal({
                id: 'goal_' + Date.now(),
                title: res.title, target_minor: Math.round(parseFloat(res.amount) * 100),
                currency: 'RUB', saved_minor: 0
            });
            loadDashboardData();
        } catch (e) { console.error(e); alert('Ошибка добавления'); }
    });

    document.getElementById('addBudgetBtn')?.addEventListener('click', async () => {
        const rootCats = allCategories.filter(c => !c.parent_id && c.kind === 'expense');
        if (rootCats.length === 0) return alert('Сначала создайте категории расходов в Настройках!');
        
        const catNames = rootCats.map(c => c.name).join(', ');
        const res = await customPrompt('Настройка бюджета', [
            { id: 'catName', label: `Точное имя категории (${catNames})` },
            { id: 'amount', label: 'Лимит на месяц (₽)', type: 'number' }
        ]);
        if (!res) return;
        
        const cat = rootCats.find(c => c.name.toLowerCase() === res.catName.toLowerCase());
        if (!cat) return alert('Категория не найдена.');

        try {
            await (FinanceApi as any).createBudget({
                id: 'budget_' + Date.now(),
                category_id: cat.id, limit_minor: Math.round(parseFloat(res.amount) * 100),
                period_type: 'monthly', period_start: new Date().toISOString().split('T')[0],
                period_end: new Date().toISOString().split('T')[0]
            });
            loadDashboardData();
        } catch (e) { console.error(e); alert('Ошибка добавления'); }
    });

    // --- СТАРТ ---
    updateTitle();
    loadCategories();
    loadDashboardData();
}