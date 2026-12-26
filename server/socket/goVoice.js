const { spawn } = require('node:child_process');
const readline = require('node:readline');

function createGoVoice(binary, { activeRoomUsers, userIdMap, checkSocketRateLimit }) {
    if (!binary) return null;
    const child = spawn(binary, ['voice-worker'], {
        stdio: ['pipe', 'pipe', 'inherit'],
        env: { MEDIASOUP_ANNOUNCED_IP: process.env.MEDIASOUP_ANNOUNCED_IP }
    });
    let ready = false;
    let failed = false;
    const peers = new Map();
    const write = (event, id, room, data) => {
        if (!ready) return;
        if (child.stdin.writableLength > 1024 * 1024) return disable('voice backlog');
        child.stdin.write(JSON.stringify({ event, id, room, data }) + '\n');
    };
    function leave(socket, room) {
        const id = userIdMap.get(socket.id);
        if (peers.get(id)?.room !== room) return;
        peers.delete(id);
        socket.emit('goVoiceLeft', { roomId: room });
        write('leave', id, room);
    }
    function fallback(room) {
        for (const { socket, room: current } of peers.values()) {
            if (current !== room) continue;
            leave(socket, room);
            socket.emit('goVoiceFallback', { roomId: room });
        }
    }
    function disable(reason) {
        if (failed) return;
        failed = true;
        ready = false;
        console.error('[GoVoice] disabled:', reason);
        for (const { room } of peers.values()) fallback(room);
        child.kill();
    }
    child.on('error', disable);
    child.on('exit', code => disable('worker exited: ' + code));
    child.stdin.on('error', disable);
    readline.createInterface({ input: child.stdout }).on('line', line => {
        try {
            const { event, id, data } = JSON.parse(line);
            if (event === 'ready' && !failed) {
                ready = true;
                return;
            }
            const peer = peers.get(id);
            if (peer && activeRoomUsers.get(peer.room)?.has(id)) peer.socket.emit(event, data);
        } catch (error) {
            disable(error);
        }
    });

    function join(socket, room, name) {
        const id = userIdMap.get(socket.id);
        const users = activeRoomUsers.get(room);
        if (!ready || !users?.has(id)) return;
        const enabled = users.size === 1 ? name.startsWith('[Go] ')
            : [...users.keys()].some(key => peers.get(key)?.room === room);
        if (!enabled) return;
        if (socket.handshake.auth?.goVoice !== true) return fallback(room);
        peers.set(id, { socket, room });
        socket.emit('goVoiceRoom', { roomId: room });
        write('join', id, room);
    }
    function register(socket) {
        socket.on('voiceOffer', (data) => {
            const id = userIdMap.get(socket.id);
            const peer = peers.get(id);
            if (!peer || !activeRoomUsers.get(peer.room)?.has(id) || data?.roomId !== peer.room) return;
            const { roomId, sdp, sourceId, requestId } = data;
            if (typeof sdp !== 'string' || sdp.length > 16000 ||
                typeof requestId !== 'string' || requestId.length > 128 ||
                typeof sourceId !== 'string' || !activeRoomUsers.get(roomId).has(sourceId) ||
                !checkSocketRateLimit(socket, 'go-offer', 32)) return;
            write('voiceOffer', id, roomId, { roomId, sdp, sourceId, requestId });
        });
        socket.on('goVoiceFailed', data => {
            const peer = peers.get(userIdMap.get(socket.id));
            if (peer && data?.roomId === peer.room) fallback(peer.room);
        });
    }
    return { register, join, leave, isReady: () => ready };
}

module.exports = { createGoVoice };
