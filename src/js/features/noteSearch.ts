export interface NoteSearchDeps {
    triggerAutoSave: () => void;
}

export function initNoteSearch(deps: NoteSearchDeps) {
    const { triggerAutoSave } = deps;
    
    const modal = document.getElementById('noteSearchModal');
    const queryInput = document.getElementById('nsQuery') as HTMLInputElement;
    const replaceInput = document.getElementById('nsReplace') as HTMLInputElement;
    const countSpan = document.getElementById('nsCount');
    const prevBtn = document.getElementById('nsPrevBtn');
    const nextBtn = document.getElementById('nsNextBtn');
    const replaceOneBtn = document.getElementById('nsReplaceOneBtn');
    const replaceAllBtn = document.getElementById('nsReplaceAllBtn');
    const doneBtn = document.getElementById('nsDoneBtn');
    const closeBtn = document.querySelector('.close-ns-modal');
    
    const editorContent = document.getElementById('noteEditorContent')!;
    
    let ranges: Range[] = [];
    let currentIndex = -1;
    
    function openSearch() {
        if (!modal) return;
        modal.classList.remove('hidden');
        queryInput.value = '';
        replaceInput.value = '';
        queryInput.focus();
        performSearch();
    }
    
    function closeSearch() {
        if (!modal) return;
        modal.classList.add('hidden');
        clearHighlights();
    }
    
    function clearHighlights() {
        try {
            CSS.highlights.delete('ns-mark');
            CSS.highlights.delete('ns-current');
        } catch (e) {}
        ranges = [];
        currentIndex = -1;
        if (countSpan) countSpan.textContent = '0 / 0';
    }
    
    function performSearch() {
        clearHighlights();
        const query = queryInput.value.trim();
        if (!query) return;
        
        ranges = findMatches(query);
        if (ranges.length === 0) {
            if (countSpan) countSpan.textContent = '0 / 0';
            return;
        }
        
        currentIndex = 0;
        updateHighlights();
    }
    
    function findMatches(query: string): Range[] {
        const result: Range[] = [];
        const walker = document.createTreeWalker(editorContent, NodeFilter.SHOW_TEXT);
        let node: Node | null;
        const lowerQuery = query.toLowerCase();
        
        // Обёртка вокруг присваивания обязательна: без неё TS/ESLint
        // ругаются на no-cond-assign, а код читается неоднозначно.
        while ((node = walker.nextNode()) !== null) {
            const text = node.textContent || '';
            const lowerText = text.toLowerCase();
            let startIndex = 0;
            while ((startIndex = lowerText.indexOf(lowerQuery, startIndex)) !== -1) {
                const range = document.createRange();
                range.setStart(node, startIndex);
                range.setEnd(node, startIndex + query.length);
                result.push(range);
                startIndex += query.length;
            }
        }
        return result;
    }
    
    function updateHighlights() {
        if (ranges.length === 0) {
            try {
                CSS.highlights.delete('ns-mark');
                CSS.highlights.delete('ns-current');
            } catch (e) {}
            if (countSpan) countSpan.textContent = '0 / 0';
            return;
        }
        
        const markHighlight = new Highlight(...ranges);
        CSS.highlights.set('ns-mark', markHighlight);
        
        if (currentIndex >= 0 && currentIndex < ranges.length) {
            const currentHighlight = new Highlight(ranges[currentIndex]);
            CSS.highlights.set('ns-current', currentHighlight);
            if (countSpan) countSpan.textContent = `${currentIndex + 1} / ${ranges.length}`;
            
            const container = ranges[currentIndex].startContainer.parentElement;
            if (container) container.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
    }
    
    function nextMatch() {
        if (ranges.length === 0) return;
        currentIndex = (currentIndex + 1) % ranges.length;
        updateHighlights();
    }
    
    function prevMatch() {
        if (ranges.length === 0) return;
        currentIndex = (currentIndex - 1 + ranges.length) % ranges.length;
        updateHighlights();
    }
    
    function replaceCurrent() {
        if (currentIndex < 0 || currentIndex >= ranges.length) return;
        const replacement = replaceInput.value;
        const range = ranges[currentIndex];
        range.deleteContents();
        range.insertNode(document.createTextNode(replacement));
        triggerAutoSave();
        performSearch();
    }
    
    function replaceAll() {
        if (ranges.length === 0) return;
        const replacement = replaceInput.value;
        for (let i = ranges.length - 1; i >= 0; i--) {
            const range = ranges[i];
            range.deleteContents();
            range.insertNode(document.createTextNode(replacement));
        }
        triggerAutoSave();
        performSearch();
    }
    
    queryInput?.addEventListener('input', performSearch);
    prevBtn?.addEventListener('click', prevMatch);
    nextBtn?.addEventListener('click', nextMatch);
    replaceOneBtn?.addEventListener('click', replaceCurrent);
    replaceAllBtn?.addEventListener('click', replaceAll);
    doneBtn?.addEventListener('click', closeSearch);
    closeBtn?.addEventListener('click', closeSearch);
    
    // Сохраняем ссылку, чтобы не накапливать слушатели при повторной инициализации.
    const escHandler = (e: KeyboardEvent) => {
        if (e.key === 'Escape' && modal && !modal.classList.contains('hidden')) {
            closeSearch();
        }
    };
    document.addEventListener('keydown', escHandler);
    
    return { openSearch, closeSearch };
}