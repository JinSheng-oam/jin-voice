import { GoVoiceClient } from './goVoiceClient';

export class GoSocket {
    listeners = new Map();
    sources = new Set();
    connected = false;
    meId = '';
    joins = new Map();
    pending = new Map();
    sequence = 0;
    retry = 0;

    get active() {
        return Boolean(this.ws);
    }

    constructor(origin, guestId) {
        this.guestId = guestId;
        this.url = new URL('/socket.io/go', origin);
        this.url.protocol = this.url.protocol === 'https:' ? 'wss:' : 'ws:';
        this.connect();
    }

    createVoiceClient(servers) {
        return new GoVoiceClient(this, servers || []);
    }

    on(name, fn) {
        if (!this.listeners.has(name)) this.listeners.set(name, new Set());
        this.listeners.get(name).add(fn);
        return this;
    }

    off(name, fn) {
        this.listeners.get(name)?.delete(fn);
        return this;
    }

    notify(name, data) {
        for (const fn of [...(this.listeners.get(name) || [])]) fn(data);
    }

    emit(event, data, callback) {
        const wsReady = this.ws && (typeof this.ws.readyState !== 'number' || this.ws.readyState === WebSocket.OPEN);
        if (!this.connected || !wsReady) {
            callback?.({ error: '连接已断开' });
            return;
        }
        let joinId;
        let ack;
        if (event === 'joinRoom') {
            joinId = data.requestId;
            this.joins.set(joinId, callback);
            data = { roomId: data.roomId, password: data.password };
        } else if (callback) {
            ack = ++this.sequence;
            const timer = setTimeout(() => this.finish(ack, { error: '操作超时' }), 10000);
            this.pending.set(ack, { timer, callback });
        }
        try {
            this.ws.send(JSON.stringify({ event, data, joinId, ack }));
        } catch (error) {
            if (joinId !== undefined) this.joins.delete(joinId);
            if (ack !== undefined) this.finish(ack, { error: error?.message || '发送失败' });
            else callback?.({ error: error?.message || '发送失败' });
        }
    }

    finish(id, response) {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.callback(response);
    }

    receive({ event, data }) {
        if (event === 'me') this.meId = data || '';
        if (event === 'ack') return this.finish(data.id, data);
        if (event === 'removedFromRoom' || event === 'roomDeleted') {
            this.room = null;
            this.sources.clear();
        }
        if (event === 'roomsUpdated') data = data.map(room => ({ ...room, roomId: room.id }));
        if (event === 'roomUsers') return this.notify('userJoinedRoom', { users: data });
        if (event === 'roomJoined' || event === 'roomLeft') {
            this.sources.clear();
            this.room = data?.roomId;
            if (event === 'roomJoined' && data.joinId) {
                data.requestId = data.joinId;
                this.joins.get(data.joinId)?.({});
                this.joins.delete(data.joinId);
            }
        }
        if (event === 'roomError' && data.joinId) {
            this.joins.get(data.joinId)?.({ error: data.message });
            this.joins.delete(data.joinId);
        }
        if (event === 'voiceAvailable') this.sources.add(data);
        if (event === 'voiceEnded') this.sources.delete(data);
        this.notify(event, data);
    }

    connect() {
        if (this.ws) return;
        clearTimeout(this.timer);
        const ws = new WebSocket(this.url, this.guestId || []);
        this.ws = ws;
        ws.onopen = () => {
            if (this.ws !== ws) return;
            this.retry = 0;
            this.connected = true;
            this.notify('connect');
        };
        ws.onmessage = ({ data }) => {
            if (this.ws !== ws) return;
            let packet;
            try {
                packet = JSON.parse(data);
            } catch (error) {
                this.notify('connect_error', error);
                ws.close();
                return;
            }
            this.receive(packet);
        };
        ws.onclose = () => {
            if (this.ws !== ws) return;
            this.disconnect();
            this.timer = setTimeout(() => this.connect(), Math.min(10000, 500 * 2 ** this.retry++));
        };
    }

    disconnect() {
        clearTimeout(this.timer);
        const ws = this.ws;
        this.ws = null;
        ws?.close();
        this.sources.clear();
        for (const [id, cb] of this.joins.entries()) {
            this.joins.delete(id);
            cb?.({ error: '连接已断开' });
        }
        for (const id of this.pending.keys()) this.finish(id, { error: '连接已断开' });
        this.room = null;
        this.meId = '';
        const wasConnected = this.connected;
        this.connected = false;
        if (wasConnected) this.notify('disconnect');
    }
}
