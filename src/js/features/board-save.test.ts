import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBoardSaveScheduler } from './board-save';

afterEach(() => {
    vi.useRealTimers();
});

describe('board-save: debounce и flush перед переключением доски', () => {
    it('сохраняет через задержку и отменяет старый таймер при новом schedule', async () => {
        vi.useFakeTimers();
        const save = vi.fn(async () => {});
        const onSaved = vi.fn();
        const scheduler = createBoardSaveScheduler({ delayMs: 800, save, onSaved });

        scheduler.schedule();
        await vi.advanceTimersByTimeAsync(400);
        scheduler.schedule();
        await vi.advanceTimersByTimeAsync(400);
        expect(save).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(400);
        expect(save).toHaveBeenCalledTimes(1);
        expect(onSaved).toHaveBeenCalledTimes(1);
        expect(scheduler.hasPending()).toBe(false);
    });

    it('flush отменяет debounce и дожидается немедленного сохранения', async () => {
        vi.useFakeTimers();
        const save = vi.fn(async () => {});
        const scheduler = createBoardSaveScheduler({ delayMs: 800, save });

        scheduler.schedule();
        expect(scheduler.hasPending()).toBe(true);
        await expect(scheduler.flush()).resolves.toBe(true);
        expect(save).toHaveBeenCalledTimes(1);
        expect(scheduler.hasPending()).toBe(false);

        await vi.advanceTimersByTimeAsync(2000);
        expect(save).toHaveBeenCalledTimes(1);
    });

    it('ошибка сохранения возвращает false и вызывает onError', async () => {
        vi.useFakeTimers();
        const save = vi.fn(async () => {
            throw new Error('disk full');
        });
        const onError = vi.fn();
        const scheduler = createBoardSaveScheduler({ delayMs: 800, save, onError });

        scheduler.schedule();
        await expect(scheduler.flush()).resolves.toBe(false);
        expect(onError).toHaveBeenCalledTimes(1);
        expect((onError.mock.calls[0][0] as Error).message).toBe('disk full');
        await expect(scheduler.flush()).resolves.toBe(false);
        expect(save).toHaveBeenCalledTimes(1);
    });

    it('saveNow отменяет запланированный таймер и сохраняет сразу', async () => {
        vi.useFakeTimers();
        const save = vi.fn(async () => {});
        const scheduler = createBoardSaveScheduler({ delayMs: 800, save });

        scheduler.schedule();
        await expect(scheduler.saveNow()).resolves.toBe(true);
        expect(scheduler.hasPending()).toBe(false);
        await vi.advanceTimersByTimeAsync(1000);
        expect(save).toHaveBeenCalledTimes(1);
    });
});
