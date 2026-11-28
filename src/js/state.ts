import { bus } from './events';
import type { AppData, Board, Task } from './types';

export interface State {
    data: AppData;
    tasks: Task[];
    boards: Board[];
    currentEditingId: number | null;
    navHistory: string[];
    isSearchMode: boolean;
    currentViewMode: 'list' | 'grid';
    currentUser: string | null;
}

export interface Store {
    state: State;
    _listeners: Array<(state: State) => void>;
    subscribe: (fn: (state: State) => void) => () => void;
    get: () => State;
    set: (patch: Partial<State>) => void;
}

export const store: Store = {
    state: {
        data: { categories: [], notes: [] },
        tasks: [],
        boards: [],
        currentEditingId: null,
        navHistory: ['Все'],
        isSearchMode: false,
        currentViewMode: 'list',
        currentUser: null
    },
    _listeners: [],
    subscribe(fn) {
        this._listeners.push(fn);
        let unsubscribed = false;
        return () => {
            if (unsubscribed) return;
            unsubscribed = true;
            const i = this._listeners.indexOf(fn);
            if (i !== -1) this._listeners.splice(i, 1);
        };
    },
    get() {
        return this.state;
    },
    set(patch) {
        Object.assign(this.state, patch);
        this._listeners.slice().forEach(fn => {
            try { fn(this.state); } catch (e) { console.error('[store listener]', e); }
        });
        try { bus.emit('state:changed', this.state); } catch (e) { console.error('[store bus]', e); }
    }
};