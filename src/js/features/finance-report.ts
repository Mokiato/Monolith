import { FinanceApi } from './finance-api';
import { escapeHtml } from './finance-utils';

type PeriodOpt = 'month' | 'quarter' | 'year';
let overlay: HTMLElement | null = null;

function ensureOverlay(): HTMLElement {
    if (!overlay || !document.body.contains(overlay)) {
        overlay = document.createElement('div');
        overlay.id = 'finReportOverlay';
        overlay.className = 'fin-modal-overlay';
        overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) closeModal(); });
        document.body.appendChild(overlay);
    }
    return overlay;
}
function closeModal(): void {
    if (overlay) overlay.innerHTML = '';
    if (overlay && reportClickHandler) {
        overlay.removeEventListener('click', reportClickHandler);
        reportClickHandler = null;
    }
}

// Храним ссылку на активный обработчик, чтобы снять старый при повторном открытии.
let reportClickHandler: ((e: MouseEvent) => void) | null = null;

export function openReportModal(toast: (m: string, e?: boolean) => void): void {
    const ov = ensureOverlay();

    // Снимаем предыдущий обработчик, если есть (иначе при повторном открытии
    // диалог будет реагировать на клик несколько раз)
    if (reportClickHandler) {
        ov.removeEventListener('click', reportClickHandler);
        reportClickHandler = null;
    }

    ov.innerHTML = `
        <div class="fin-modal">
            <div class="fin-modal-head"><h3>📄 Отчёт за период</h3><button type="button" class="fin-modal-x" data-close>✕</button></div>
            <div class="fin-modal-body">
                <div class="fin-field"><label>Период</label>
                    <select id="frPeriod">
                        <option value="month">Текущий месяц</option>
                        <option value="quarter">Текущий квартал</option>
                        <option value="year">Текущий год</option>
                    </select>
                </div>
                <div class="fin-field"><label>Формат</label>
                    <div class="fin-report-fmt">
                        <label class="fin-check inline"><input type="radio" name="frFmt" value="html" checked> HTML (откроется в браузере)</label>
                        <label class="fin-check inline"><input type="radio" name="frFmt" value="pdf"> PDF (для печати)</label>
                    </div>
                </div>
                <div class="fin-modal-hint">Отчёт формируется локально из ваших данных и содержит итоги, топ категорий, динамику по месяцам и бюджеты периода.</div>
            </div>
            <div class="fin-modal-foot">
                <button type="button" class="btn-secondary" data-close>Отмена</button>
                <button type="button" class="btn-primary" id="frGo">Сформировать и сохранить</button>
            </div>
        </div>`;

    reportClickHandler = async (e: MouseEvent) => {
        const t = e.target as HTMLElement;
        if (t.closest('[data-close]')) { closeModal(); return; }
        if (!t.closest('#frGo')) return;

        const goBtn = ov.querySelector('#frGo') as HTMLButtonElement;
        const period = (ov.querySelector('#frPeriod') as HTMLSelectElement).value as PeriodOpt;
        const fmt = (ov.querySelector('input[name="frFmt"]:checked') as HTMLInputElement)?.value || 'html';

        goBtn.disabled = true;
        goBtn.textContent = 'Генерация…';

        try {
            const built = await FinanceApi.buildReport({ period_type: period });
            if (!built || !built.ok) throw new Error((built && built.error) || 'build');

            const name = `monolith-report-${period}-${new Date().toISOString().slice(0, 10)}`;

            if (fmt === 'pdf') {
                const res = await FinanceApi.exportReportPdf({ html: built.html });
                if (res && res.canceled) { toast('Сохранение PDF отменено'); }
                else if (!res || !res.ok) throw new Error((res && res.error) || 'pdf');
                else toast(`PDF сохранён: ${res.path} ✅`);
            } else {
                const res = await FinanceApi.saveReportHtml({ html: built.html, name });
                if (res && res.canceled) { toast('Сохранение HTML отменено'); }
                else if (!res || !res.ok) throw new Error((res && res.error) || 'html');
                else toast(`HTML сохранён: ${res.path} ✅`);
            }

            closeModal();
        } catch (err) {
            toast('Не удалось сформировать отчёт: ' + String(err), true);
        } finally {
            goBtn.disabled = false;
            goBtn.textContent = 'Сформировать и сохранить';
        }
    };

    ov.addEventListener('click', reportClickHandler);
}