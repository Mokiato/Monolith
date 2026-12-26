'use strict';

const { StringDecoder } = require('string_decoder');

class JsonStreamError extends Error {
    constructor(message) {
        super(message);
        this.name = 'JsonStreamError';
        this.code = 'invalid_json';
    }
}

function setOwn(obj, key, value) {
    if (key === '__proto__') {
        Object.defineProperty(obj, key, {
            value,
            enumerable: true,
            writable: true,
            configurable: true,
        });
    } else {
        obj[key] = value;
    }
}

function isHex(ch) {
    return !!ch && /^[0-9a-fA-F]$/.test(ch);
}

/**
 * Потоковый JSON-ридер (SAX-подобные примитивы).
 * Читает потоково, обновляет sha256 по исходным байтам и не собирает весь файл в памяти.
 */
class StreamingJsonReader {
    constructor(readable, options = {}) {
        if (!readable || typeof readable[Symbol.asyncIterator] !== 'function') {
            throw new TypeError('StreamingJsonReader requires an async iterable stream');
        }
        this.iterator = readable[Symbol.asyncIterator]();
        this.decoder = new StringDecoder('utf8');
        this.hash = options.hash || null;
        this.maxDepth = Number.isInteger(options.maxDepth) ? options.maxDepth : 128;
        this.pendingPrefix = options.stripPrefix ? String(options.stripPrefix) : null;
        this.buf = '';
        this.pos = 0;
        this.done = false;
        this.firstChunk = true;
        this.bytesRead = 0;
    }

    _failPrefix() {
        this._fail('Неожиданный префикс файла');
    }

    async _refill() {
        while (!this.done) {
            const step = await this.iterator.next();
            if (step.done) {
                this.done = true;
                let tail = this.decoder.end();
                if (this.firstChunk && tail) {
                    this.firstChunk = false;
                    if (tail.charCodeAt(0) === 0xfeff) tail = tail.slice(1);
                }
                if (this.pendingPrefix) {
                    if (tail) {
                        if (!this.pendingPrefix.startsWith(tail)) this._failPrefix();
                        this.pendingPrefix = this.pendingPrefix.slice(tail.length);
                        tail = '';
                    }
                    if (this.pendingPrefix) this._failPrefix();
                }
                if (tail) {
                    this.buf = tail;
                    this.pos = 0;
                    return true;
                }
                break;
            }

            const value = step.value;
            const bytes = Buffer.isBuffer(value)
                ? value
                : typeof value === 'string'
                    ? Buffer.from(value, 'utf8')
                    : Buffer.from(value);
            this.bytesRead += bytes.length;
            if (this.hash) this.hash.update(bytes);
            let text = this.decoder.write(bytes);

            if (this.firstChunk && text) {
                this.firstChunk = false;
                if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
            }
            if (this.pendingPrefix && text) {
                if (text.length < this.pendingPrefix.length) {
                    if (this.pendingPrefix.slice(0, text.length) !== text) this._failPrefix();
                    this.pendingPrefix = this.pendingPrefix.slice(text.length);
                    continue;
                }
                if (!text.startsWith(this.pendingPrefix)) this._failPrefix();
                text = text.slice(this.pendingPrefix.length);
                this.pendingPrefix = null;
            }
            if (!text) continue;

            this.buf = text;
            this.pos = 0;
            return true;
        }

        this.buf = '';
        this.pos = 0;
        return false;
    }

    async _ensure() {
        while (this.pos >= this.buf.length) {
            if (!(await this._refill())) return false;
        }
        return true;
    }

    _fail(message) {
        throw new JsonStreamError(`${message} (прочитано байт: ${this.bytesRead})`);
    }

    async peek() {
        if (!(await this._ensure())) return null;
        return this.buf[this.pos];
    }

    async next() {
        if (!(await this._ensure())) return null;
        return this.buf[this.pos++];
    }

    async skipWhitespace() {
        while (await this._ensure()) {
            const code = this.buf.charCodeAt(this.pos);
            if (code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09) {
                this.pos++;
                continue;
            }
            return;
        }
    }

    async peekNonWs() {
        await this.skipWhitespace();
        return this.peek();
    }

    async expect(ch) {
        await this.skipWhitespace();
        const got = await this.next();
        if (got !== ch) {
            this._fail(`Ожидался символ ${JSON.stringify(ch)}, получено ${JSON.stringify(got)}`);
        }
    }

    async _readStringToken() {
        const quote = await this.next();
        if (quote !== '"') this._fail('Ожидалась строка');

        const parts = [];
        for (;;) {
            if (!(await this._ensure())) this._fail('Неожиданный конец строки');

            const buf = this.buf;
            let i = this.pos;
            while (i < buf.length) {
                const code = buf.charCodeAt(i);
                if (code === 34 || code === 92 || code < 0x20) break;
                i++;
            }
            if (i > this.pos) {
                parts.push(buf.slice(this.pos, i));
                this.pos = i;
            }
            if (this.pos >= this.buf.length) continue;

            const ch = buf[this.pos++];
            if (ch === '"') return parts.join('');
            if (ch !== '\\') this._fail('Недопустимый управляющий символ в строке');

            const esc = await this.next();
            if (esc === null) this._fail('Незавершённая escape-последовательность');
            if (esc === '"' || esc === '\\' || esc === '/') {
                parts.push(esc);
            } else if (esc === 'b') {
                parts.push('\b');
            } else if (esc === 'f') {
                parts.push('\f');
            } else if (esc === 'n') {
                parts.push('\n');
            } else if (esc === 'r') {
                parts.push('\r');
            } else if (esc === 't') {
                parts.push('\t');
            } else if (esc === 'u') {
                let hex = '';
                for (let n = 0; n < 4; n++) {
                    const c = await this.next();
                    if (!isHex(c)) this._fail('Некорректная последовательность \\uXXXX');
                    hex += c;
                }
                parts.push(String.fromCharCode(parseInt(hex, 16)));
            } else {
                this._fail(`Некорректная escape-последовательность \\${esc}`);
            }
        }
    }

    async parseString() {
        await this.skipWhitespace();
        return this._readStringToken();
    }

    async readKey() {
        await this.skipWhitespace();
        const key = await this._readStringToken();
        await this.expect(':');
        return key;
    }

    async parseNumber() {
        await this.skipWhitespace();
        let raw = '';
        for (;;) {
            const ch = await this.peek();
            if (ch !== null && /[-+0-9.eE]/.test(ch)) {
                raw += await this.next();
            } else {
                break;
            }
        }
        if (!/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(raw)) {
            this._fail(`Некорректное число: ${raw || '(пусто)'}`);
        }
        return Number(raw);
    }

    async _consumeKeyword(word) {
        await this.skipWhitespace();
        for (const expected of word) {
            const got = await this.next();
            if (got !== expected) this._fail(`Ожидалось ${word}`);
        }
    }

    async parseValue(depth = 0) {
        if (depth > this.maxDepth) this._fail('Слишком большая вложенность JSON');
        const ch = await this.peekNonWs();
        if (ch === null) this._fail('Неожиданный конец файла');

        if (ch === '"') return this._readStringToken();
        if (ch === '{') {
            await this.expect('{');
            const obj = {};
            if ((await this.peekNonWs()) === '}') {
                await this.expect('}');
                return obj;
            }
            for (;;) {
                const key = await this.readKey();
                const value = await this.parseValue(depth + 1);
                setOwn(obj, key, value);
                const sep = await this.peekNonWs();
                if (sep === ',') {
                    await this.expect(',');
                    continue;
                }
                if (sep === '}') {
                    await this.expect('}');
                    return obj;
                }
                this._fail('Ожидалась запятая или закрывающая скобка объекта');
            }
        }
        if (ch === '[') {
            await this.expect('[');
            const arr = [];
            if ((await this.peekNonWs()) === ']') {
                await this.expect(']');
                return arr;
            }
            for (;;) {
                arr.push(await this.parseValue(depth + 1));
                const sep = await this.peekNonWs();
                if (sep === ',') {
                    await this.expect(',');
                    continue;
                }
                if (sep === ']') {
                    await this.expect(']');
                    return arr;
                }
                this._fail('Ожидалась запятая или закрывающая скобка массива');
            }
        }
        if (ch === 't') {
            await this._consumeKeyword('true');
            return true;
        }
        if (ch === 'f') {
            await this._consumeKeyword('false');
            return false;
        }
        if (ch === 'n') {
            await this._consumeKeyword('null');
            return null;
        }
        return this.parseNumber();
    }

    async consumeAssignmentPrefix(identifier) {
        await this.skipWhitespace();
        for (const expected of identifier) {
            const got = await this.next();
            if (got !== expected) this._fail(`Ожидалось начало ${identifier}`);
        }
        await this.expect('=');
    }

    async consumeOptionalSemicolon() {
        await this.skipWhitespace();
        if ((await this.peek()) === ';') await this.next();
    }

    async expectEnd() {
        await this.skipWhitespace();
        const ch = await this.peek();
        if (ch !== null) this._fail(`Лишние данные после JSON: ${JSON.stringify(ch)}`);
    }

    destroy() {
        if (this.iterator && typeof this.iterator.return === 'function') {
            try {
                const result = this.iterator.return();
                if (result && typeof result.catch === 'function') result.catch(() => {});
            } catch (_) {}
        }
    }
}

module.exports = {
    StreamingJsonReader,
    JsonStreamError,
};
