import { afterEach, expect, it, vi } from 'vitest';
import { GoSocket } from '../goSocket';

afterEach(() => vi.unstubAllGlobals());

it('matches join results by id and keeps unrelated errors out of the join callback', () => {
    vi.stubGlobal('WebSocket', class {
        send = vi.fn();
        close = vi.fn();
    });
    const socket = new GoSocket('http://localhost');
    socket.ws.onopen();
    const failed = vi.fn();
    const joined = vi.fn();
    socket.emit('joinRoom', { roomId: 'a', requestId: 1 }, failed);
    socket.emit('joinRoom', { roomId: 'b', requestId: 2 }, joined);
    expect(JSON.parse(socket.ws.send.mock.calls[1][0]).joinId).toBe(2);
    socket.receive({ event: 'roomError', data: { message: 'chat error' } });
    socket.receive({ event: 'roomJoined', data: { roomId: 'b', joinId: 2 } });
    expect(joined).toHaveBeenCalledWith({});
    expect(failed).not.toHaveBeenCalled();
    socket.receive({ event: 'roomError', data: { joinId: 1, message: 'locked' } });
    expect(failed).toHaveBeenCalledWith({ error: 'locked' });
    socket.receive({ event: 'voiceAvailable', data: 'peer' });
    expect(socket.sources.has('peer')).toBe(true);
    socket.receive({ event: 'me', data: 'self-id' });
    expect(socket.meId).toBe('self-id');
    const pendingJoin = vi.fn();
    socket.emit('joinRoom', { roomId: 'c', requestId: 3 }, pendingJoin);
    socket.disconnect();
    expect(pendingJoin).toHaveBeenCalledWith({ error: '连接已断开' });
    expect(socket.meId).toBe('');
    expect(socket.sources.size).toBe(0);
});
