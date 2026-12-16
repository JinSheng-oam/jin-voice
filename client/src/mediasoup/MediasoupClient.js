// mediasoup SFU 客户端模块
// 管理与 mediasoup 服务器的连接

import { Device } from 'mediasoup-client';
import { createIceServers } from '../lib/connectionConfig';
import {
    calculateLossRate,
    classifyInboundAudioQuality,
    createAudioAdaptationState,
    updateAudioAdaptation
} from '../lib/audioNetwork';

// ICE Servers 配置 (STUN + TURN)
// 用于 NAT 穿透，确保跨网络环境可连接
const getIceServers = () => createIceServers().iceServers;

class MediasoupClient {
    constructor(socket, iceServers = null) {
        this.socket = socket;
        this.iceServers = Array.isArray(iceServers) ? iceServers : null;
        this.device = null;
        this.sendTransport = null;
        this.recvTransport = null;
        this.producer = null;
        this.consumers = new Map(); // Map<producerId, { consumer, peerId }>
        this.pendingConsumerIds = new Map();
        this.consumerRetries = new Map();
        this.roomId = null;
        this.peerId = null;
        this.onNewConsumer = null; // 回调：新的音频源
        this.onConsumerClosed = null; // 回调：音频源关闭
        this._onNewProducer = null;
        this._onProducerClosed = null;
        this._sessionId = 0;
        this._isClosed = false;
        this._isJoining = false;
        this._isJoined = false;
        this._producePromise = null;
        this._sfuSessionId = null;
        this._audioNetworkState = {
            profile: 'good',
            maxBitrate: 96000,
            roundTripTime: 0,
            lossRate: 0,
            packetsSent: 0,
            packetsLost: 0,
            lastUpdatedAt: 0,
            lastError: null
        };
        this._audioAdaptationState = createAudioAdaptationState();
        this._consumerQualityPrevious = new Map();
        this._audioQualityState = {
            level: 'idle',
            jitterMs: 0,
            jitterBufferMs: 0,
            concealmentRate: 0,
            packetsDiscarded: 0,
            peerCount: 0,
            lastUpdatedAt: 0,
            lastError: null
        };
    }

    // 初始化 Device 并加载 Router 能力
    async joinRoom(roomId, peerId) {
        const sessionId = ++this._sessionId;
        const sfuSessionId = globalThis.crypto?.randomUUID?.() ||
            `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        this._isClosed = false;
        this._isJoining = true;
        this._isJoined = false;
        this.roomId = roomId;
        this.peerId = peerId;
        this._sfuSessionId = sfuSessionId;

        try {
            const { rtpCapabilities, error } = await this._request('startSfuSession', {
                roomId,
                sfuSessionId
            });
            this._assertActive(sessionId);
            if (error) throw new Error(error);

            this.device = new Device();
            await this.device.load({ routerRtpCapabilities: rtpCapabilities });
            this._assertActive(sessionId);

            await this._createSendTransport(sessionId);
            await this._createRecvTransport(sessionId);
            this._assertActive(sessionId);

            this._detachRoomListeners();

            this._onNewProducer = ({ peerId: producerPeerId, producerId }) => {
                this._subscribe(producerId, producerPeerId);
            };

            this._onProducerClosed = ({ producerId }) => {
                this._closeConsumer(producerId);
            };

            this.socket.on('newProducer', this._onNewProducer);
            this.socket.on('producerClosed', this._onProducerClosed);

            const { producers, error: producersError } = await this._request('getProducers', {
                roomId,
                sfuSessionId
            });
            this._assertActive(sessionId);
            if (producersError) throw new Error(producersError);

            this._isJoining = false;
            this._isJoined = true;
            // A slow receiver must not hold up the local microphone.
            for (const { peerId: producerPeerId, producerId } of producers) {
                this._subscribe(producerId, producerPeerId);
            }
        } catch (error) {
            if (this._sessionId === sessionId) {
                this._isJoining = false;
            }
            throw error;
        }
    }

    // 开始发送本地音频
    async produce(stream) {
        if (this._producePromise) return this._producePromise;
        if (!this.sendTransport) throw new Error('Send transport not ready');

        const track = stream.getAudioTracks()[0];
        if (!track) throw new Error('No audio track in stream');
        if (track.readyState === 'ended') throw new Error('Audio track is already ended');

        const sessionId = this._sessionId;
        const sendTransport = this.sendTransport;
        this._assertActive(sessionId);

        this._producePromise = sendTransport.produce({
            track,
            // The capture pipeline owns this track across SFU reconnects.
            stopTracks: false,
            codecOptions: {
                opusStereo: false,
                // Voice activation already handles intentional silence. Keeping Opus active
                // avoids clipped word starts and level pumping around quiet speech.
                opusDtx: false,
                opusFec: true,   // 开启 FEC，提升抗丢包能力
                opusNack: true,  // 开启 NACK
                opusPtime: 20,
                opusMaxAverageBitrate: 96000,
                opusCbr: false
            },
            encodings: [
                { maxBitrate: 96000 }
            ]
        }).then((producer) => {
            if (!this._isActive(sessionId) || this.sendTransport !== sendTransport) {
                producer.close();
                throw new Error('Send transport was replaced before produce completed.');
            }

            this.producer = producer;
            return producer;
        }).finally(() => {
            this._producePromise = null;
        });

        const producer = await this._producePromise;

        producer.on('transportclose', () => {
            if (this.producer === producer) {
                this.producer = null;
            }
        });

        return producer.id;
    }

    syncProducer(stream, isMuted) {
        this._desiredProducer = { stream, isMuted };
        if (this._syncProducerPromise) return this._syncProducerPromise;
        const sessionId = this._sessionId;
        let handled = null;
        this._syncProducerPromise = (async () => {
            while (this._isActive(sessionId)) {
                const desired = this._desiredProducer;
                handled = desired;
                const track = desired.stream?.getAudioTracks?.()[0];
                if (!track || track.readyState === 'ended') {
                    this.producer?.pause();
                    return;
                }
                if (!this.producer) {
                    if (desired.isMuted && !this._producePromise) return;
                    try {
                        await this.produce(desired.stream);
                    } catch (error) {
                        if (this._desiredProducer !== desired && this._isActive(sessionId)) continue;
                        throw error;
                    }
                    continue;
                }
                const producer = this.producer;
                if (producer.track !== track) await producer.replaceTrack({ track });
                if (!this._isActive(sessionId)) return;
                if (this._desiredProducer !== desired) continue;
                if (desired.isMuted) producer.pause();
                else producer.resume();
                return;
            }
        })().finally(() => {
            this._syncProducerPromise = null;
            if (this._isActive(sessionId) && this._desiredProducer !== handled) {
                const latest = this._desiredProducer;
                return this.syncProducer(latest.stream, latest.isMuted);
            }
        });
        return this._syncProducerPromise;
    }

    async adaptAudioBitrate() {
        const producer = this.producer;
        if (!producer || producer.closed || !producer.rtpSender) return;

        try {
            const stats = await producer.getStats();
            let outbound = null;
            let remoteInbound = null;
            stats.forEach((report) => {
                if (report.type === 'outbound-rtp' && !report.isRemote && (report.kind === 'audio' || report.mediaType === 'audio')) {
                    outbound = report;
                } else if (report.type === 'remote-inbound-rtp' && (report.kind === 'audio' || report.mediaType === 'audio')) {
                    remoteInbound = report;
                }
            });

            if (!outbound) return;
            const packetsSent = Number(outbound.packetsSent) || 0;
            const packetsLost = Number(remoteInbound?.packetsLost) || 0;
            const lossRate = Number.isFinite(remoteInbound?.fractionLost)
                ? Math.max(0, Number(remoteInbound.fractionLost))
                : calculateLossRate({
                    packetsSent,
                    packetsLost,
                    previousPacketsSent: this._audioNetworkState.packetsSent,
                    previousPacketsLost: this._audioNetworkState.packetsLost
                });
            const roundTripTime = Math.max(0, Number(remoteInbound?.roundTripTime) || 0);
            this._audioAdaptationState = updateAudioAdaptation(this._audioAdaptationState, {
                roundTripTime,
                lossRate,
                now: Date.now()
            });
            const profile = this._audioAdaptationState.profile;

            if (profile.maxBitrate !== this._audioNetworkState.maxBitrate) {
                const parameters = producer.rtpSender.getParameters();
                if (parameters.encodings?.length) {
                    parameters.encodings[0].maxBitrate = profile.maxBitrate;
                    await producer.rtpSender.setParameters(parameters);
                }
            }

            this._audioNetworkState = {
                profile: profile.name,
                maxBitrate: profile.maxBitrate,
                roundTripTime,
                lossRate,
                smoothedRoundTripTime: this._audioAdaptationState.smoothedRoundTripTime,
                smoothedLossRate: this._audioAdaptationState.smoothedLossRate,
                packetsSent,
                packetsLost,
                lastUpdatedAt: Date.now(),
                lastError: null
            };
        } catch (error) {
            this._audioNetworkState = {
                ...this._audioNetworkState,
                lastUpdatedAt: Date.now(),
                lastError: error?.message || String(error)
            };
        }
    }

    async collectInboundAudioQuality() {
        if (!this.consumers.size) {
            this._audioQualityState = {
                level: 'idle', jitterMs: 0, jitterBufferMs: 0, concealmentRate: 0,
                packetsDiscarded: 0, peerCount: 0, lastUpdatedAt: Date.now(), lastError: null
            };
            return this._audioQualityState;
        }

        try {
            const samples = await Promise.all(Array.from(this.consumers.entries(), async ([producerId, entry]) => {
                const stats = await entry.consumer.getStats();
                let inbound = null;
                stats.forEach((report) => {
                    if (report.type === 'inbound-rtp' && (report.kind === 'audio' || report.mediaType === 'audio')) {
                        inbound = report;
                    }
                });
                if (!inbound) return null;

                const previous = this._consumerQualityPrevious.get(producerId) || {};
                const totalSamples = Math.max(0, Number(inbound.totalSamplesReceived) || 0);
                const concealedSamples = Math.max(0, Number(inbound.concealedSamples) || 0);
                const emittedCount = Math.max(0, Number(inbound.jitterBufferEmittedCount) || 0);
                const jitterBufferDelay = Math.max(0, Number(inbound.jitterBufferDelay) || 0);
                const packetsDiscarded = Math.max(0, Number(inbound.packetsDiscarded) || 0);
                const totalDelta = Math.max(0, totalSamples - (previous.totalSamples || 0));
                const concealedDelta = Math.max(0, concealedSamples - (previous.concealedSamples || 0));
                const emittedDelta = Math.max(0, emittedCount - (previous.emittedCount || 0));
                const bufferDelayDelta = Math.max(0, jitterBufferDelay - (previous.jitterBufferDelay || 0));
                const discardedDelta = Math.max(0, packetsDiscarded - (previous.packetsDiscarded || 0));

                this._consumerQualityPrevious.set(producerId, {
                    totalSamples, concealedSamples, emittedCount, jitterBufferDelay, packetsDiscarded
                });

                return {
                    jitterMs: Math.max(0, Number(inbound.jitter) || 0) * 1000,
                    jitterBufferMs: emittedDelta ? bufferDelayDelta / emittedDelta * 1000 : 0,
                    concealmentRate: totalDelta ? concealedDelta / totalDelta : 0,
                    packetsDiscarded: discardedDelta
                };
            }));
            const validSamples = samples.filter(Boolean);
            if (!validSamples.length) return this._audioQualityState;

            const aggregate = validSamples.reduce((result, sample) => ({
                jitterMs: Math.max(result.jitterMs, sample.jitterMs),
                jitterBufferMs: Math.max(result.jitterBufferMs, sample.jitterBufferMs),
                concealmentRate: Math.max(result.concealmentRate, sample.concealmentRate),
                packetsDiscarded: result.packetsDiscarded + sample.packetsDiscarded
            }), { jitterMs: 0, jitterBufferMs: 0, concealmentRate: 0, packetsDiscarded: 0 });

            this._audioQualityState = {
                ...aggregate,
                level: classifyInboundAudioQuality(aggregate),
                peerCount: validSamples.length,
                lastUpdatedAt: Date.now(),
                lastError: null
            };
            return this._audioQualityState;
        } catch (error) {
            this._audioQualityState = {
                ...this._audioQualityState,
                lastUpdatedAt: Date.now(),
                lastError: error?.message || String(error)
            };
            return this._audioQualityState;
        }
    }

    // 订阅其他人的音频
    _subscribe(producerId, peerId, attempt = 0) {
        if (this._isClosed || this.consumerRetries.has(producerId)) return;
        const session = this._sessionId;
        this.consumeProducer(producerId, peerId).catch(error => {
            if (!this._isActive(session) || this.consumers.has(producerId)) return;
            if (attempt >= 2) {
                this.onSubscriptionError?.(peerId, error);
                return;
            }
            const timer = setTimeout(() => {
                this.consumerRetries.delete(producerId);
                if (this._isActive(session)) this._subscribe(producerId, peerId, attempt + 1);
            }, 700 * (attempt + 1));
            this.consumerRetries.set(producerId, timer);
        });
    }

    async consumeProducer(producerId, producerPeerId) {
        if (!this.recvTransport) return;
        if (this.consumers.has(producerId) || this.pendingConsumerIds.has(producerId)) {
            return;
        }

        const request = Symbol();
        this.pendingConsumerIds.set(producerId, request);
        const isPending = () => this.pendingConsumerIds.get(producerId) === request;
        const sessionId = this._sessionId;
        const sfuSessionId = this._sfuSessionId;
        const recvTransport = this.recvTransport;

        try {
            const { id, kind, rtpParameters, error } = await this._request('consume', {
                roomId: this.roomId,
                sfuSessionId,
                transportId: recvTransport.id,
                producerId,
                rtpCapabilities: this.device.rtpCapabilities
            });

            if (!isPending()) return;
            if (error) throw new Error(error);

            this._assertActive(sessionId);
            if (this.recvTransport !== recvTransport || this._sfuSessionId !== sfuSessionId) {
                throw new Error('Receive transport was replaced before consume completed.');
            }

            const consumer = await recvTransport.consume({
                id,
                producerId,
                kind,
                rtpParameters
            });

            if (
                !isPending() ||
                !this._isActive(sessionId) ||
                this.recvTransport !== recvTransport ||
                this._sfuSessionId !== sfuSessionId
            ) {
                consumer.close();
                return;
            }

            // 移除内置 Audio 元素创建逻辑，改为将 Track 传递给上层处理 (SocketContext)
            // 这样可以复用应用统一的 AudioContext 管道 (支持音量调节、静音等)
            const track = consumer.track;

            this.consumers.set(producerId, { consumer, peerId: producerPeerId });

            if (this.onNewConsumer) {
                this.onNewConsumer(producerPeerId, producerId, track);
            }



            consumer.on('transportclose', () => {
                this._closeConsumer(producerId);
            });
        } catch (error) {
            if (isPending() && this._isActive(sessionId)) throw error;
        } finally {
            if (isPending()) this.pendingConsumerIds.delete(producerId);
        }
    }

    // 离开房间
    leaveRoom() {
        const closingRoomId = this.roomId;
        const closingSfuSessionId = this._sfuSessionId;
        this._sessionId += 1;
        this._isClosed = true;
        this._isJoining = false;
        this._isJoined = false;

        // 关闭所有 consumer
        for (const [producerId] of this.consumers) {
            this._closeConsumer(producerId);
        }

        // 关闭 producer
        if (this.producer) {
            this.producer.close();
            this.producer = null;
        }

        // 关闭 transports
        if (this.sendTransport) {
            this.sendTransport.close();
            this.sendTransport = null;
        }
        if (this.recvTransport) {
            this.recvTransport.close();
            this.recvTransport = null;
        }

        this.roomId = null;
        this.device = null;
        this._sfuSessionId = null;
        this._audioNetworkState = {
            ...this._audioNetworkState,
            profile: 'good',
            maxBitrate: 96000,
            packetsSent: 0,
            packetsLost: 0,
            lastUpdatedAt: 0,
            lastError: null
        };
        this._audioAdaptationState = createAudioAdaptationState();
        this._consumerQualityPrevious.clear();
        this._audioQualityState = {
            level: 'idle', jitterMs: 0, jitterBufferMs: 0, concealmentRate: 0,
            packetsDiscarded: 0, peerCount: 0, lastUpdatedAt: 0, lastError: null
        };
        this.pendingConsumerIds.clear();
        for (const timer of this.consumerRetries.values()) clearTimeout(timer);
        this.consumerRetries.clear();

        this._detachRoomListeners();

        if (closingRoomId && closingSfuSessionId && this.socket?.connected) {
            this.socket.emit('closeSfuSession', {
                roomId: closingRoomId,
                sfuSessionId: closingSfuSessionId
            });
        }
    }

    // === 私有方法 ===

    async _createSendTransport(sessionId) {
        const transportInfo = await this._request('createWebRtcTransport', {
            roomId: this.roomId,
            sfuSessionId: this._sfuSessionId,
            type: 'send'
        });

        if (transportInfo.error) throw new Error(transportInfo.error);
        this._assertActive(sessionId);

        // 获取 ICE Servers
        const iceServers = Array.isArray(this.iceServers) && this.iceServers.length > 0
            ? this.iceServers
            : getIceServers();

        // 关键：创建发送 Transport
        const sendTransport = this.device.createSendTransport({
            ...transportInfo,
            iceServers,
            iceTransportPolicy: 'all', // 允许所有类型 (relay/srflx/host)
        });
        this.sendTransport = sendTransport;

        // 监听 Connect 事件 (DTLS 握手)
        sendTransport.on('connect', async ({ dtlsParameters }, callback, errback) => {
            try {
                this._assertActive(sessionId);
                if (this.sendTransport !== sendTransport) {
                    throw new Error('Send transport is no longer active.');
                }

                // 强制设置 DTLS 角色为 client，确保与服务端的 server/auto 角色握手成功
                // 虽然 mediasoup-client 默认就是 client，但显式声明更安全
                dtlsParameters.role = 'client';

                const response = await this._request('connectTransport', {
                    roomId: this.roomId,
                    sfuSessionId: this._sfuSessionId,
                    transportId: sendTransport.id,
                    dtlsParameters
                });
                this._assertActive(sessionId);
                if (this.sendTransport !== sendTransport) {
                    throw new Error('Send transport is no longer active.');
                }
                if (response.error) throw new Error(response.error);
                callback();
            } catch (err) {
                if (this._isActive(sessionId) && this.sendTransport === sendTransport) {
                    console.error('[MediasoupClient] Send Transport connect failed:', err);
                }
                errback(err);
            }
        });

        // 监听 Produce 事件
        sendTransport.on('produce', async ({ kind, rtpParameters }, callback, errback) => {
            try {
                this._assertActive(sessionId);
                if (this.sendTransport !== sendTransport) {
                    throw new Error('Send transport is no longer active.');
                }

                const { id, error } = await this._request('produce', {
                    roomId: this.roomId,
                    sfuSessionId: this._sfuSessionId,
                    transportId: sendTransport.id,
                    kind,
                    rtpParameters
                });
                this._assertActive(sessionId);
                if (this.sendTransport !== sendTransport) {
                    throw new Error('Send transport is no longer active.');
                }
                if (error) throw new Error(error);

                callback({ id });
            } catch (err) {
                if (this._isActive(sessionId) && this.sendTransport === sendTransport) {
                    console.error('[MediasoupClient] Produce failed:', err);
                }
                errback(err);
            }
        });

        // 监听连接状态
        sendTransport.on('connectionstatechange', (state) => {
            if (state === 'failed' && this._isActive(sessionId) && this.sendTransport === sendTransport) {
                this.onTransportFailure?.('发送');
            }
        });
    }

    async _createRecvTransport(sessionId) {
        const transportInfo = await this._request('createWebRtcTransport', {
            roomId: this.roomId,
            sfuSessionId: this._sfuSessionId,
            type: 'recv'
        });

        if (transportInfo.error) throw new Error(transportInfo.error);
        this._assertActive(sessionId);

        // 获取 ICE Servers
        const iceServers = Array.isArray(this.iceServers) && this.iceServers.length > 0
            ? this.iceServers
            : getIceServers();

        // 关键：创建接收 Transport
        const recvTransport = this.device.createRecvTransport({
            ...transportInfo,
            iceServers,
            iceTransportPolicy: 'all'
        });
        this.recvTransport = recvTransport;

        // 监听 Connect 事件
        recvTransport.on('connect', async ({ dtlsParameters }, callback, errback) => {
            try {
                this._assertActive(sessionId);
                if (this.recvTransport !== recvTransport) {
                    throw new Error('Receive transport is no longer active.');
                }

                // 强制角色
                dtlsParameters.role = 'client';

                const response = await this._request('connectTransport', {
                    roomId: this.roomId,
                    sfuSessionId: this._sfuSessionId,
                    transportId: recvTransport.id,
                    dtlsParameters
                });
                this._assertActive(sessionId);
                if (this.recvTransport !== recvTransport) {
                    throw new Error('Receive transport is no longer active.');
                }
                if (response.error) throw new Error(response.error);
                callback();
            } catch (err) {
                if (this._isActive(sessionId) && this.recvTransport === recvTransport) {
                    console.error('[MediasoupClient] Recv Transport connect failed:', err);
                }
                errback(err);
            }
        });

        // 监听连接状态
        recvTransport.on('connectionstatechange', (state) => {
            if (state === 'failed' && this._isActive(sessionId) && this.recvTransport === recvTransport) {
                this.onTransportFailure?.('接收');
            }
        });
    }

    _closeConsumer(producerId) {
        clearTimeout(this.consumerRetries.get(producerId));
        this.consumerRetries.delete(producerId);
        this.pendingConsumerIds.delete(producerId);
        const consumerData = this.consumers.get(producerId);
        if (!consumerData) return;

        consumerData.consumer.close();
        this.consumers.delete(producerId);

        if (this.onConsumerClosed) {
            this.onConsumerClosed(consumerData.peerId, producerId);
        }
    }

    // Socket.IO 请求封装
    _request(event, data = {}, timeoutMs = 10000) {
        return new Promise((resolve) => {
            if (!this.socket?.connected) {
                resolve({ error: 'Socket is not connected.' });
                return;
            }

            let settled = false;
            const timer = window.setTimeout(() => {
                if (settled) return;
                settled = true;
                resolve({ error: `${event} request timed out.` });
            }, timeoutMs);

            this.socket.emit(event, data, (response) => {
                if (settled) return;
                settled = true;
                window.clearTimeout(timer);
                resolve(response || {});
            });
        });
    }

    _detachRoomListeners() {
        if (this._onNewProducer) {
            this.socket.off('newProducer', this._onNewProducer);
            this._onNewProducer = null;
        }

        if (this._onProducerClosed) {
            this.socket.off('producerClosed', this._onProducerClosed);
            this._onProducerClosed = null;
        }
    }

    isActiveFor(roomId, peerId) {
        return !this._isClosed &&
            this.roomId === roomId &&
            this.peerId === peerId &&
            (this._isJoining || this._isJoined);
    }

    getDebugState() {
        return {
            roomId: this.roomId,
            peerId: this.peerId,
            sessionId: this._sessionId,
            sfuSessionId: this._sfuSessionId,
            isClosed: this._isClosed,
            isJoining: this._isJoining,
            isJoined: this._isJoined,
            hasDevice: Boolean(this.device),
            hasSendTransport: Boolean(this.sendTransport),
            hasRecvTransport: Boolean(this.recvTransport),
            sendTransportId: this.sendTransport?.id || null,
            recvTransportId: this.recvTransport?.id || null,
            sendTransportState: this.sendTransport?.connectionState || null,
            recvTransportState: this.recvTransport?.connectionState || null,
            hasProducer: Boolean(this.producer),
            producerId: this.producer?.id || null,
            producerPaused: this.producer?.paused ?? null,
            audioNetwork: { ...this._audioNetworkState },
            audioQuality: { ...this._audioQualityState },
            producerTrack: this.producer?.track
                ? {
                    enabled: this.producer.track.enabled,
                    muted: this.producer.track.muted,
                    readyState: this.producer.track.readyState,
                    settings: typeof this.producer.track.getSettings === 'function'
                        ? this.producer.track.getSettings()
                        : null
                }
                : null,
            consumerCount: this.consumers.size,
            pendingConsumerCount: this.pendingConsumerIds.size
        };
    }

    _assertActive(sessionId) {
        if (!this._isActive(sessionId)) {
            throw new Error('SFU session is no longer active.');
        }
    }

    _isActive(sessionId) {
        return !this._isClosed && this._sessionId === sessionId;
    }
}

export default MediasoupClient;
