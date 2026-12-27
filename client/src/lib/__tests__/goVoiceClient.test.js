import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoVoiceClient } from '../goVoiceClient';

describe('GoVoiceClient ICE gathering fallback', () => {
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it('emits voiceOffer after candidates settle even when iceGatheringState stays gathering', async () => {
        vi.useFakeTimers();
        const listeners = new Map();
        const socket = {
            room: 'room-1',
            sources: new Set(),
            on(name, fn) { listeners.set(name, fn); },
            off(name) { listeners.delete(name); },
            emit: vi.fn()
        };

        let lastPc;
        vi.stubGlobal('RTCPeerConnection', class {
            constructor() {
                lastPc = this;
                this.iceGatheringState = 'gathering';
                this.localDescription = null;
            }
            addTransceiver() { return { sender: { track: null, replaceTrack: vi.fn() } }; }
            async createOffer() { return { type: 'offer', sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n' }; }
            async setLocalDescription(desc) { this.localDescription = desc; }
            close() { this.closed = true; }
        });

        const client = new GoVoiceClient(socket, []);
        await client.joinRoom('room-1', 'me');
        const promise = client.negotiate('peer-1');
        await Promise.resolve();
        await Promise.resolve();

        lastPc.onicecandidate({ candidate: { candidate: 'candidate:1 1 udp 1 192.168.1.3 5000 typ host' } });
        expect(socket.emit).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(600);
        await promise;

        expect(socket.emit).toHaveBeenCalledTimes(1);
        expect(socket.emit).toHaveBeenCalledWith('voiceOffer', expect.objectContaining({
            roomId: 'room-1',
            sourceId: 'peer-1',
            sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n'
        }));

        client.leaveRoom();
        expect(lastPc.closed).toBe(true);
    });
});
