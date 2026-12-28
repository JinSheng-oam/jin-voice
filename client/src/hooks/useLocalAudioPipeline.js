import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { createVoiceCaptureConstraints, enumerateAudioDevices, requestInitialAudioSetup } from '../lib/audioDevices';
import { AUDIO_PROCESSING_MODES, getCaptureProcessingOptions } from '../lib/audioProcessing';
import { getVoiceTransmissionDecision } from '../lib/audioUtils';
import { useAudioControlRefs } from './audio/useAudioControlRefs';
import { useAudioProcessingStatus } from './audio/useAudioProcessingStatus';
import { useMicrophoneSwitch } from './audio/useMicrophoneSwitch';
import { useStreamVolumeMonitoring } from './audio/useStreamVolumeMonitoring';
import { useOutgoingTrackRecovery } from './audio/useOutgoingTrackRecovery';
import { useLocalMonitorPlayback } from './audio/useLocalMonitorPlayback';
import { useOutgoingStreamBuilder } from './audio/useOutgoingStreamBuilder';
import { useAudioLevelMonitor } from './audio/useAudioLevelMonitor';
import { useAudioStreamRecovery } from './audio/useAudioStreamRecovery';
import {
    buildInputSignature,
    getTrackDiagnostics,
    stopStreamTracks
} from './audio/audioPipelineUtils';
import { usePushToTalkControls } from './audio/usePushToTalkControls';

const MUTED_TRACK_RECOVERY_DELAY_MS = 1800;

export const useLocalAudioPipeline = ({
    audioSessionActive,
    stream,
    setStream,
    myVideoRef,
    connectionRef,
    mediasoupClientRef,
    remoteAudioContextRef,
    isMuted,
    selectedAudioInput,
    selectedAudioOutput,
    microphoneEnhancementEnabled,
    audioProcessingMode,
    voiceActivationEnabled,
    voiceActivationThreshold,
    pushToTalkEnabled,
    pushToTalkKey,
    voiceActivationOpenSensitivity,
    voiceActivationReleaseDelay,
    voiceActivationNoiseTolerance,
    selfMonitorEnabled,
    selfMonitorVolume,
    setAudioDevices,
    setAudioDeviceNotice,
    setSelectedAudioInput,
    setSelectedAudioOutput,
    setMicVolume
}) => {
    const [voiceTransmissionState, setVoiceTransmissionState] = useState('live');
    const lastMuteStateRef = useRef(null);
    const localMonitorAudioRef = useRef(null);
    const localMonitorStreamRef = useRef(null);
    const localMonitorSourceTrackIdRef = useRef('');
    const rawInputStreamRef = useRef(null);
    const activeOutgoingStreamRef = useRef(null);
    const {
        isMutedRef, pushToTalkEnabledRef, pushToTalkKeyRef, pushToTalkPressedRef, selectedAudioInputRef,
        selectedAudioOutputRef, voiceActivationEnabledRef, voiceActivationNoiseToleranceRef,
        voiceActivationOpenSensitivityRef, voiceActivationReleaseDelayRef, voiceActivationThresholdRef
    } = useAudioControlRefs({
        isMuted, selectedAudioInput, selectedAudioOutput, voiceActivationEnabled, voiceActivationThreshold,
        pushToTalkEnabled, pushToTalkKey, voiceActivationOpenSensitivity,
        voiceActivationReleaseDelay, voiceActivationNoiseTolerance
    });
    const lastVoiceDetectedAtRef = useRef(0);
    const monitorVoiceGateMutedRef = useRef(false);
    const monitorLastVoiceDetectedAtRef = useRef(0);
    const currentInputDeviceIdRef = useRef('');
    const appliedInputSignatureRef = useRef('');
    const initialAudioSetupInFlightRef = useRef(false);
    const streamBuildVersionRef = useRef(0);
    const audioSessionActiveRef = useRef(audioSessionActive);

    const { audioProcessingRuntimeRef, audioProcessingStatus, updateAudioProcessingStatus } =
        useAudioProcessingStatus(audioProcessingMode);

    const {
        microphoneLimiterRef,
        cleanupMicrophoneGainPipeline,
        cleanupAiNoiseSuppression,
        buildOutgoingStream
    } = useOutgoingStreamBuilder({
        audioProcessingMode,
        microphoneEnhancementEnabled,
        rawInputStreamRef,
        updateAudioProcessingStatus
    });

    useEffect(() => {
        audioSessionActiveRef.current = audioSessionActive;
    }, [audioSessionActive]);

    const refreshAudioDevices = useCallback(async () => {
        const { inputs, outputs } = await enumerateAudioDevices();
        setAudioDevices({ inputs, outputs });
        return { inputs, outputs };
    }, [setAudioDevices]);

    const requestInputStream = useCallback(async (deviceId = '') => {
        const preferredDeviceId = deviceId || selectedAudioInputRef.current || currentInputDeviceIdRef.current;
        const captureProcessingOptions = getCaptureProcessingOptions(audioProcessingMode);

        try {
            return await navigator.mediaDevices.getUserMedia({
                video: false,
                audio: createVoiceCaptureConstraints({
                    deviceId: preferredDeviceId,
                    ...captureProcessingOptions
                })
            });
        } catch (error) {
            if (!preferredDeviceId) {
                throw error;
            }
            const fallbackStream = await navigator.mediaDevices.getUserMedia({
                video: false,
                audio: createVoiceCaptureConstraints({
                    deviceId: '',
                    ...captureProcessingOptions
                })
            });
            const fallbackDeviceId = fallbackStream.getAudioTracks?.()[0]?.getSettings?.().deviceId || '';
            setSelectedAudioInput(fallbackDeviceId);
            setAudioDeviceNotice?.({
                type: 'warning',
                message: '原麦克风不可用，已自动切换到系统默认输入设备。',
                id: Date.now()
            });
            return fallbackStream;
        }
    }, [audioProcessingMode, selectedAudioInputRef, setAudioDeviceNotice, setSelectedAudioInput]);

    const ensureLocalMonitorAudio = useCallback(() => {
        if (localMonitorAudioRef.current) {
            return localMonitorAudioRef.current;
        }

        const element = document.createElement('audio');
        element.autoplay = true;
        element.playsInline = true;
        element.style.display = 'none';
        document.body.appendChild(element);
        localMonitorAudioRef.current = element;
        return element;
    }, []);

    const stopLocalMonitorStream = useCallback(() => {
        stopStreamTracks(localMonitorStreamRef.current);
        localMonitorStreamRef.current = null;
        localMonitorSourceTrackIdRef.current = '';

        if (localMonitorAudioRef.current) {
            localMonitorAudioRef.current.pause();
            localMonitorAudioRef.current.srcObject = null;
        }
    }, []);

    const syncStreamMuteState = useCallback((activeStream, muted) => {
        activeStream?.getAudioTracks().forEach((track) => {
            track.enabled = !muted;
        });
    }, []);

    const syncSfuProducerPaused = useCallback((paused) => {
        const producer = mediasoupClientRef.current?.producer;
        if (!producer) return;

        if (paused && !producer.paused) {
            producer.pause();
        } else if (!paused && producer.paused) {
            producer.resume();
        }
    }, [mediasoupClientRef]);

    useEffect(() => {
        if (voiceActivationEnabled || pushToTalkEnabled) {
            return;
        }

        lastVoiceDetectedAtRef.current = 0;
        lastMuteStateRef.current = false;
        const timerId = window.setTimeout(() => {
            setVoiceTransmissionState(isMuted ? 'manual-muted' : 'live');
        }, 0);

        if (stream && !isMuted) {
            stream.getAudioTracks().forEach((track) => {
                track.enabled = true;
            });
        }

        const msClient = mediasoupClientRef.current;
        if (msClient?.producer?.paused && !isMuted) {
            msClient.producer.resume();
        }

        return () => window.clearTimeout(timerId);
    }, [isMuted, mediasoupClientRef, pushToTalkEnabled, stream, voiceActivationEnabled]);

    const replacePeerAudioTrack = useCallback((currentStream) => {
        if (!connectionRef.current || connectionRef.current.destroyed) {
            return;
        }

        const audioTrack = currentStream?.getAudioTracks?.()[0];
        const peerStream = connectionRef.current.streams?.[0];
        const oldTrack = peerStream?.getAudioTracks?.()[0];

        if (audioTrack && oldTrack && peerStream) {
            connectionRef.current.replaceTrack(oldTrack, audioTrack, peerStream);
        }
    }, [connectionRef]);

    const attachPreviewStream = useCallback((currentStream) => {
        if (myVideoRef.current) {
            myVideoRef.current.srcObject = currentStream;
        }
    }, [myVideoRef]);

    const applyActiveStream = useCallback((nextStream, signature, fallbackDeviceId = '') => {
        // `stream` is the outgoing stream that feeds WebRTC/SFU.
        // Monitoring and ear-return must not use it as their source of truth.
        syncStreamMuteState(nextStream, isMutedRef.current);
        attachPreviewStream(nextStream);
        replacePeerAudioTrack(nextStream);
        activeOutgoingStreamRef.current = nextStream;

        const rawTrack = rawInputStreamRef.current?.getAudioTracks?.()[0];
        currentInputDeviceIdRef.current = rawTrack?.getSettings?.().deviceId || fallbackDeviceId || '';
        appliedInputSignatureRef.current = signature;

        setStream((previousStream) => {
            const previousIsCurrentRawInput = previousStream && previousStream === rawInputStreamRef.current;
            if (previousStream && previousStream !== nextStream && !previousIsCurrentRawInput) {
                stopStreamTracks(previousStream);
            }
            return nextStream;
        });
    }, [attachPreviewStream, isMutedRef, replacePeerAudioTrack, setStream, syncStreamMuteState]);

    const applyInitialAudioStream = useEffectEvent(async (
        initialStream,
        inputSignature,
        activeInputDeviceId,
        isStillActive
    ) => {
        const outgoingStream = await buildOutgoingStream(initialStream, isStillActive);

        if (!isStillActive() || !outgoingStream) {
            if (outgoingStream && outgoingStream !== initialStream) {
                stopStreamTracks(outgoingStream);
            }
            stopStreamTracks(initialStream);
            return;
        }

        applyActiveStream(outgoingStream, inputSignature, activeInputDeviceId);
    });

    const {
        mutedTrackRecoveryTimerRef,
        streamRecoveryInFlightRef,
        streamRecoveryMetaRef,
        recoverEndedStream
    } = useAudioStreamRecovery({
        audioSessionActiveRef,
        currentInputDeviceIdRef,
        selectedAudioInputRef,
        audioProcessingMode,
        microphoneEnhancementEnabled,
        requestInputStream,
        buildOutgoingStream,
        applyActiveStream,
        updateAudioProcessingStatus,
        streamBuildVersionRef
    });

    const syncVoiceActivationState = useCallback((volume, activeStream) => {
        if (!activeStream) return;

        const audioTrack = activeStream.getAudioTracks()[0];
        if (!audioTrack) return;

        const decision = getVoiceTransmissionDecision({
            isMuted: isMutedRef.current,
            pushToTalkEnabled: pushToTalkEnabledRef.current,
            pushToTalkPressed: pushToTalkPressedRef.current,
            voiceActivationEnabled: voiceActivationEnabledRef.current,
            volume,
            previousMuted: lastMuteStateRef.current ?? false,
            lastVoiceDetectedAt: lastVoiceDetectedAtRef.current,
            now: performance.now(),
            voiceActivationThreshold: voiceActivationThresholdRef.current,
            voiceActivationOpenSensitivity: voiceActivationOpenSensitivityRef.current,
            voiceActivationReleaseDelay: voiceActivationReleaseDelayRef.current,
            voiceActivationNoiseTolerance: voiceActivationNoiseToleranceRef.current
        });
        const monitorDecision = getVoiceTransmissionDecision({
            // Ear-return ignores manual mute and push-to-talk, but intentionally follows
            // voice activation so the user can hear exactly where the voice gate opens.
            isMuted: false,
            pushToTalkEnabled: false,
            voiceActivationEnabled: voiceActivationEnabledRef.current,
            volume,
            previousMuted: monitorVoiceGateMutedRef.current,
            lastVoiceDetectedAt: monitorLastVoiceDetectedAtRef.current,
            now: performance.now(),
            voiceActivationThreshold: voiceActivationThresholdRef.current,
            voiceActivationOpenSensitivity: voiceActivationOpenSensitivityRef.current,
            voiceActivationReleaseDelay: voiceActivationReleaseDelayRef.current,
            voiceActivationNoiseTolerance: voiceActivationNoiseToleranceRef.current
        });
        monitorVoiceGateMutedRef.current = monitorDecision.shouldMuteOutput;
        monitorLastVoiceDetectedAtRef.current = monitorDecision.lastVoiceDetectedAt;
        localMonitorStreamRef.current?.getAudioTracks?.().forEach((track) => {
            track.enabled = !monitorDecision.shouldMuteOutput;
        });
        const { shouldMuteOutput } = decision;
        lastVoiceDetectedAtRef.current = decision.lastVoiceDetectedAt;

        if (lastMuteStateRef.current === shouldMuteOutput) {
            if (audioTrack.enabled !== !shouldMuteOutput) {
                audioTrack.enabled = !shouldMuteOutput;
            }
            syncSfuProducerPaused(shouldMuteOutput);
            setVoiceTransmissionState(decision.state);
            return;
        }

        lastMuteStateRef.current = shouldMuteOutput;
        audioTrack.enabled = !shouldMuteOutput;
        setVoiceTransmissionState(decision.state);

        syncSfuProducerPaused(shouldMuteOutput);
    }, [
        isMutedRef, pushToTalkEnabledRef, pushToTalkPressedRef, syncSfuProducerPaused,
        voiceActivationEnabledRef, voiceActivationNoiseToleranceRef,
        voiceActivationOpenSensitivityRef, voiceActivationReleaseDelayRef, voiceActivationThresholdRef
    ]);

    const {
        audioContextRef,
        liveVoiceVolumeRef,
        audioLevelHealthRef,
        monitoringSetupVersionRef,
        publishMicVolume,
        stopVolumeMonitoring,
        setupVolumeMonitoring
    } = useAudioLevelMonitor({
        setMicVolume,
        syncVoiceActivationState
    });

    usePushToTalkControls({
        activeOutgoingStreamRef,
        liveVoiceVolumeRef,
        pushToTalkEnabled,
        pushToTalkKey,
        pushToTalkKeyRef,
        pushToTalkPressedRef,
        stream,
        syncVoiceActivationState
    });

    const runInitialAudioSetup = useEffectEvent(async (isStillActive) => {
        initialAudioSetupInFlightRef.current = true;

        try {
            const { initialStream, activeInputDeviceId } = await requestInitialAudioSetup({
                selectedAudioInput: selectedAudioInputRef.current,
                selectedAudioOutput: selectedAudioOutputRef.current,
                captureProcessingOptions: getCaptureProcessingOptions(audioProcessingMode),
                setAudioDevices,
                setAudioDeviceNotice,
                setSelectedAudioInput,
                setSelectedAudioOutput,
                previewElementRef: myVideoRef
            });

            if (!isStillActive()) {
                stopStreamTracks(initialStream);
                return;
            }

            const inputSignature = buildInputSignature({
                deviceId: activeInputDeviceId || selectedAudioInputRef.current,
                audioProcessingMode,
                microphoneEnhancementEnabled
            });

            await applyInitialAudioStream(
                initialStream,
                inputSignature,
                activeInputDeviceId,
                isStillActive
            );
        } catch (error) {
            console.warn('Microphone access denied or not available:', error.message);

            try {
                await refreshAudioDevices();
            } catch (enumerateError) {
                console.error('Cannot enumerate devices:', enumerateError);
            }
        } finally {
            initialAudioSetupInFlightRef.current = false;
        }
    });

    useEffect(() => {
        if (!audioSessionActive) {
            return undefined;
        }

        if (!navigator.mediaDevices) {
            console.warn('navigator.mediaDevices not available - likely not HTTPS');
            return;
        }

        let isActive = true;

        const handleDeviceChange = async () => {
            if (!navigator.mediaDevices?.enumerateDevices) return;
            if (!isActive) return;
            const { inputs, outputs } = await refreshAudioDevices();
            if (!isActive) return;

            const selectedInput = selectedAudioInputRef.current;
            if (selectedInput && !inputs.some((device) => device.deviceId === selectedInput)) {
                const fallbackInput = inputs[0]?.deviceId || '';
                setSelectedAudioInput(fallbackInput);
                setAudioDeviceNotice?.({
                    type: 'warning',
                    message: fallbackInput ? '原麦克风已断开，已切换到可用输入设备。' : '麦克风已断开，当前没有可用输入设备。',
                    id: Date.now()
                });
            }

            const selectedOutput = selectedAudioOutputRef.current;
            if (selectedOutput && !outputs.some((device) => device.deviceId === selectedOutput)) {
                const fallbackOutput = outputs[0]?.deviceId || '';
                setSelectedAudioOutput(fallbackOutput);
                setAudioDeviceNotice?.({
                    type: 'warning',
                    message: fallbackOutput ? '原输出设备已断开，已切换到可用扬声器。' : '输出设备已断开，请检查系统声音设备。',
                    id: Date.now()
                });
            }
        };

        void runInitialAudioSetup(() => isActive);

        if (navigator.mediaDevices?.addEventListener) {
            navigator.mediaDevices.addEventListener('devicechange', handleDeviceChange);
        }

        return () => {
            isActive = false;

            if (navigator.mediaDevices?.removeEventListener) {
                navigator.mediaDevices.removeEventListener('devicechange', handleDeviceChange);
            }
        };
    }, [
        refreshAudioDevices,
        setAudioDeviceNotice,
        setSelectedAudioInput,
        setSelectedAudioOutput,
        selectedAudioInputRef,
        selectedAudioOutputRef,
        audioSessionActive
    ]);

    useEffect(() => {
        if (audioSessionActive) return;

        monitoringSetupVersionRef.current += 1;
        stopVolumeMonitoring();
        cleanupMicrophoneGainPipeline();
        cleanupAiNoiseSuppression();
        stopLocalMonitorStream();
        stopStreamTracks(rawInputStreamRef.current);
        if (activeOutgoingStreamRef.current !== rawInputStreamRef.current) {
            stopStreamTracks(activeOutgoingStreamRef.current);
        }
        rawInputStreamRef.current = null;
        activeOutgoingStreamRef.current = null;
        monitorVoiceGateMutedRef.current = false;
        monitorLastVoiceDetectedAtRef.current = 0;
        currentInputDeviceIdRef.current = '';
        appliedInputSignatureRef.current = '';
        initialAudioSetupInFlightRef.current = false;
        updateAudioProcessingStatus({ effectiveMode: 'idle', status: 'idle' });
        publishMicVolume(0, true);
        if (stream) {
            setStream(null);
        }
        if (myVideoRef.current) {
            myVideoRef.current.srcObject = null;
        }
    }, [
        audioSessionActive,
        cleanupAiNoiseSuppression,
        cleanupMicrophoneGainPipeline,
        monitoringSetupVersionRef,
        myVideoRef,
        publishMicVolume,
        setStream,
        stopLocalMonitorStream,
        stopVolumeMonitoring,
        stream,
        updateAudioProcessingStatus
    ]);

    useMicrophoneSwitch({
        active: audioSessionActive, selectedAudioInput, audioProcessingMode, microphoneEnhancementEnabled, stream,
        initialSetupInFlightRef: initialAudioSetupInFlightRef, currentInputDeviceIdRef,
        appliedInputSignatureRef, streamBuildVersionRef, requestInputStream, buildOutgoingStream, applyActiveStream
    });

    useStreamVolumeMonitoring({
        stream, rawInputStreamRef, setupVolumeMonitoring, stopVolumeMonitoring, publishMicVolume
    });

    useOutgoingTrackRecovery({
        stream, activeOutgoingStreamRef, recoveryTimerRef: mutedTrackRecoveryTimerRef,
        recoverEndedStream, mutedRecoveryDelayMs: MUTED_TRACK_RECOVERY_DELAY_MS
    });

    useEffect(() => {
        if (!stream) return;
        syncStreamMuteState(stream, isMuted);
    }, [isMuted, stream, syncStreamMuteState]);

    useLocalMonitorPlayback({
        selectedAudioOutput,
        selfMonitorEnabled, selfMonitorVolume, stream, ensureLocalMonitorAudio,
        stopLocalMonitorStream, activeOutgoingStreamRef,
        localMonitorStreamRef, localMonitorSourceTrackIdRef, monitorVoiceGateMutedRef
    });

    useEffect(() => {
        syncVoiceActivationState(liveVoiceVolumeRef.current, stream);
    }, [
        isMuted,
        liveVoiceVolumeRef,
        pushToTalkEnabled,
        pushToTalkKey,
        stream,
        syncVoiceActivationState,
        voiceActivationEnabled,
        voiceActivationThreshold
    ]);

    useEffect(() => () => {
        stopVolumeMonitoring();
        cleanupMicrophoneGainPipeline();
        cleanupAiNoiseSuppression();
        stopStreamTracks(rawInputStreamRef.current);
        stopStreamTracks(activeOutgoingStreamRef.current);
        publishMicVolume(0, true);
        if (myVideoRef.current) {
            myVideoRef.current.srcObject = null;
        }
        const monitorAudio = localMonitorAudioRef.current;
        stopLocalMonitorStream();
        if (monitorAudio) {
            monitorAudio.remove();
            localMonitorAudioRef.current = null;
        }
        if (audioContextRef.current && audioContextRef.current.state !== 'closed') {
            audioContextRef.current.close().catch(() => {
                /* noop cleanup */
            });
            audioContextRef.current = null;
        }
    }, [
        audioContextRef,
        cleanupAiNoiseSuppression,
        cleanupMicrophoneGainPipeline,
        myVideoRef,
        publishMicVolume,
        stopLocalMonitorStream,
        stopVolumeMonitoring
    ]);

    const getAudioPipelineDiagnostics = useCallback(() => ({
        activeOutgoingTrack: getTrackDiagnostics(activeOutgoingStreamRef.current?.getAudioTracks?.()[0]),
        rawInputTrack: getTrackDiagnostics(rawInputStreamRef.current?.getAudioTracks?.()[0]),
        streamRecovery: {
            inFlight: streamRecoveryInFlightRef.current,
            ...streamRecoveryMetaRef.current
        },
        currentInputDeviceId: currentInputDeviceIdRef.current,
        appliedInputSignature: appliedInputSignatureRef.current,
        levels: { ...audioLevelHealthRef.current },
        limiter: {
            microphoneReductionDb: microphoneLimiterRef.current?.reduction || 0,
            remoteMasterReductionDb: remoteAudioContextRef.current?.__jinvoiceMasterLimiter?.reduction || 0
        },
        processing: {
            ...audioProcessingRuntimeRef.current,
            enhancementEnabled: microphoneEnhancementEnabled
        },
        hasOutgoingProcessing: microphoneEnhancementEnabled ||
            audioProcessingRuntimeRef.current.effectiveMode === AUDIO_PROCESSING_MODES.AI
    }), [
        audioLevelHealthRef,
        audioProcessingRuntimeRef,
        microphoneEnhancementEnabled,
        microphoneLimiterRef,
        remoteAudioContextRef,
        streamRecoveryInFlightRef,
        streamRecoveryMetaRef
    ]);

    return {
        audioContextRef,
        audioProcessingStatus,
        voiceTransmissionState,
        getAudioPipelineDiagnostics
    };
};
