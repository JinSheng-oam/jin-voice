const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
jest.mock('node:child_process', () => ({ spawn: jest.fn() }));
const { spawn } = require('node:child_process');
const { createGoVoice } = require('../socket/goVoice');

test('only active Go peers can signal and a legacy join falls back for the room', () => {
    const worker = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: jest.fn() });
    spawn.mockReturnValue(worker);
    const users = new Map([['a', {}]]);
    const hub = createGoVoice('worker', {
        activeRoomUsers: new Map([['r', users]]),
        userIdMap: new Map([['a', 'a'], ['b', 'b']]),
        checkSocketRateLimit: () => true
    });
    worker.stdout.write('{"event":"ready"}\n');
    const a = Object.assign(new EventEmitter(), { id: 'a', handshake: { auth: { goVoice: true } } });
    const fallback = jest.fn();
    a.on('goVoiceFallback', fallback);
    hub.register(a);
    hub.join(a, 'r', 'default');
    expect(worker.stdin.read()).toBeNull();
    hub.join(a, 'r', '[Go] test');
    expect(JSON.parse(worker.stdin.read()).event).toBe('join');
    a.emit('voiceOffer', { roomId: 'r', sourceId: 'x', requestId: 'req', sdp: 'audio' });
    expect(worker.stdin.read()).toBeNull();
    users.set('b', {});
    hub.join({ id: 'b', handshake: {} }, 'r', '[Go] test');
    expect(fallback).toHaveBeenCalledWith({ roomId: 'r' });
    expect(JSON.parse(worker.stdin.read()).event).toBe('leave');
    worker.stdout.end();
});
