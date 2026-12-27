// Планировщик отложенного сохранения доски.
// Позволяет отменить debounce и дождаться записи перед переключением/закрытием доски.
export interface BoardSaveSchedulerOptions {
    delayMs?: number;
    save: () => Promise<unknown> | unknown;
    onSaved?: () => void;
    onError?: (err: unknown) => void;
}

export interface BoardSaveScheduler {
    schedule: () => void;
    cancel: () => boolean;
    saveNow: () => Promise<boolean>;
    flush: () => Promise<boolean>;
    hasPending: () => boolean;
}

export function createBoardSaveScheduler(options: BoardSaveSchedulerOptions): BoardSaveScheduler {
    const delayMs = options.delayMs ?? 800;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let tail: Promise<boolean> = Promise.resolve(true);
    let saveSeq = 0;

    function cancelScheduled(): boolean {
        if (timer === null) return false;
        clearTimeout(timer);
        timer = null;
        return true;
    }

    function runSave(): Promise<boolean> {
        const seq = ++saveSeq;
        const p = tail.then(async () => {
            try {
                await options.save();
                return true;
            } catch (err) {
                try { options.onError?.(err); } catch (_) { /* ошибка обработчика не должна ломать очередь */ }
                return false;
            }
        });
        tail = p;
        // Запускаем onSaved только для актуального сохранения.
        void seq;
        return p;
    }

    function schedule(): void {
        cancelScheduled();
        timer = setTimeout(() => {
            timer = null;
            runSave().then((ok) => {
                if (ok) {
                    try { options.onSaved?.(); } catch (_) { /* см. выше */ }
                }
            });
        }, delayMs);
    }

    async function saveNow(): Promise<boolean> {
        cancelScheduled();
        return runSave();
    }

    async function flush(): Promise<boolean> {
        const hadPending = cancelScheduled();
        if (hadPending) {
            const ok = await runSave();
            if (!ok) return false;
        }
        return tail;
    }

    return {
        schedule,
        cancel: cancelScheduled,
        saveNow,
        flush,
        hasPending: () => timer !== null
    };
}
