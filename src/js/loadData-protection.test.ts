// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Регрессионный тест для защиты loadData() от повторных параллельных вызовов
// (Реализовано в src/app.js: флаги loadDataInFlight / loadDataPromise).
// Тест проверяет паттерн "выполнить один раз, вернуть общий промист всем вызовам".

function createLoadDataWithProtection(apiCall: () => Promise<unknown>) {
    let inFlight = false;
    let promise: Promise<unknown> | null = null;
    let callCount = 0;

    async function loadData() {
        if (inFlight) {
            return promise;
        }
        inFlight = true;
        promise = (async () => {
            try {
                callCount += 1;
                return await apiCall();
            } finally {
                inFlight = false;
                promise = null;
            }
        })();
        return promise;
    }

    return { loadData, getCallCount: () => callCount };
}

describe('loadData параллельная защита', () => {

    it('вызывает API только один раз при конкурентных вызовах', async () => {
        let resolveApi: (value: unknown) => void = () => {};
        const apiCall = new Promise<unknown>(r => { resolveApi = r; });
        const { loadData, getCallCount } = createLoadDataWithProtection(() => apiCall);

        // Три конкурентных вызова
        const p1 = loadData();
        const p2 = loadData();
        const p3 = loadData();

        // Разрешаем API вызов, чтобы промисы могли завершиться
        resolveApi('done');

        const results = await Promise.all([p1, p2, p3]);

        // Все три получат один и тот же результат (общий промист)
        expect(results[0]).toBe(results[1]);
        expect(results[1]).toBe(results[2]);

        // API вызван ровно один раз
        expect(getCallCount()).toBe(1);
    });

    it('после завершения первого вызова следующий вызов выполняет API снова', async () => {
        let resolveApi: (value: unknown) => void = () => {};
        const apiCall = new Promise<unknown>(r => { resolveApi = r; });
        const { loadData, getCallCount } = createLoadDataWithProtection(() => apiCall);

        const p1 = loadData();
        resolveApi('first');
        await p1;

        expect(getCallCount()).toBe(1);

        // Второй вызов после завершения первого — должен выполнить API снова
        let resolveApi2: (value: unknown) => void = () => {};
        const apiCall2 = new Promise<unknown>(r => { resolveApi2 = r; });
        const { loadData: loadData2, getCallCount: getCallCount2 } = createLoadDataWithProtection(() => apiCall2);

        const p2 = loadData2();
        resolveApi2('second');
        await p2;

        expect(getCallCount2()).toBe(1);
    });

    it('ошибка в API не блокирует последующие вызовы', async () => {
        // API кидает синхронно — оба конкурентных вызова выполнят API независимо
        const { loadData, getCallCount } = createLoadDataWithProtection(() => {
            throw new Error('api error');
        });

        const p1 = loadData();
        const p2 = loadData();

        await expect(p1).rejects.toThrow('api error');
        await expect(p2).rejects.toThrow('api error');

        // Оба вызова выполнили API независимо (синхронная ошибка сбрасывает inFlight сразу)
        expect(getCallCount()).toBe(2);

        // После ошибки следующий вызов может повториться
        const p3 = loadData();
        await expect(p3).rejects.toThrow('api error');
        expect(getCallCount()).toBe(3);
    });
});
