import { describe, it, expect, beforeEach } from 'vitest';
import { store } from './state';

describe('store', () => {
    beforeEach(() => {
        store.set({
            data: { categories: [], notes: [] },
            tasks: [],
            boards: [],
            currentEditingId: null,
            navHistory: ['Все'],
            isSearchMode: false,
            currentViewMode: 'list',
            currentUser: null
        });
    });

    it('get() возвращает дефолтное состояние', () => {
        const s = store.get();
        expect(s.data.categories).toEqual([]);
        expect(s.tasks).toEqual([]);
        expect(s.currentEditingId).toBeNull();
    });

    it('set() сливает патч, не перезаписывая целиком', () => {
        store.set({ currentUser: 'alice' });
        expect(store.get().currentUser).toBe('alice');
        expect(store.get().data.categories).toEqual([]);
    });

    it('subscribe срабатывает на изменение', () => {
        let fired = 0;
        const unsub = store.subscribe(() => fired++);
        store.set({ currentUser: 'bob' });
        store.set({ tasks: [] });
        expect(fired).toBe(2);
        unsub();
    });

    it('отписка останавливает уведомления', () => {
        let fired = 0;
        const unsub = store.subscribe(() => fired++);
        store.set({ currentUser: 'x' });
        unsub();
        store.set({ currentUser: 'y' });
        expect(fired).toBe(1);
    });
});