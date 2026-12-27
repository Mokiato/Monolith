import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../ui.js', () => ({
    showToast: vi.fn(),
    confirmDialog: vi.fn(async () => true),
}));

import { formatDate } from '../utils';
import type { Task } from '../types';
import { initCalendar, type CalendarApi } from './calendar';

function buildDom() {
    document.body.innerHTML = `
        <div id="taskModal" class="modal hidden">
            <button class="close-task-modal"></button>
            <form id="taskForm">
                <input id="taskTitle">
                <input id="taskDate">
                <input type="checkbox" id="taskHasTime" checked>
                <div id="taskTimeRow"></div>
                <input id="taskStart">
                <input id="taskEnd">
                <input id="taskDesc">
                <input id="taskRemind">
                <input type="radio" name="taskColor" value="#e74c3c" checked>
                <input type="radio" name="taskColor" value="#2ecc71">
            </form>
        </div>
        <div id="taskViewModal" class="modal hidden">
            <button class="close-view-modal"></button>
            <div id="taskViewTitle"></div>
            <div id="tvTime"></div>
            <div id="tvDesc"></div>
            <button id="taskViewEditBtn"></button>
            <button id="taskViewDeleteBtn"></button>
        </div>
        <button id="addTaskBtn"></button>
        <div id="mainCalendarGrid"></div>
        <div id="calendarMonthTitle"></div>
        <div id="timelineTasks"></div>
        <div id="tasksList"></div>
        <button id="prevMonthBtn"></button>
        <button id="nextMonthBtn"></button>
        <div id="undatedTasksPanel" style="display:none"><div id="undatedTasksList"></div></div>
    `;
}

function todayStr() {
    const d = new Date();
    return formatDate(d.getFullYear(), d.getMonth(), d.getDate());
}

describe('calendar: строковые ID задач, цвета, время и drag', () => {
    let tasks: Task[];
    let saveTasks: ReturnType<typeof vi.fn>;
    let setTasks: ReturnType<typeof vi.fn>;
    let api: CalendarApi;

    beforeEach(() => {
        buildDom();
        tasks = [
            {
                id: 'task-abc',
                date: todayStr(),
                title: 'Стринговая задача',
                start: '09:00',
                end: '10:00',
                desc: '',
                color: '#e74c3c',
                remind: 10,
            },
        ];
        saveTasks = vi.fn(async () => {});
        setTasks = vi.fn((next: Task[]) => {
            tasks = next;
        });
        api = initCalendar({
            getTasks: () => tasks,
            setTasks: setTasks as any,
            saveTasks: saveTasks as any,
            isElectron: false,
            track: vi.fn(),
        });
        api.renderCalendar();
    });

    afterEach(() => {
        document.body.innerHTML = '';
    });

    it('экранирует вредоносный task.id и не применяет невалидный цвет', () => {
        const xssId = '"><img src=x onerror="window.__xss=1">';
        tasks = [
            {
                id: xssId,
                date: todayStr(),
                title: 'XSS',
                start: '09:00',
                end: '',
                desc: '',
                color: 'red;background:url(javascript:alert(1))',
                remind: 0,
            },
        ];
        api.renderCalendar();

        const list = document.getElementById('tasksList')!;
        expect(list.querySelector('img')).toBeNull();
        expect((window as any).__xss).toBeUndefined();
        const delBtn = list.querySelector('.task-del-btn') as HTMLElement;
        expect(delBtn.dataset.id).toBe(xssId);
        const item = list.querySelector('.task-list-item') as HTMLElement;
        expect(item.getAttribute('style') || '').not.toMatch(/url\(|javascript/i);
    });

    it('просматривает и редактирует задачу со строковым ID без Number()', async () => {
        // Клик по элементу списка открывает просмотр.
        (document.querySelector('#tasksList .task-list-item') as HTMLElement).click();
        expect(document.getElementById('taskViewModal')!.classList.contains('hidden')).toBe(false);
        expect(document.getElementById('taskViewTitle')!.textContent).toBe('Стринговая задача');

        // Редактирование из просмотра.
        document.getElementById('taskViewEditBtn')!.click();
        const modal = document.getElementById('taskModal')!;
        expect(modal.classList.contains('hidden')).toBe(false);
        expect(modal.dataset.editId).toBe('task-abc');

        (document.getElementById('taskTitle') as HTMLInputElement).value = 'Изменённая';
        (document.getElementById('taskStart') as HTMLInputElement).value = '11:30';
        (document.getElementById('taskEnd') as HTMLInputElement).value = '12:00';
        document.getElementById('taskForm')!.dispatchEvent(
            new Event('submit', { bubbles: true, cancelable: true })
        );
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(saveTasks).toHaveBeenCalledTimes(1);
        expect(tasks).toHaveLength(1);
        expect(tasks[0].id).toBe('task-abc');
        expect(tasks[0].title).toBe('Изменённая');
        expect(tasks[0].start).toBe('11:30');
        expect(modal.classList.contains('hidden')).toBe(true);
    });

    it('удаляет задачу со строковым ID из просмотра', async () => {
        api.openTaskView('task-abc');
        document.getElementById('taskViewDeleteBtn')!.click();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(setTasks).toHaveBeenCalledTimes(1);
        expect(tasks).toEqual([]);
        expect(saveTasks).toHaveBeenCalledTimes(1);
    });

    it('копирует задачу со строковым ID без editId', () => {
        api.openTaskCopyModal('task-abc');
        const modal = document.getElementById('taskModal')!;
        expect(modal.classList.contains('hidden')).toBe(false);
        expect(modal.dataset.editId).toBeUndefined();
        expect((document.getElementById('taskTitle') as HTMLInputElement).value).toBe('Стринговая задача');
    });

    it('переносит задачу со строковым ID на другой день через drag&drop', async () => {
        const item = document.querySelector('#tasksList .task-list-item') as HTMLElement;
        const dragStart = new Event('dragstart', { bubbles: true });
        Object.defineProperty(dragStart, 'dataTransfer', {
            value: { effectAllowed: '', setData: vi.fn() },
        });
        item.dispatchEvent(dragStart);

        const grid = document.getElementById('mainCalendarGrid')!;
        const target = Array.from(grid.querySelectorAll<HTMLElement>('[data-date]')).find(
            (el) => el.dataset.date !== todayStr()
        )!;
        expect(target).toBeTruthy();

        const drop = new Event('drop', { bubbles: true, cancelable: true });
        Object.defineProperty(drop, 'dataTransfer', { value: { dropEffect: '', getData: () => '' } });
        target.dispatchEvent(drop);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(tasks[0].date).toBe(target.dataset.date);
        expect(saveTasks).toHaveBeenCalledTimes(1);
    });

    it('не добавляет задачу с некорректным временем или датой', async () => {
        api.openTaskView('task-abc');
        document.getElementById('taskViewEditBtn')!.click();
        (document.getElementById('taskTitle') as HTMLInputElement).value = 'Плохая';
        (document.getElementById('taskDate') as HTMLInputElement).value = '2026-02-31';
        (document.getElementById('taskStart') as HTMLInputElement).value = '25:99';
        document.getElementById('taskForm')!.dispatchEvent(
            new Event('submit', { bubbles: true, cancelable: true })
        );
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(saveTasks).not.toHaveBeenCalled();
        expect(tasks[0].title).toBe('Стринговая задача');
        expect(tasks[0].date).toBe(todayStr());
    });
});
