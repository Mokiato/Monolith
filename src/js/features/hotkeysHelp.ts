export function initHotkeysHelp() {
    const modal = document.getElementById('hotkeysModal');
    const closeBtn = document.querySelector('.close-hotkeys-modal');

    function open() { if (modal) modal.classList.remove('hidden'); }
    function close() { if (modal) modal.classList.add('hidden'); }

    closeBtn?.addEventListener('click', close);
    document.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === '/' || e.code === 'Slash')) {
            e.preventDefault();
            if (modal && !modal.classList.contains('hidden')) close(); else open();
        }
    });

    return { open, close };
}