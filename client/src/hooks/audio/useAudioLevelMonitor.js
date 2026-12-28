import { useCallback, useRef } from 'react';
import { getAudioLevelMetrics } from '../../lib/audioProcessing';
import {
    createEmptyAudioLevelHealth,
    disconnectAudioNode,
    stopStreamTracks
} from './audioPipelineUtils';

export const useAudioLevelMonitor = ({ setMicVolume, syncVoiceActivationState }) => {
    const audioContextRef = useRef(null);
    const analyserRef = useRef(null);
    const analyserSourceRef = useRef(null);
    const analyserSinkRef = useRef(null);
    const voiceAnalyserRef = useRef(null);
    const voiceAnalyserSourceRef = useRef(null);
    const voiceAnalyserInputStreamRef = useRef(null);
    const volumeFrameRef = useRef(null);
    const analyserStreamRef = useRef(null);
    const analyserInputStreamRef = useRef(null);
    const analyserResumeCleanupRef = useRef(null);
    const monitoringSetupVersionRef = useRef(0);
    const micVolumePublishRef = useRef({ volume: 0, time: 0 });
    const liveMicVolumeRef = useRef(0);
    const liveVoiceVolumeRef = useRef(0);
    const audioLevelHealthRef = useRef(createEmptyAudioLevelHealth());

    const stopVolumeMonitoring = useCallback(() => {
        if (volumeFrameRef.current) {
            cancelAnimationFrame(volumeFrameRef.current);
            volumeFrameRef.current = null;
        }

        analyserResumeCleanupRef.current?.();
        analyserResumeCleanupRef.current = null;

        disconnectAudioNode(analyserSourceRef.current);
        disconnectAudioNode(analyserSinkRef.current);
        disconnectAudioNode(voiceAnalyserSourceRef.current);
        stopStreamTracks(analyserInputStreamRef.current);
        stopStreamTracks(voiceAnalyserInputStreamRef.current);
        analyserSourceRef.current = null;
        analyserSinkRef.current = null;
        analyserRef.current = null;
        voiceAnalyserRef.current = null;
        voiceAnalyserSourceRef.current = null;
        voiceAnalyserInputStreamRef.current = null;
        analyserStreamRef.current = null;
        analyserInputStreamRef.current = null;
    }, []);

    const publishMicVolume = useCallback((nextVolume, force = false) => {
        liveMicVolumeRef.current = nextVolume;

        const now = performance.now();
        const previous = micVolumePublishRef.current;
        const changedEnough = Math.abs(nextVolume - previous.volume) >= 4;
        const staleEnough = now - previous.time >= 120;
        const zeroTransition = nextVolume === 0 && previous.volume !== 0;

        if (!force && !changedEnough && !staleEnough && !zeroTransition) {
            return;
        }

        micVolumePublishRef.current = { volume: nextVolume, time: now };
        setMicVolume(nextVolume);
    }, [setMicVolume]);

    const setupVolumeMonitoring = useCallback((inputStream, outputStream = inputStream) => {
        const setupVersion = ++monitoringSetupVersionRef.current;
        stopVolumeMonitoring();
        audioLevelHealthRef.current = createEmptyAudioLevelHealth();

        const initMonitoring = async () => {
            try {
                if (!audioContextRef.current) {
                    audioContextRef.current = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
                }

                const audioContext = audioContextRef.current;
                const ensureAnalyserContext = () => {
                    if (audioContext.state !== 'suspended') return;

                    audioContext.resume().catch(() => {
                        /* wait for user interaction */
                    });
                };

                ensureAnalyserContext();

                const analyserInputStream = inputStream.clone();
                const voiceAnalyserInputStream = outputStream.clone();
                analyserInputStream.getAudioTracks().forEach((track) => {
                    track.enabled = true;
                });
                voiceAnalyserInputStream.getAudioTracks().forEach((track) => {
                    track.enabled = true;
                });

                if (setupVersion !== monitoringSetupVersionRef.current) {
                    stopStreamTracks(analyserInputStream);
                    stopStreamTracks(voiceAnalyserInputStream);
                    return;
                }

                const source = audioContext.createMediaStreamSource(analyserInputStream);
                const analyser = audioContext.createAnalyser();
                const voiceSource = audioContext.createMediaStreamSource(voiceAnalyserInputStream);
                const voiceAnalyser = audioContext.createAnalyser();
                const silentGain = audioContext.createGain();
                analyser.fftSize = 2048;
                analyser.smoothingTimeConstant = 0.85;
                voiceAnalyser.fftSize = 1024;
                voiceAnalyser.smoothingTimeConstant = 0.72;
                source.connect(analyser);
                analyser.connect(silentGain);
                voiceSource.connect(voiceAnalyser);
                voiceAnalyser.connect(silentGain);
                silentGain.gain.value = 0;
                silentGain.connect(audioContext.destination);

                analyserSourceRef.current = source;
                analyserRef.current = analyser;
                voiceAnalyserSourceRef.current = voiceSource;
                voiceAnalyserRef.current = voiceAnalyser;
                analyserSinkRef.current = silentGain;
                analyserStreamRef.current = outputStream;
                analyserInputStreamRef.current = analyserInputStream;
                voiceAnalyserInputStreamRef.current = voiceAnalyserInputStream;

                const cleanupInteractionResume = () => {
                    window.removeEventListener('pointerdown', ensureAnalyserContext);
                    window.removeEventListener('keydown', ensureAnalyserContext);
                    window.removeEventListener('touchstart', ensureAnalyserContext);
                };

                window.addEventListener('pointerdown', ensureAnalyserContext);
                window.addEventListener('keydown', ensureAnalyserContext);
                window.addEventListener('touchstart', ensureAnalyserContext);

                const dataArray = new Float32Array(analyser.fftSize);
                const voiceDataArray = new Float32Array(voiceAnalyser.fftSize);
                let lastSampleAt = 0;
                const checkVolume = (timestamp = performance.now()) => {
                    if (!analyserRef.current || !voiceAnalyserRef.current) return;

                    if (timestamp - lastSampleAt < 32) {
                        volumeFrameRef.current = requestAnimationFrame(checkVolume);
                        return;
                    }
                    lastSampleAt = timestamp;

                    const monitoredTrack = analyserInputStreamRef.current?.getAudioTracks?.()[0];
                    if (!monitoredTrack || monitoredTrack.readyState === 'ended' || monitoredTrack.muted) {
                        liveVoiceVolumeRef.current = 0;
                        syncVoiceActivationState(0, analyserStreamRef.current);
                        publishMicVolume(0);
                        volumeFrameRef.current = requestAnimationFrame(checkVolume);
                        return;
                    }

                    analyserRef.current.getFloatTimeDomainData(dataArray);
                    voiceAnalyserRef.current.getFloatTimeDomainData(voiceDataArray);

                    const rawMetrics = getAudioLevelMetrics(dataArray);
                    const processedMetrics = getAudioLevelMetrics(voiceDataArray);
                    liveVoiceVolumeRef.current = processedMetrics.volume;
                    audioLevelHealthRef.current = {
                        rawVolume: rawMetrics.volume,
                        processedVolume: processedMetrics.volume,
                        rawPeak: rawMetrics.peak,
                        processedPeak: processedMetrics.peak,
                        rawClipFrames: audioLevelHealthRef.current.rawClipFrames + (rawMetrics.clipped ? 1 : 0),
                        processedClipFrames: audioLevelHealthRef.current.processedClipFrames + (processedMetrics.clipped ? 1 : 0),
                        lastUpdatedAt: performance.now()
                    };

                    syncVoiceActivationState(processedMetrics.volume, analyserStreamRef.current);
                    publishMicVolume(rawMetrics.volume);
                    volumeFrameRef.current = requestAnimationFrame(checkVolume);
                };

                analyserResumeCleanupRef.current = cleanupInteractionResume;
                checkVolume();
            } catch (error) {
                console.warn('Audio analyser not available:', error);
            }
        };

        void initMonitoring();
    }, [publishMicVolume, stopVolumeMonitoring, syncVoiceActivationState]);

    return {
        audioContextRef,
        liveVoiceVolumeRef,
        audioLevelHealthRef,
        monitoringSetupVersionRef,
        publishMicVolume,
        stopVolumeMonitoring,
        setupVolumeMonitoring
    };
};
