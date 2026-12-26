import { GoVoiceClient } from './goVoiceClient';

export class GoSocket {
    listeners = new Map();
    sources = new Set();
    connected = false;
    joins = new Map();
    retry = 0;

    constructor(origin) {
        this.url = new URL('/ws', origin);
        this.url.protocol = this.url.protocol === 'https:' ? 'wss:' : 'ws:';
        this.connect();
    }

    createVoiceClient() {
        return new GoVoiceClient(this);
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
        if (!this.connected) {
            callback?.({ error: '连接已断开' });
            return;
        }
        let joinId;
        if (event === 'joinRoom') {
            joinId = data.requestId;
            this.joins.set(joinId, callback);
            data = { roomId: data.roomId, password: data.password };
        } else if (callback) {
            callback({ error: 'Go 实验服务尚不支持此操作' });
            return;
        }
        this.ws.send(JSON.stringify({ event, data, joinId }));
    }

    receive({ event, data }) {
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
        const ws = new WebSocket(this.url);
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
        this.joins.clear();
        this.room = null;
        const wasConnected = this.connected;
        this.connected = false;
        if (wasConnected) this.notify('disconnect');
    }
}
