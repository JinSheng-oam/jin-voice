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

    it('isolates single-peer receive voiceError without triggering global transport failure', async () => {
        const listeners = new Map();
        const socket = {
            room: 'room-1',
            goRoom: 'room-1',
            sources: new Set(),
            on(name, fn) { listeners.set(name, fn); },
            off(name) { listeners.delete(name); },
            emit: vi.fn()
        };
        vi.stubGlobal('RTCPeerConnection', class {
            constructor() { this.iceGatheringState = 'complete'; this.localDescription = { sdp: 'v=0\r\nm=audio\r\n' }; }
            addTransceiver() { return { sender: { track: null, replaceTrack: vi.fn() } }; }
            async createOffer() { return { type: 'offer', sdp: 'v=0\r\nm=audio\r\n' }; }
            async setLocalDescription(desc) { this.localDescription = desc; }
            close() {}
        });

        const client = new GoVoiceClient(socket, []);
        const onTransportFailure = vi.fn();
        const onSubscriptionError = vi.fn();
        client.onTransportFailure = onTransportFailure;
        client.onSubscriptionError = onSubscriptionError;
        await client.joinRoom('room-1', 'me');
        await client.negotiate('peer-2');
        const linkId = client.links.get('peer-2').id;
        client.failure({ requestId: linkId, message: 'No matching room or source.' });

        expect(onSubscriptionError).toHaveBeenCalledTimes(1);
        expect(onTransportFailure).not.toHaveBeenCalled();
        expect(socket.emit).not.toHaveBeenCalledWith('goVoiceFailed', expect.anything());
        client.leaveRoom();
    });

    it('waits longer for TURN relay candidates before sending offer', async () => {
        vi.useFakeTimers();
        const socket = {
            room: 'room-1',
            sources: new Set(),
            on() {},
            off() {},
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
            async createOffer() { return { type: 'offer', sdp: 'v=0\r\nm=audio\r\n' }; }
            async setLocalDescription(desc) { this.localDescription = desc; }
            close() {}
        });

        const client = new GoVoiceClient(socket, [{ urls: 'turn:example.com:3478', username: 'u', credential: 'p' }]);
        await client.joinRoom('room-1', 'me');
        const promise = client.negotiate('peer-turn');
        await Promise.resolve();
        await Promise.resolve();

        lastPc.onicecandidate({ candidate: { candidate: 'candidate:1 1 udp 1 192.168.1.3 5000 typ host' } });
        await vi.advanceTimersByTimeAsync(700);
        expect(socket.emit).not.toHaveBeenCalled();

        lastPc.onicecandidate({ candidate: { candidate: 'candidate:2 1 udp 1 203.0.113.5 49160 typ relay' } });
        await vi.advanceTimersByTimeAsync(250);
        await promise;
        expect(socket.emit).toHaveBeenCalledTimes(1);
        client.leaveRoom();
    });
});
