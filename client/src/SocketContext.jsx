import React, { useEffect, useMemo, useRef, useState } from 'react';
import { SocketContext } from './socket-context';
import { useAuth } from './useAuth';
import useAudioStore from './stores/useAudioStore';
import useRoomStore from './stores/useRoomStore';
import { memberVolumeKey, resolveMemberVolumes } from './lib/audioUtils';
import { useShallow } from 'zustand/react/shallow';
import { useLocalAudioPipeline } from './hooks/useLocalAudioPipeline';
import { useP2PCalls } from './hooks/useP2PCalls';
import { usePeerFileTransfer } from './hooks/usePeerFileTransfer';
import { useFileTransferInvites } from './hooks/useFileTransferInvites';
import { useSocketMessaging } from './hooks/useSocketMessaging';
import { useSfuRoomAudio } from './hooks/useSfuRoomAudio';
import { useRemoteAudioPlayback } from './hooks/audio/useRemoteAudioPlayback';
import { observePlayback } from './lib/remoteAudio';
import { createIceServers, getSocketUrl, loadRuntimeConnectionConfig } from './lib/connectionConfig';
import { getSharedSocket } from './lib/socketClient';
import { useSocketConnectionState } from './hooks/useSocketConnectionState';

const SERVER_URL = getSocketUrl();
const socket = getSharedSocket(SERVER_URL);

const ContextProvider = ({ children }) => {
    const [stream, setStream] = useState(null);
    const [iceServersConfig, setIceServersConfig] = useState(() => createIceServers());
    // 从 localStorage 恢复昵称，如果没有则生成随机昵称
    const { user, displayName } = useAuth();
    const name = displayName || '访客';
    const [sfuConnectionError, setSfuConnectionError] = useState(null);
    const [roomNotice, setRoomNotice] = useState(null);
    const socketConnectionStatus = useSocketConnectionState(socket);

    const myVideo = useRef();
    const connectionRef = useRef();

    // Remote Audio Context for gain control
    const remoteAudioContextRef = useRef(null);
    const [leveledPeers, setLeveledPeers] = useState({});
    const leveledPeersRef = useRef({});
    useEffect(() => { leveledPeersRef.current = leveledPeers; }, [leveledPeers]);
    const userVolumesRef = useRef({});
    const isDeafenedRef = useRef(false);
    const fileSendCleanupRef = useRef(null);

    const {
        setAudioDevices,
        audioPreviewRequested,
        setAudioDeviceNotice,
        selectedAudioInput, setSelectedAudioInput,
        selectedAudioOutput, setSelectedAudioOutput,
        microphoneEnhancementEnabled,
        audioProcessingMode,
        userVolumes: savedVolumes, setUserVolume,
        isMuted, setIsMuted, toggleMute,
        isDeafened, toggleDeafen,
        voiceActivationEnabled,
        setVoiceActivationEnabled,
        voiceActivationThreshold,
        setVoiceActivationThreshold,
        pushToTalkEnabled,
        pushToTalkKey,
        voiceActivationOpenSensitivity,
        voiceActivationReleaseDelay,
        voiceActivationNoiseTolerance,
        selfMonitorEnabled,
        selfMonitorVolume,
        setMicVolume
    } = useAudioStore(useShallow(state => ({
        setAudioDevices: state.setAudioDevices,
        audioPreviewRequested: state.audioPreviewRequested,
        setAudioDeviceNotice: state.setAudioDeviceNotice,
        selectedAudioInput: state.selectedAudioInput,
        setSelectedAudioInput: state.setSelectedAudioInput,
        selectedAudioOutput: state.selectedAudioOutput,
        setSelectedAudioOutput: state.setSelectedAudioOutput,
        microphoneEnhancementEnabled: state.microphoneEnhancementEnabled,
        audioProcessingMode: state.audioProcessingMode,
        userVolumes: state.userVolumes,
        setUserVolume: state.setUserVolume,
        isMuted: state.isMuted,
        setIsMuted: state.setIsMuted,
        toggleMute: state.toggleMute,
        isDeafened: state.isDeafened,
        toggleDeafen: state.toggleDeafen,
        voiceActivationEnabled: state.voiceActivationEnabled,
        setVoiceActivationEnabled: state.setVoiceActivationEnabled,
        voiceActivationThreshold: state.voiceActivationThreshold,
        setVoiceActivationThreshold: state.setVoiceActivationThreshold,
        pushToTalkEnabled: state.pushToTalkEnabled,
        pushToTalkKey: state.pushToTalkKey,
        voiceActivationOpenSensitivity: state.voiceActivationOpenSensitivity,
        voiceActivationReleaseDelay: state.voiceActivationReleaseDelay,
        voiceActivationNoiseTolerance: state.voiceActivationNoiseTolerance,
        selfMonitorEnabled: state.selfMonitorEnabled,
        selfMonitorVolume: state.selfMonitorVolume,
        setMicVolume: state.setMicVolume
    })));

    const {
        addMessage,
        setMessages,
        addPrivateMessage,
        removeMessage,
        removePrivateMessage,
        selectedRoomId,
        joinedRoomId,
        setSelectedRoomId
    } = useRoomStore(useShallow(state => ({
        addMessage: state.addMessage,
        setMessages: state.setMessages,
        addPrivateMessage: state.addPrivateMessage,
        removeMessage: state.removeMessage,
        removePrivateMessage: state.removePrivateMessage,
        selectedRoomId: state.selectedRoomId,
        joinedRoomId: state.joinedRoomId,
        setSelectedRoomId: state.setSelectedRoom
    })));

    const {
        me,
        sendChatMessage,
        sendPrivateMessage,
        deleteMessage
    } = useSocketMessaging({
        socket,
        currentUser: user,
        displayName,
        addMessage,
        setMessages,
        addPrivateMessage,
        removeMessage,
        removePrivateMessage
    });

    const members = useRoomStore(state => state.roomUsers);
    useEffect(() => useRoomStore.subscribe((next, previous) => {
        if (next.selectedRoomId !== previous.selectedRoomId) setLeveledPeers({});
    }), []);
    const userVolumes = useMemo(() => resolveMemberVolumes(members, savedVolumes), [members, savedVolumes]);
    const adjustUserVolume = React.useCallback((peerId, volume) => {
        const member = members.find(item => item.funId === peerId);
        if (member) setUserVolume(memberVolumeKey(member), volume);
    }, [members, setUserVolume]);

    useEffect(() => {
        userVolumesRef.current = userVolumes;
    }, [userVolumes]);

    useEffect(() => {
        isDeafenedRef.current = isDeafened;
    }, [isDeafened]);

    useEffect(() => {
        let cancelled = false;

        loadRuntimeConnectionConfig()
            .then((config) => {
                if (!cancelled) {
                    setIceServersConfig(config);
                }
            })
            .catch(() => {
                /* Keep the static STUN fallback when runtime config is unavailable. */
            });

        return () => {
            cancelled = true;
        };
    }, []);

    const {
        mediasoupClientRef,
        remoteAudiosRef,
        sfuConnectedPeers,
        sfuRoomJoined,
        audioQuality,
        remoteAudioBlocked,
        unlockRemoteAudio
    } = useSfuRoomAudio({
        socket,
        me,
        iceServers: iceServersConfig,
        selectedRoomId,
        roomJoinConfirmed: Boolean(selectedRoomId && joinedRoomId === selectedRoomId),
        stream,
        isMuted,
        selectedAudioOutput,
        setConnectionError: setSfuConnectionError,
        userVolumesRef,
        leveledPeersRef,
        isDeafenedRef,
        remoteAudioContextRef
    });

    const {
        downloadLink,
        transferProgress,
        prepareIncomingFile,
        handleDataReceived,
        resetFileTransferState,
        sendFile
    } = usePeerFileTransfer({
        connectionRef,
        fileSendCleanupRef
    });

    const {
        connectedPeer,
        connectingPeerId,
        isConnecting,
        connectionError: p2pConnectionError,
        connectionType,
        callUser: connectPeer,
        hangupP2P: disconnectPeer,
        setConnectedPeer
    } = useP2PCalls({
        socket,
        me,
        iceServers: iceServersConfig,
        connectionRef,
        fileSendCleanupRef,
        handleDataReceived,
        resetFileTransferState
    });

    const {
        pendingFileTransfer,
        outgoingFileTransfer,
        requestFileTransfer,
        acceptFileTransfer,
        rejectFileTransfer
    } = useFileTransferInvites({
        socket,
        me,
        connectedPeer,
        connectPeer,
        sendFile,
        prepareIncomingFile
    });

    useRemoteAudioPlayback({
        isDeafened, remoteAudioContextRef, remoteAudiosRef, selectedAudioOutput, userVolumes, leveledPeers,
        sfuConnectedPeers, setAudioDeviceNotice
    });
    const watchPlayback = React.useCallback((peerId, report) =>
        observePlayback(remoteAudiosRef.current.get(peerId)?.audioElement, report), [remoteAudiosRef]);

    const {
        audioProcessingStatus,
        voiceTransmissionState,
        getAudioPipelineDiagnostics
    } = useLocalAudioPipeline({
        audioSessionActive: audioPreviewRequested || Boolean(selectedRoomId && joinedRoomId === selectedRoomId),
        stream,
        setStream,
        myVideoRef: myVideo,
        connectionRef,
        mediasoupClientRef,
        remoteAudioContextRef,
        isMuted,
        selectedAudioInput,
        selectedAudioOutput,
        microphoneEnhancementEnabled,
        audioProcessingMode,
        voiceActivationOpenSensitivity,
        voiceActivationEnabled,
        pushToTalkEnabled,
        pushToTalkKey,
        voiceActivationReleaseDelay,
        voiceActivationNoiseTolerance,
        voiceActivationThreshold,
        selfMonitorEnabled,
        selfMonitorVolume,
        setAudioDevices,
        setAudioDeviceNotice,
        setSelectedAudioInput,
        setSelectedAudioOutput,
        setMicVolume
    });

    const connectionError = p2pConnectionError || sfuConnectionError;

    useEffect(() => {
        const onHostMuteRequested = ({ message } = {}) => {
            setIsMuted(true);
            setRoomNotice({ type: 'info', message: message || '房主已请求全员静音。', id: Date.now() });
        };
        const onRemovedFromRoom = ({ message } = {}) => {
            setRoomNotice({ type: 'warning', message: message || '你已被移出房间。', id: Date.now() });
        };
        socket.on('hostMuteRequested', onHostMuteRequested);
        socket.on('removedFromRoom', onRemovedFromRoom);
        return () => {
            socket.off('hostMuteRequested', onHostMuteRequested);
            socket.off('removedFromRoom', onRemovedFromRoom);
        };
    }, [setIsMuted]);

    useEffect(() => {
        if (typeof window === 'undefined') {
            return undefined;
        }

        window.__jinvoiceDebug = {
            getState: () => ({
                identity: {
                    me,
                    name,
                    accountUserId: user?.id || null
                },
                room: {
                    selectedRoomId,
                    joinedRoomId,
                    joinConfirmed: Boolean(selectedRoomId && joinedRoomId === selectedRoomId)
                },
                audioDevices: {
                    selectedAudioInput,
                    selectedAudioOutput
                },
                voiceGate: {
                    voiceTransmissionState,
                    isMuted,
                    isDeafened,
                    pushToTalkEnabled,
                    pushToTalkKey,
                    voiceActivationEnabled,
                    voiceActivationThreshold,
                    selfMonitorEnabled,
                    selfMonitorVolume
                },
                desktop: {
                    isDesktop: Boolean(window.jinvoiceDesktop?.isDesktop),
                    platform: window.jinvoiceDesktop?.platform || null,
                    serverUrl: window.jinvoiceDesktop?.serverUrl || null
                },
                audioPipeline: getAudioPipelineDiagnostics?.() || null,
                audioQuality,
                streamTrackStates: stream?.getTracks?.().map((track) => ({
                    kind: track.kind,
                    enabled: track.enabled,
                    muted: track.muted,
                    readyState: track.readyState,
                    settings: typeof track.getSettings === 'function' ? track.getSettings() : null
                })) || [],
                connectedPeer,
                connectionError,
                connectionType,
                socketConnectionStatus,
                sfuConnectedPeers: Array.from(sfuConnectedPeers || []),
                sfuRoomJoined,
                sfu: mediasoupClientRef.current?.getDebugState?.() || null,
                remoteAudioContextState: remoteAudioContextRef.current?.state || null,
                remoteAudioBlocked,
                remoteAudioEntries: Array.from(remoteAudiosRef.current?.entries?.() || []).map(([peerId, entry]) => ({
                    peerId,
                    hasAudioElement: Boolean(entry?.audioElement),
                    usingWebAudio: Boolean(entry?.audioElement?._gainNode),
                    audioPaused: typeof entry?.audioElement?.paused === 'boolean' ? entry.audioElement.paused : null,
                    audioMuted: typeof entry?.audioElement?.muted === 'boolean' ? entry.audioElement.muted : null,
                    trackState: entry?.track
                        ? {
                            enabled: entry.track.enabled,
                            muted: entry.track.muted,
                            readyState: entry.track.readyState,
                            settings: typeof entry.track.getSettings === 'function' ? entry.track.getSettings() : null
                        }
                        : null
                }))
            })
        };

        return () => {
            if (window.__jinvoiceDebug) {
                delete window.__jinvoiceDebug;
            }
        };
    }, [
        audioQuality,
        connectedPeer,
        connectionError,
        connectionType,
        isDeafened,
        isMuted,
        me,
        mediasoupClientRef,
        name,
        getAudioPipelineDiagnostics,
        joinedRoomId,
        pushToTalkEnabled,
        pushToTalkKey,
        remoteAudioBlocked,
        remoteAudiosRef,
        selectedRoomId,
        socketConnectionStatus,
        selectedAudioInput,
        selectedAudioOutput,
        selfMonitorEnabled,
        selfMonitorVolume,
        sfuConnectedPeers,
        sfuRoomJoined,
        stream,
        user,
        voiceActivationEnabled,
        voiceActivationThreshold,
        voiceTransmissionState
    ]);

    useEffect(() => () => {
        if (remoteAudioContextRef.current && remoteAudioContextRef.current.state !== 'closed') {
            remoteAudioContextRef.current.close().catch(() => {
                /* noop cleanup */
            });
            remoteAudioContextRef.current = null;
        }
    }, []);

    const contextValue = useMemo(() => ({
            myVideo,
            stream,
            name,
            me,
            connectPeer,

            sendChatMessage,
            deleteMessage,
            requestFileTransfer,
            downloadLink,
            transferProgress,
            outgoingFileTransfer,

            sendPrivateMessage,
            connectedPeer,
            connectingPeerId,
            setConnectedPeer,
            isConnecting,
            connectionError,
            connectionType,
            socketConnectionStatus,
            roomNotice,
            clearRoomNotice: () => setRoomNotice(null),
            socket,
            userVolumes,
            adjustUserVolume,
            watchPlayback,
            leveledPeers,
            setLeveledPeers,
            // Audio controls
            isMuted,
            isDeafened,
            toggleMute,
            toggleDeafen,
            // Voice activation (keep in context for now or move next)
            voiceActivationEnabled,
            setVoiceActivationEnabled,
            voiceActivationThreshold,
            pushToTalkEnabled,
            pushToTalkKey,
            setVoiceActivationThreshold,
            voiceTransmissionState,
            audioProcessingStatus,
            audioQuality,
            // File transfer confirmation
            pendingFileTransfer,
            acceptFileTransfer,
            rejectFileTransfer,
            // SFU mode
            sfuConnectedPeers,
            selectedRoomId,
            setSelectedRoomId,
            disconnectPeer,
            sfuRoomJoined,
            remoteAudioBlocked,
            unlockRemoteAudio
        }), [
            acceptFileTransfer,
            adjustUserVolume,
            watchPlayback,
            leveledPeers,
            connectPeer,
            connectedPeer,
            connectingPeerId,
            connectionError,
            connectionType,
            socketConnectionStatus,
            roomNotice,
            disconnectPeer,
            downloadLink,
            deleteMessage,
            isConnecting,
            isDeafened,
            isMuted,
            me,
            name,
            pendingFileTransfer,
            outgoingFileTransfer,
            requestFileTransfer,
            rejectFileTransfer,
            selectedRoomId,
            sendChatMessage,
            sendPrivateMessage,
            setConnectedPeer,
            setSelectedRoomId,
            setVoiceActivationEnabled,
            setVoiceActivationThreshold,
            sfuConnectedPeers,
            sfuRoomJoined,
            stream,
            toggleDeafen,
            toggleMute,
            transferProgress,
            userVolumes,
            voiceTransmissionState,
            audioProcessingStatus,
            audioQuality,
            voiceActivationEnabled,
            voiceActivationThreshold,
            pushToTalkEnabled,
            pushToTalkKey,
            remoteAudioBlocked,
            unlockRemoteAudio
        ]);

    return (
        <SocketContext.Provider value={contextValue}>
            {children}
        </SocketContext.Provider>
    );
};

export { ContextProvider };
