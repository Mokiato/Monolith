'use strict';

// Безопасное преобразование строк board_items в объекты для renderer.
// Повреждённый JSON в points/meta не должен ломать загрузку всей доски.

function parseJsonField(value) {
    if (value === null || value === undefined || value === '') {
        return { present: false, ok: true, value: undefined };
    }
    if (typeof value !== 'string') {
        return { present: true, ok: true, value };
    }
    try {
        return { present: true, ok: true, value: JSON.parse(value) };
    } catch (err) {
        return {
            present: true,
            ok: false,
            value: undefined,
            error: err && err.message ? err.message : 'invalid_json',
        };
    }
}

function parseBoardItemRow(row, warn) {
    const pointsResult = parseJsonField(row.points);
    let points;
    if (pointsResult.present) {
        if (
            pointsResult.ok &&
            Array.isArray(pointsResult.value) &&
            pointsResult.value.every((n) => typeof n === 'number' && Number.isFinite(n))
        ) {
            points = pointsResult.value;
        } else {
            if (typeof warn === 'function') {
                warn(
                    `[get-board-items] повреждено поле points у элемента ${String(row.id)} доски ${String(row.board_id)}`
                );
            }
            points = undefined;
        }
    }

    const metaResult = parseJsonField(row.meta);
    let meta;
    if (metaResult.present) {
        if (
            metaResult.ok &&
            metaResult.value !== null &&
            typeof metaResult.value === 'object' &&
            !Array.isArray(metaResult.value)
        ) {
            meta = metaResult.value;
        } else {
            if (typeof warn === 'function') {
                warn(
                    `[get-board-items] повреждено поле meta у элемента ${String(row.id)} доски ${String(row.board_id)}`
                );
            }
            meta = undefined;
        }
    }

    return {
        id: row.id,
        type: row.type,
        x: row.x,
        y: row.y,
        w: row.w,
        h: row.h,
        color: row.color,
        text: row.text,
        src: row.src || null,
        fontSize: row.font_size,
        points,
        frameId: row.frame_id || undefined,
        rot: row.rot || 0,
        sw: row.sw || 0,
        fromId: row.from_id || undefined,
        toId: row.to_id || undefined,
        valign: row.align || '',
        noteId: row.note_id || undefined,
        meta,
    };
}

function parseBoardItems(rows, warn) {
    return (Array.isArray(rows) ? rows : []).map((row) => parseBoardItemRow(row, warn));
}

module.exports = {
    parseJsonField,
    parseBoardItemRow,
    parseBoardItems,
};
