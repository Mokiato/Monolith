export {};

import type { Store } from './state';

interface Bus {
    on: (event: string, handler: (data?: unknown) => void) => () => void;
    off: (event: string, handler: (data?: unknown) => void) => void;
    emit: (event: string, data?: unknown) => void;
}

declare global {
    interface Window {
        electronAPI: any;
        navigateTo: (idOrName: string) => void;
        __initCalendar: any;
        __initAuth: any;
        __initEditor: any;
        __initNotes: any;
        __initLearning: any;
        __openLearningEntity?: (targetType: string, targetId: string) => boolean;
        mdExport: any;
        bus: Bus;
        store: Store;
    }
}