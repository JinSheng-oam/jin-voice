const createLinkId = () => globalThis.crypto?.randomUUID?.() ||
    `${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;

const hasTurnServer = (iceServers = []) => iceServers.some((server) => {
    const urls = Array.isArray(server?.urls) ? server.urls : [server?.urls];
    return urls.some((url) => /^turns?:/i.test(String(url || '').trim()));
});

export class GoVoiceClient {
    links = new Map();

    constructor(socket, iceServers = []) {
        this.socket = socket;
        this.iceServers = iceServers;
    }

    get currentRoom() {
        return this.socket.goSources ? this.socket.goRoom : this.socket.room;
    }

    isActiveFor(roomId, me) {
        return this.room === roomId && this.me === me && this.currentRoom === roomId;
    }

    async joinRoom(room, me) {
        if (this.currentRoom !== room) throw new Error('尚未确认房间');
        this.room = room;
        this.me = me;
        this.socket.on('voiceAvailable', this.subscribe);
        this.socket.on('voiceEnded', this.closeLink);
        this.socket.on('voiceAnswer', this.answer);
        this.socket.on('voiceError', this.failure);
        for (const source of this.socket.goSources ?? this.socket.sources) this.subscribe(source);
    }

    answer = ({ sourceId, requestId, sdp }) => {
        const link = this.links.get(sourceId);
        if (link?.id !== requestId) return;
        link.pc.setRemoteDescription({ type: 'answer', sdp }).catch(error => this.fail(sourceId, link, error));
    };

    failure = ({ requestId, message }) => {
        for (const [source, link] of this.links) {
            if (link.id === requestId) this.fail(source, link, new Error(message));
        }
    };

    fail(source, link, error) {
        if (this.links.get(source) !== link) return;
        this.closeLink(source);
        if (source === this.me) {
            if (this.socket.goRoom === this.room) this.socket.emit('goVoiceFailed', { roomId: this.room });
            this.onTransportFailure?.('发送');
        } else {
            this.onSubscriptionError?.(source, error);
        }
    }

    closeLink = source => {
        const link = this.links.get(source);
        if (!link) return;
        this.links.delete(source);
        clearTimeout(link.timer);
        clearTimeout(link.gatherTimer);
        link.pc.close();
        if (source === this.me) this.producer = null;
        else this.onConsumerClosed?.(source, link.id);
    };

    subscribe = source => {
        if (source === this.me || this.links.has(source) || this.room !== this.currentRoom) return;
        this.negotiate(source).catch(error => this.onSubscriptionError?.(source, error));
    };

    async negotiate(source, track) {
        const pc = new RTCPeerConnection({ iceServers: this.iceServers });
        const link = { id: createLinkId(), pc };
        const turnConfigured = hasTurnServer(this.iceServers);
        this.links.set(source, link);
        link.timer = setTimeout(() => this.fail(source, link, new Error('语音协商超时')), 10000);
        pc.onconnectionstatechange = () => {
            if (pc.connectionState === 'connected') clearTimeout(link.timer);
            if (pc.connectionState === 'failed') this.fail(source, link, new Error('语音连接失败'));
        };
        try {
            if (track) {
                link.sender = pc.addTransceiver(track, { direction: 'sendonly' }).sender;
            } else {
                pc.addTransceiver('audio', { direction: 'recvonly' });
                pc.ontrack = e => {
                    if (this.links.get(source) === link) this.onNewConsumer?.(source, link.id, e.track);
                };
            }
            await pc.setLocalDescription(await pc.createOffer());
            let sent = false;
            let hasCandidate = false;
            let hasRelayCandidate = false;
            const send = (force = false) => {
                if (sent || this.links.get(source) !== link) return;
                if (!force && pc.iceGatheringState !== 'complete') return;
                const sdp = pc.localDescription?.sdp;
                if (!sdp) return;
                sent = true;
                clearTimeout(link.gatherTimer);
                pc.onicegatheringstatechange = null;
                pc.onicecandidate = null;
                this.socket.emit('voiceOffer', {
                    sourceId: source, requestId: link.id, roomId: this.room, sdp
                });
            };
            const scheduleSend = (delay) => {
                clearTimeout(link.gatherTimer);
                link.gatherTimer = setTimeout(() => send(true), delay);
            };
            pc.onicegatheringstatechange = () => send(false);
            pc.onicecandidate = (event) => {
                if (!event.candidate) {
                    send(true);
                    return;
                }
                const candidateText = String(event.candidate.candidate || '');
                if (turnConfigured && !hasRelayCandidate && /\btyp\s+relay\b/i.test(candidateText)) {
                    hasRelayCandidate = true;
                    scheduleSend(250);
                    return;
                }
                if (!hasCandidate) {
                    hasCandidate = true;
                    scheduleSend(turnConfigured ? 2500 : 600);
                }
            };
            scheduleSend(turnConfigured ? 3500 : 1500);
            send(false);
        } catch (error) {
            this.fail(source, link, error);
        }
    }

    async syncProducer(stream, muted) {
        const track = stream.getAudioTracks()[0];
        if (!track || !this.room) return;
        const link = this.links.get(this.me);
        if (!link) {
            // The audio pipeline owns the track. Never stop it or override a closed voice gate.
            this.producer = {
                track,
                paused: false,
                pause() { this.paused = true; this.track.enabled = false; },
                resume() { this.paused = false; this.track.enabled = true; }
            };
            if (muted || !track.enabled) this.producer.pause();
            await this.negotiate(this.me, track);
            return;
        }
        const producer = this.producer;
        producer.track = track;
        if (muted || !track.enabled) producer.pause();
        else producer.paused = false;
        if (link.sender.track !== track) await link.sender.replaceTrack(track);
    }

    getDebugState() {
        return {
            engine: 'go-pion',
            room: this.room || null,
            me: this.me || null,
            producerPaused: Boolean(this.producer?.paused),
            links: Array.from(this.links.entries()).map(([sourceId, link]) => {
                const track = sourceId === this.me ? link.sender?.track : null;
                return {
                    sourceId,
                    direction: sourceId === this.me ? 'sendonly' : 'recvonly',
                    connectionState: link.pc?.connectionState || 'unknown',
                    iceConnectionState: link.pc?.iceConnectionState || 'unknown',
                    iceGatheringState: link.pc?.iceGatheringState || 'unknown',
                    trackReadyState: track?.readyState || null,
                    trackEnabled: typeof track?.enabled === 'boolean' ? track.enabled : null,
                    trackMuted: typeof track?.muted === 'boolean' ? track.muted : null
                };
            })
        };
    }

    leaveRoom() {
        this.socket.off('voiceAvailable', this.subscribe);
        this.socket.off('voiceEnded', this.closeLink);
        this.socket.off('voiceAnswer', this.answer);
        this.socket.off('voiceError', this.failure);
        for (const source of this.links.keys()) this.closeLink(source);
        this.room = null;
    }
}
