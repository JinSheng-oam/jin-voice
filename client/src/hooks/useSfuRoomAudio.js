import { useCallback, useEffect, useRef, useState } from 'react';
import { GoVoiceClient } from '../lib/goVoiceClient';
import { cleanupRemoteAudioEntry, playRemoteStream, unlockRemoteAudioPlayback } from '../lib/remoteAudio';
import { canJoinSfuRoom, getSfuProduceReadiness } from '../lib/sfuAudioState';
import { recordClientMetric } from '../lib/telemetry';

const MediasoupClient = import.meta.env.VITE_GO_BACKEND === '1'
    ? null
    : (await import('../mediasoup/MediasoupClient')).default;

const EMPTY_AUDIO_QUALITY = Object.freeze({
    level: 'idle', jitterMs: 0, jitterBufferMs: 0, concealmentRate: 0,
    packetsDiscarded: 0, peerCount: 0, lastUpdatedAt: 0, lastError: null
});

export const useSfuRoomAudio = ({
    socket,
    me,
    iceServers,
    selectedRoomId,
    roomJoinConfirmed,
    stream,
    isMuted,
    selectedAudioOutput,
    setConnectionError,
    userVolumesRef,
    leveledPeersRef,
    isDeafenedRef,
    remoteAudioContextRef
}) => {
    const mediasoupClientRef = useRef(null);
    const remoteAudiosRef = useRef(new Map());
    const selectedAudioOutputRef = useRef(selectedAudioOutput);
    const selectedRoomIdRef = useRef(selectedRoomId);
    const iceServersRef = useRef(iceServers);

    useEffect(() => {
        iceServersRef.current = iceServers;
        if (mediasoupClientRef.current && Array.isArray(iceServers?.iceServers)) {
            mediasoupClientRef.current.iceServers = iceServers.iceServers;
        }
    }, [iceServers]);

    const [sfuConnectedPeers, setSfuConnectedPeers] = useState(new Set());
    const [joinedClient, setJoinedClient] = useState(null);
    const sfuRoomJoined = Boolean(joinedClient && roomJoinConfirmed && joinedClient.isActiveFor(selectedRoomId, me));
    const retryHistory = useRef([]);
    const [audioQuality, setAudioQuality] = useState(EMPTY_AUDIO_QUALITY);
    const [restartRevision, setRestartRevision] = useState(0);
    const [remoteAudioBlocked, setRemoteAudioBlocked] = useState(false);
    const previousQualityLevelRef = useRef('idle');

    useEffect(() => {
        selectedAudioOutputRef.current = selectedAudioOutput;
    }, [selectedAudioOutput]);

    useEffect(() => {
        selectedRoomIdRef.current = selectedRoomId;
    }, [selectedRoomId]);

    const cleanupAllRemoteAudios = useCallback(() => {
        remoteAudiosRef.current.forEach((userData) => {
            cleanupRemoteAudioEntry(userData);
        });
        remoteAudiosRef.current.clear();
        setSfuConnectedPeers(new Set());
        setRemoteAudioBlocked(false);
    }, []);

    const storeRemoteAudioEntry = useCallback((peerId, entry) => {
        const existing = remoteAudiosRef.current.get(peerId) || {};
        remoteAudiosRef.current.set(peerId, {
            ...existing,
            ...entry
        });
    }, []);

    const removeRemoteAudioEntry = useCallback((peerId) => {
        const userData = remoteAudiosRef.current.get(peerId);
        cleanupRemoteAudioEntry(userData);
        remoteAudiosRef.current.delete(peerId);
    }, []);

    const attachConsumerHandlers = useCallback((msClient) => {
        msClient.onNewConsumer = (peerId, producerId, track) => {
            if (mediasoupClientRef.current !== msClient) return;

            const existingUser = remoteAudiosRef.current.get(peerId);
            if (existingUser?.audioElement) {
                cleanupRemoteAudioEntry(existingUser);
            }

            setSfuConnectedPeers((prev) => new Set(prev).add(peerId));

            const remoteStream = new MediaStream([track]);
            const audioElement = playRemoteStream({
                remoteStream,
                userId: peerId,
                userVolumes: userVolumesRef.current,
                levelEnabled: Boolean(leveledPeersRef.current[peerId]),
                isDeafened: isDeafenedRef.current,
                selectedAudioOutput: selectedAudioOutputRef.current,
                remoteAudioContextRef,
                onPlaybackBlocked: (blocked) => setRemoteAudioBlocked(Boolean(blocked))
            });

            storeRemoteAudioEntry(peerId, {
                producerId,
                track,
                audioElement
            });
        };

        msClient.onConsumerClosed = (peerId, producerId) => {
            if (mediasoupClientRef.current !== msClient ||
                remoteAudiosRef.current.get(peerId)?.producerId !== producerId) return;

            setSfuConnectedPeers((prev) => {
                const nextSet = new Set(prev);
                nextSet.delete(peerId);
                return nextSet;
            });

            removeRemoteAudioEntry(peerId);
        };
    }, [isDeafenedRef, leveledPeersRef, remoteAudioContextRef, removeRemoteAudioEntry, storeRemoteAudioEntry, userVolumesRef]);

    const createManagedClient = useCallback(() => {
        const servers = iceServersRef.current?.iceServers;
        const msClient = !MediasoupClient || (socket.goRoom === selectedRoomId && selectedRoomId)
            ? new GoVoiceClient(socket, servers || [])
            : socket.createVoiceClient?.(servers) ?? new MediasoupClient(socket, servers || null);
        mediasoupClientRef.current = msClient;
        attachConsumerHandlers(msClient);
        return msClient;
    }, [attachConsumerHandlers, socket, selectedRoomId]);

    const unlockRemoteAudio = useCallback((options = {}) => unlockRemoteAudioPlayback({
        remoteAudioContextRef,
        remoteAudiosRef,
        isDeafened: isDeafenedRef.current,
        createContext: options.createContext ?? Boolean(selectedRoomIdRef.current),
        onBlockedChange: setRemoteAudioBlocked
    }), [isDeafenedRef, remoteAudioContextRef]);

    useEffect(() => {
        const handleInteraction = () => {
            if (!selectedRoomIdRef.current && !remoteAudioContextRef.current && remoteAudiosRef.current.size === 0) {
                return;
            }
            void unlockRemoteAudioPlayback({
                remoteAudioContextRef,
                remoteAudiosRef,
                isDeafened: isDeafenedRef.current,
                createContext: Boolean(selectedRoomIdRef.current),
                onBlockedChange: setRemoteAudioBlocked
            });
        };

        const handleVisibilityChange = () => {
            if (document.visibilityState !== 'visible') return;
            if (!remoteAudioContextRef.current && remoteAudiosRef.current.size === 0) return;
            void unlockRemoteAudioPlayback({
                remoteAudioContextRef,
                remoteAudiosRef,
                isDeafened: isDeafenedRef.current,
                createContext: false,
                onBlockedChange: setRemoteAudioBlocked
            });
        };

        window.addEventListener('pointerdown', handleInteraction);
        window.addEventListener('click', handleInteraction);
        window.addEventListener('touchend', handleInteraction);
        window.addEventListener('keydown', handleInteraction);
        document.addEventListener('visibilitychange', handleVisibilityChange);

        return () => {
            window.removeEventListener('pointerdown', handleInteraction);
            window.removeEventListener('click', handleInteraction);
            window.removeEventListener('touchend', handleInteraction);
            window.removeEventListener('keydown', handleInteraction);
            document.removeEventListener('visibilitychange', handleVisibilityChange);
        };
    }, [isDeafenedRef, remoteAudioContextRef]);

    useEffect(() => {
        const handleSfuUnavailable = ({ message } = {}) => {
            const activeClient = mediasoupClientRef.current;
            mediasoupClientRef.current = null;
            activeClient?.leaveRoom();
            setJoinedClient(null);
            cleanupAllRemoteAudios();
            setConnectionError(message || 'Voice service is restarting.');
        };

        const handleSfuRestartRequired = () => {
            setConnectionError(null);
            setRestartRevision((value) => value + 1);
        };

        socket.on('sfuUnavailable', handleSfuUnavailable);
        socket.on('sfuRestartRequired', handleSfuRestartRequired);
        socket.on('goVoiceFallback', handleSfuRestartRequired);
        return () => {
            socket.off('sfuUnavailable', handleSfuUnavailable);
            socket.off('sfuRestartRequired', handleSfuRestartRequired);
            socket.off('goVoiceFallback', handleSfuRestartRequired);
        };
    }, [cleanupAllRemoteAudios, setConnectionError, socket]);

    useEffect(() => {
        if (!canJoinSfuRoom({ selectedRoomId, peerId: me, roomJoinConfirmed })) return;

        let cancelled = false;
        const existingClient = mediasoupClientRef.current;
        if (existingClient?.isActiveFor?.(selectedRoomId, me)) {
            return;
        }

        const msClient = createManagedClient();
        let retryTimer;
        const recover = (message) => {
            if (cancelled || mediasoupClientRef.current !== msClient || retryTimer || !socket.connected) return;
            const now = Date.now();
            retryHistory.current = retryHistory.current.filter(time => now - time < 60000);
            if (retryHistory.current.length >= 3 || /too many/i.test(message)) {
                setConnectionError(`${message}，请稍后重新连接语音。`);
                return;
            }
            const delay = 1200 * (2 ** retryHistory.current.length);
            retryHistory.current.push(now);
            setConnectionError(`${message}，正在重连语音…`);
            retryTimer = window.setTimeout(() => {
                if (!cancelled && socket.connected && mediasoupClientRef.current === msClient) {
                    setRestartRevision(value => value + 1);
                }
            }, delay);
        };
        msClient.onTransportFailure = direction => recover(`音频${direction}连接失败`);
        msClient.onSubscriptionError = (peerId, error) => {
            if (!cancelled && mediasoupClientRef.current === msClient) {
                setConnectionError(`成员音频接收失败：${error.message}`);
            }
        };
        setConnectionError(null);

        msClient.joinRoom(selectedRoomId, me)
            .then(() => {
                if (!cancelled && mediasoupClientRef.current === msClient) {
                    setJoinedClient(msClient);
                    setConnectionError(null);
                }
            })
            .catch((error) => {
                if (cancelled || mediasoupClientRef.current !== msClient) return;
                msClient.leaveRoom();
                cleanupAllRemoteAudios();
                recover(`语音连接失败：${error.message}`);
            });

        return () => {
            cancelled = true;
            window.clearTimeout(retryTimer);
            setJoinedClient(null);
            if (mediasoupClientRef.current === msClient) {
                mediasoupClientRef.current = null;
            }
            msClient.leaveRoom();
            cleanupAllRemoteAudios();
        };
    }, [
        cleanupAllRemoteAudios,
        createManagedClient,
        me,
        restartRevision,
        roomJoinConfirmed,
        selectedRoomId,
        socket,
        setConnectionError
    ]);

    useEffect(() => {
        const msClient = joinedClient;
        if (!sfuRoomJoined || !msClient || mediasoupClientRef.current !== msClient) return;

        const readiness = getSfuProduceReadiness({
            client: msClient,
            selectedRoomId,
            sfuRoomJoined,
            stream,
            isMuted
        });

        if (!readiness.ready && readiness.reason !== 'muted') {
            if (readiness.reason === 'track-not-ready' || readiness.reason === 'muted') {
                msClient?.producer?.pause();
            }
            return;
        }

        const { track } = readiness;
        if (!track) {
            msClient.producer?.pause();
            return;
        }

        let cancelled = false;
        let retryTimer;
        const sync = (attempt) => {
            if (cancelled || mediasoupClientRef.current !== msClient) return;
            msClient.syncProducer(stream, isMuted).catch(() => {
                if (cancelled || mediasoupClientRef.current !== msClient || track.readyState === 'ended') return;
                if (attempt === 0) retryTimer = window.setTimeout(() => sync(1), 700);
                else msClient.onTransportFailure('发送');
            });
        };
        sync(0);
        return () => {
            cancelled = true;
            window.clearTimeout(retryTimer);
        };
    }, [isMuted, joinedClient, selectedRoomId, sfuRoomJoined, stream]);

    useEffect(() => {
        if (!sfuRoomJoined) return undefined;

        let cancelled = false;

        const updateNetworkQuality = async () => {
            const client = mediasoupClientRef.current;
            if (!client || cancelled) return;
            await client.adaptAudioBitrate?.();
            if (cancelled || mediasoupClientRef.current !== client) return;
            const nextQuality = await client.collectInboundAudioQuality?.();
            if (!nextQuality || cancelled || mediasoupClientRef.current !== client) return;

            const previousLevel = previousQualityLevelRef.current;
            if (nextQuality.level === 'poor' && previousLevel !== 'poor') {
                recordClientMetric('audio_quality_degraded');
            } else if (previousLevel === 'poor' && nextQuality.level === 'good') {
                recordClientMetric('audio_quality_recovered');
            }
            previousQualityLevelRef.current = nextQuality.level;
            setAudioQuality(nextQuality);
        };

        const intervalId = window.setInterval(() => {
            void updateNetworkQuality();
        }, 5000);
        void updateNetworkQuality();

        return () => {
            cancelled = true;
            window.clearInterval(intervalId);
            previousQualityLevelRef.current = 'idle';
            setAudioQuality(EMPTY_AUDIO_QUALITY);
        };
    }, [sfuRoomJoined]);

    return {
        mediasoupClientRef,
        remoteAudiosRef,
        sfuConnectedPeers,
        sfuRoomJoined,
        audioQuality,
        remoteAudioBlocked,
        unlockRemoteAudio
    };
};
