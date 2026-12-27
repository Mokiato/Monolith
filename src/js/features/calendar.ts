import { formatDate } from '../utils';
import { confirmDialog, showToast } from '../ui.js';
import { escapeHtml, escapeAttr } from '../escape';
import type { Task } from '../types';
import {
    sameTaskId,
    newTaskId,
    safeTaskColor,
    validateTaskInput,
    parseTaskTime,
    isRealTaskDate,
    isTaskOverdue,
} from './task-utils';

const TASK_VALIDATION_MESSAGES: Record<string, string> = {
    title_required: 'Введите название задачи',
    invalid_date: 'Некорректная дата задачи',
    invalid_start_time: 'Некорректное время начала',
    invalid_end_time: 'Некорректное время окончания',
    end_before_start: 'Время окончания раньше времени начала',
};

export interface CalendarDeps {
    getTasks: () => Task[];
    setTasks: (tasks: Task[]) => void;
    saveTasks: () => Promise<void>;
    isElectron: boolean;
    track: (event: string, payload?: string) => void;
}

export interface CalendarApi {
    renderCalendar: () => void;
    openTaskView: (taskId: number | string) => void;
    openTaskCopyModal: (taskId: number | string) => void;
}

export function initCalendar({ getTasks, setTasks, saveTasks, isElectron, track }: CalendarDeps): CalendarApi {
    const today = new Date();
    let currentYear = today.getFullYear();
    let currentMonth = today.getMonth();
    let selectedDayDateStr = formatDate(today.getFullYear(), today.getMonth(), today.getDate());

    // DOM
    const modal = document.getElementById('taskModal')!;
    const closeModal = document.querySelector('.close-task-modal') as HTMLElement;
    const addBtn = document.getElementById('addTaskBtn')!;
    const taskForm = document.getElementById('taskForm') as HTMLFormElement;
    const taskHasTime = document.getElementById('taskHasTime') as HTMLInputElement;
    const taskTimeRow = document.getElementById('taskTimeRow')!;
    const taskViewModal = document.getElementById('taskViewModal')!;
    const closeViewModal = document.querySelector('.close-view-modal') as HTMLElement;
    const taskViewTitle = document.getElementById('taskViewTitle')!;
    const tvTime = document.getElementById('tvTime')!;
    const tvDesc = document.getElementById('tvDesc')!;
    const taskViewEditBtn = document.getElementById('taskViewEditBtn')!;
    const taskViewDeleteBtn = document.getElementById('taskViewDeleteBtn')!;
    const grid = document.getElementById('mainCalendarGrid')!;
    const titleEl = document.getElementById('calendarMonthTitle')!;
    const timeline = document.getElementById('timelineTasks');
    const listContainer = document.getElementById('tasksList')!;
    const prevMonthBtn = document.getElementById('prevMonthBtn')!;
    const nextMonthBtn = document.getElementById('nextMonthBtn')!;

    // --- МОДАЛКА СОЗДАНИЯ/РЕДАКТИРОВАНИЯ ---
    taskHasTime.addEventListener('change', () => {
        taskTimeRow.style.display = taskHasTime.checked ? 'flex' : 'none';
    });

    addBtn.addEventListener('click', () => openTaskModal());

    closeModal.onclick = () => modal.classList.add('hidden');

    window.addEventListener('click', (e) => {
        if (e.target === modal) modal.classList.add('hidden');
        if (e.target === taskViewModal) taskViewModal.classList.add('hidden');
    });

    function openTaskModal(prefill: Task | null = null, editId: number | string | null = null) {
        if (!selectedDayDateStr) selectedDayDateStr = formatDate(currentYear, currentMonth, 1);

        if (prefill) {
            (document.getElementById('taskTitle') as HTMLInputElement).value = prefill.title || '';
            (document.getElementById('taskDate') as HTMLInputElement).value = prefill.date || selectedDayDateStr;
            taskHasTime.checked = !!prefill.start;
            taskTimeRow.style.display = prefill.start ? 'flex' : 'none';
            (document.getElementById('taskStart') as HTMLInputElement).value = prefill.start || '';
            (document.getElementById('taskEnd') as HTMLInputElement).value = prefill.end || '';
            (document.getElementById('taskDesc') as HTMLInputElement).value = prefill.desc || '';
            (document.getElementById('taskRemind') as HTMLInputElement).value = prefill.remind != null ? String(prefill.remind) : '10';
            if (prefill.color) {
                document.querySelectorAll<HTMLInputElement>('input[name="taskColor"]').forEach(r => { r.checked = r.value === prefill.color; });
            }
        } else {
            (document.getElementById('taskTitle') as HTMLInputElement).value = '';
            (document.getElementById('taskDate') as HTMLInputElement).value = selectedDayDateStr;
            taskHasTime.checked = true;
            taskTimeRow.style.display = 'flex';
            (document.getElementById('taskStart') as HTMLInputElement).value = `${String(today.getHours()).padStart(2, '0')}:${String(today.getMinutes()).padStart(2, '0')}`;
            (document.getElementById('taskEnd') as HTMLInputElement).value = '';
            (document.getElementById('taskDesc') as HTMLInputElement).value = '';
            (document.getElementById('taskRemind') as HTMLInputElement).value = '10';
        }

        if (editId !== null) modal.dataset.editId = String(editId);
        else delete modal.dataset.editId;

        modal.classList.remove('hidden');
    }

    taskForm.onsubmit = async (e) => {
        e.preventDefault();
        const rawTitle = (document.getElementById('taskTitle') as HTMLInputElement).value;
        const rawDate = (document.getElementById('taskDate') as HTMLInputElement).value || selectedDayDateStr;
        const hasTime = taskHasTime.checked;
        const rawStart = hasTime ? (document.getElementById('taskStart') as HTMLInputElement).value : '';
        const rawEnd = hasTime ? (document.getElementById('taskEnd') as HTMLInputElement).value : '';
        const rawDesc = (document.getElementById('taskDesc') as HTMLInputElement).value;
        const colorEl = document.querySelector('input[name="taskColor"]:checked') as HTMLInputElement | null;
        const rawColor = colorEl ? colorEl.value : '#e74c3c';
        const rawRemind = (document.getElementById('taskRemind') as HTMLInputElement).value;
        const validated = validateTaskInput({
            title: rawTitle,
            date: rawDate,
            start: rawStart,
            end: rawEnd,
            desc: rawDesc,
            color: rawColor,
            remind: rawRemind,
            hasTime,
        });
        if (!validated.ok) {
            showToast(TASK_VALIDATION_MESSAGES[validated.error] || 'Проверьте данные задачи', true);
            return;
        }
        const { title, date, start, end, desc, color, remind } = validated.value;

        const tasks = getTasks();
        const editId = modal.dataset.editId ? modal.dataset.editId : null;

        if (editId !== null) {
            const index = tasks.findIndex(t => sameTaskId(t.id, editId));
            if (index !== -1) tasks[index] = { ...tasks[index], title, date, start, end, desc, color, remind };
        } else {
            tasks.push({ id: newTaskId(), date, title, start, end, desc, color, remind });
        }

        await saveTasks();
        modal.classList.add('hidden');
        renderCalendar();
    };

    // --- ПРОСМОТР ЗАДАЧИ ---
    function openTaskView(taskId: number | string) {
        const id = String(taskId);
        const task = getTasks().find(t => sameTaskId(t.id, id));
        if (!task) return;
        taskViewTitle.textContent = task.title;
        tvTime.textContent = task.start
            ? `${task.start}${task.end ? ` - ${task.end}` : ''}`
            : 'Весь день';
        tvDesc.textContent = task.desc || 'Без описания';
        taskViewModal.dataset.viewId = id;
        taskViewModal.classList.remove('hidden');
    }

    closeViewModal.onclick = () => taskViewModal.classList.add('hidden');

    taskViewEditBtn.onclick = () => {
        const id = taskViewModal.dataset.viewId || '';
        const task = getTasks().find(t => sameTaskId(t.id, id));
        if (task) {
            taskViewModal.classList.add('hidden');
            openTaskModal(task, task.id);
        }
    };

    taskViewDeleteBtn.onclick = async () => {
        const id = taskViewModal.dataset.viewId || '';
        if (await confirmDialog('Удалить эту задачу?')) {
            setTasks(getTasks().filter(t => !sameTaskId(t.id, id)));
            await saveTasks();
            taskViewModal.classList.add('hidden');
            renderCalendar();
        }
    };

    // --- КОПИРОВАНИЕ ЗАДАЧИ (из контекстного меню) ---
    function openTaskCopyModal(taskId: number | string) {
        const src = getTasks().find(t => sameTaskId(t.id, taskId));
        if (!src) return;
        openTaskModal(src, null);
    }
    
    // --- DRAG & DROP ЗАДАЧ ПО ДНЯМ ---
    let draggedTaskId: number | string | null = null;
    function attachTaskDrag(el: HTMLElement, taskId: number | string) {
        el.draggable = true;
        el.addEventListener('dragstart', (e) => {
            draggedTaskId = String(taskId);
            el.classList.add('dragging-task');
            if (e.dataTransfer) { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(taskId)); }
        });
        el.addEventListener('dragend', () => {
            draggedTaskId = null;
            el.classList.remove('dragging-task');
            document.querySelectorAll('.day-drop-target').forEach(d => d.classList.remove('day-drop-target'));
        });
    }
    function attachDayDrop(dayEl: HTMLElement, dateStr: string) {
        dayEl.addEventListener('dragover', (e) => {
            e.preventDefault();
            if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
            dayEl.classList.add('day-drop-target');
        });
        dayEl.addEventListener('dragleave', () => dayEl.classList.remove('day-drop-target'));
        dayEl.addEventListener('drop', async (e) => {
            e.preventDefault();
            dayEl.classList.remove('day-drop-target');
            if (draggedTaskId === null || !isRealTaskDate(dateStr)) return;
            const tasks = getTasks();
            const task = tasks.find(t => sameTaskId(t.id, draggedTaskId));
            if (!task || task.date === dateStr) return;
            task.date = dateStr;
            await saveTasks();
            renderCalendar();
        });
    }
    // --- РЕНДЕР ЗАДАЧ БЕЗ ДАТЫ ---
    function renderUndatedTasks() {
        const panel = document.getElementById('undatedTasksPanel');
        const list = document.getElementById('undatedTasksList');
        if (!panel || !list) return;
        
        const tasks = getTasks();
        // Фильтруем задачи, у которых нет даты или она пустая
        const undated = tasks.filter(t => !t.date || String(t.date).trim() === '');
        
        if (undated.length > 0) {
            panel.style.display = 'block';
            // Экранируем title; инлайн-onclick убран (CSP + XSS).
            // escapeHtml — общий из '../escape'.
            list.innerHTML = undated.map(t => `
                <div class="undated-task-item">
                    <input type="checkbox" class="task-done-cb" ${t.done ? 'checked' : ''}>
                    <span class="undated-task-title" style="${t.done ? 'text-decoration: line-through; color: var(--text-muted);' : ''}">
                        ${escapeHtml(t.title)}
                    </span>
                    <button class="undated-task-edit" title="Редактировать">✏️</button>
                </div>
            `).join('');
            
            // Навешиваем обработчики на новые элементы
            list.querySelectorAll<HTMLElement>('.undated-task-item').forEach((item, index) => {
                const task = undated[index];
                const cb = item.querySelector('.task-done-cb') as HTMLInputElement;
                const editBtn = item.querySelector('.undated-task-edit') as HTMLButtonElement;
                
                // Клик по строке или кнопке редактирования открывает модалку
                item.addEventListener('click', () => openTaskView(task.id));
                editBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    openTaskModal(task, task.id);
                });
                
                // Чекбокс выполнения
                cb.addEventListener('change', async (e) => {
                    e.stopPropagation();
                    task.done = cb.checked;
                    await saveTasks();
                    renderCalendar(); // Перерисует и календарь, и эту панель
                });
                
                // Drag & Drop (используем существующую функцию)
                attachTaskDrag(item, task.id);
            });
        } else {
            panel.style.display = 'none';
        }
    }
    // --- РЕНДЕР КАЛЕНДАРЯ ---
    function renderCalendar() {
        const tasks = getTasks();
        grid.innerHTML = '';
        const monthNames = ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь", "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"];
        titleEl.textContent = `${monthNames[currentMonth]} ${currentYear}`;
        const days = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
        days.forEach(d => {
            const div = document.createElement('div');
            div.className = 'day-name';
            div.textContent = d;
            grid.appendChild(div);
        });
        const firstDay = new Date(currentYear, currentMonth, 1);
        const startDayOfWeek = firstDay.getDay() === 0 ? 6 : firstDay.getDay() - 1;
        const daysInMonth = new Date(currentYear, currentMonth + 1, 0).getDate();

        for (let i = 0; i < startDayOfWeek; i++) {
            const div = document.createElement('div');
            div.className = 'day-other-month';
            grid.appendChild(div);
        }

        const todayStr = formatDate(today.getFullYear(), today.getMonth(), today.getDate());
        for (let i = 1; i <= daysInMonth; i++) {
            const div = document.createElement('div');
            const dateStr = formatDate(currentYear, currentMonth, i);
            div.textContent = String(i);
            div.dataset.date = dateStr;
            if (dateStr === todayStr) div.classList.add('day-today');
            if (dateStr === selectedDayDateStr) div.classList.add('day-selected');

            const dayTasks = tasks.filter(t => t.date === dateStr);
            if (dayTasks.length > 0) {
                const taskDots = document.createElement('div');
                taskDots.style.cssText = 'display:flex; gap:3px; margin-top:5px;';
                dayTasks.forEach(t => {
                    const dot = document.createElement('div');
                    dot.style.cssText = 'width:8px; height:8px; border-radius:50%;';
                    dot.style.background = safeTaskColor(t.color);
                    taskDots.appendChild(dot);
                });
                div.appendChild(taskDots);
            }

            div.onclick = () => {
                selectedDayDateStr = dateStr;
                renderCalendar();
            };
            attachDayDrop(div, dateStr);
            grid.appendChild(div);
        }

        renderTimelineAndTasks();
        renderUndatedTasks(); // <--- ДОБАВИТЬ ЭТУ СТРОКУ
    }

    function renderTimelineAndTasks() {
        const tasks = getTasks();
        // Защита от падения, если таймлайн скрыт или удален
        if (!timeline) return; 
        timeline.innerHTML = '';

        for (let h = 0; h < 24; h++) {
            const mark = document.createElement('div');
            mark.className = 'timeline-hour-mark';
            mark.textContent = String(h).padStart(2, '0') + ':00';
            mark.style.left = `${(h / 24) * 100}%`;
            timeline.appendChild(mark);
        }

        const dayTasks = tasks.filter(t => t.date === selectedDayDateStr);
        dayTasks.forEach(task => {
            if (!task.start) return;
            const start = task.start;
            const totalMinutes = parseTaskTime(start);
            if (totalMinutes === null) return;
            const el = document.createElement('div');
            el.className = 'timeline-task';
            el.style.backgroundColor = safeTaskColor(task.color);
            el.textContent = `${start} ${task.title}`;
            const endMinutes = parseTaskTime(task.end);
            const durationMin = endMinutes !== null && endMinutes > totalMinutes ? endMinutes - totalMinutes : 60;
            el.style.left = `${(totalMinutes / (24 * 60)) * 100}%`;
            el.style.width = `${Math.max((durationMin / (24 * 60)) * 100, 2)}%`;

            el.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                if (isElectron && window.electronAPI) {
                    window.electronAPI.showContextMenu({ type: 'task', id: task.id });
                }
            });
            attachTaskDrag(el, task.id);
            timeline.appendChild(el);
        });

        listContainer.innerHTML = '';
        if (dayTasks.length === 0) {
            listContainer.innerHTML = '<p class="empty-state">На этот день пока ничего не запланировано.</p>';
        } else {
            dayTasks.sort((a, b) => (a.start || '00:00').localeCompare(b.start || '00:00'));
            dayTasks.forEach(task => {
                const item = document.createElement('div');
                item.className = 'task-list-item';
                item.style.borderLeftColor = safeTaskColor(task.color);

                const isOverdue = isTaskOverdue(task, new Date());

                if (task.done) item.classList.add('done');
                if (isOverdue) item.classList.add('overdue');

                // Группируем текст в отдельный блок для красивого выравнивания
                item.innerHTML = `
                    <input type="checkbox" class="ios-task-checkbox task-done-cb" ${task.done ? 'checked' : ''} title="Выполнено">
                    
                    <div class="ios-task-content">
                        <span class="ios-task-title">${escapeHtml(task.title)}</span>
                        <span class="ios-task-time">
                            ${task.start ? `${escapeHtml(task.start)} ${task.end ? `- ${escapeHtml(task.end)}` : ''}` : 'Весь день'}
                            ${task.desc ? '· ' + escapeHtml(task.desc.substring(0, 40)) + (task.desc.length > 40 ? '...' : '') : ''}
                        </span>
                    </div>
                    
                    <button class="task-del-btn" data-id="${escapeAttr(String(task.id))}">✕</button>
                `;

                item.querySelector('.task-done-cb')!.addEventListener('change', async (e) => {
                    e.stopPropagation();
                    const wasDone = task.done;
                    task.done = (e.target as HTMLInputElement).checked;
                    // Достижение "Герой аврала": отметить задачу выполненной в день её дедлайна
                    if (!wasDone && task.done) {
                        const now = new Date();
                        const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
                        if (task.date === todayStr) track('overdue_hero');
                    }
                    await saveTasks();
                    renderCalendar();
                });
                item.addEventListener('click', (e) => {
                    // Обновляем проверку классов, чтобы клик по новым элементам не открывал модалку
                    const target = e.target as HTMLElement;
                    if (target.closest('.task-del-btn') || target.closest('.ios-task-checkbox')) return;
                    openTaskView(task.id);
                });
                attachTaskDrag(item, task.id);

                item.addEventListener('contextmenu', (e) => {
                    e.preventDefault();
                    if (isElectron && window.electronAPI) {
                        window.electronAPI.showContextMenu({ type: 'task', id: task.id });
                    }
                });

                const delBtn = item.querySelector('.task-del-btn');
                delBtn!.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    setTasks(getTasks().filter(t => !sameTaskId(t.id, task.id)));
                    await saveTasks();
                    renderCalendar();
                });

                listContainer.appendChild(item);
            });
        }
    }

    prevMonthBtn.addEventListener('click', () => {
        currentMonth--;
        if (currentMonth < 0) { currentMonth = 11; currentYear--; }
        selectedDayDateStr = formatDate(currentYear, currentMonth, 1);
        renderCalendar();
    });

    nextMonthBtn.addEventListener('click', () => {
        currentMonth++;
        if (currentMonth > 11) { currentMonth = 0; currentYear++; }
        selectedDayDateStr = formatDate(currentYear, currentMonth, 1);
        renderCalendar();
    });

    return { renderCalendar, openTaskView, openTaskCopyModal };
}