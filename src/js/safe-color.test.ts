import { describe, expect, it } from 'vitest';
import { safeColor } from './safe-color';

describe('safe-color: проверка цветов из пользовательских данных', () => {
    it('пропускает строгий hex и transparent', () => {
        expect(safeColor('#fff')).toBe('#fff');
        expect(safeColor('#60a5fa')).toBe('#60a5fa');
        expect(safeColor('#60a5fa33')).toBe('#60a5fa33');
        expect(safeColor('transparent')).toBe('transparent');
    });

    it('отклоняет CSS-инъекции и невалидные значения с fallback', () => {
        expect(safeColor('red')).toBe('#8e8e93');
        expect(safeColor('url(javascript:alert(1))')).toBe('#8e8e93');
        expect(safeColor('expression(alert(1))')).toBe('#8e8e93');
        expect(safeColor(null)).toBe('#8e8e93');
        expect(safeColor('#12345')).toBe('#8e8e93');
        expect(safeColor('rgb(1,2,3)', '#123456')).toBe('#123456');
    });
});
