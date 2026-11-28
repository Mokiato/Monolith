type Handler = (data?: any) => void;

interface Bus {
    _handlers: Record<string, Handler[]>;
    on: (event: string, handler: Handler) => () => void;
    off: (event: string, handler: Handler) => void;
    emit: (event: string, data?: any) => void;
}

export const bus: Bus = {
    _handlers: {},
    on(event: string, handler: Handler): () => void {
        (this._handlers[event] = this._handlers[event] || []).push(handler);
        return () => this.off(event, handler);
    },
    off(event: string, handler: Handler): void {
        this._handlers[event] = (this._handlers[event] || []).filter(f => f !== handler);
    },
    emit(event: string, data?: any): void {
        (this._handlers[event] || []).slice().forEach(fn => {
            try { fn(data); } catch (e) { console.error('[bus handler]', event, e); }
        });
    }
};