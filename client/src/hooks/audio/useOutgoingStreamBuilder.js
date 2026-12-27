import { useCallback, useRef } from 'react';
import { createVoiceCaptureConstraints } from '../../lib/audioDevices';
import {
    AUDIO_PROCESSING_MODES,
    getAiInputFormatIssue,
    getCaptureProcessingOptions,
    loadAiNoiseSuppressionModule,
    sanitizeAudioProcessingMode,
    supportsAiNoiseSuppression
} from '../../lib/audioProcessing';
import { configureVoiceLimiter } from '../../lib/audioUtils';
import { disconnectAudioNode, stopStreamTracks } from './audioPipelineUtils';

const OUTGOING_MAKEUP_GAIN = 1.25;

export const useOutgoingStreamBuilder = ({
    audioProcessingMode,
    microphoneEnhancementEnabled,
    rawInputStreamRef,
    updateAudioProcessingStatus
}) => {
    const microphoneGainContextRef = useRef(null);
    const microphoneGainSourceRef = useRef(null);
    const microphoneGainNodeRef = useRef(null);
    const microphoneCompressorRef = useRef(null);
    const microphoneLimiterRef = useRef(null);
    const microphoneGainDestinationRef = useRef(null);
    const microphoneGainSinkRef = useRef(null);
    const microphoneGainResumeCleanupRef = useRef(null);
    const aiNoiseSuppressionProcessorRef = useRef(null);

    const cleanupMicrophoneGainPipeline = useCallback(() => {
        microphoneGainResumeCleanupRef.current?.();
        microphoneGainResumeCleanupRef.current = null;
        disconnectAudioNode(microphoneGainSourceRef.current);
        disconnectAudioNode(microphoneGainNodeRef.current);
        disconnectAudioNode(microphoneCompressorRef.current);
        disconnectAudioNode(microphoneLimiterRef.current);
        disconnectAudioNode(microphoneGainSinkRef.current);
        microphoneGainSourceRef.current = null;
        microphoneGainNodeRef.current = null;
        microphoneCompressorRef.current = null;
        microphoneLimiterRef.current = null;
        microphoneGainDestinationRef.current = null;
        microphoneGainSinkRef.current = null;

        if (microphoneGainContextRef.current && microphoneGainContextRef.current.state !== 'closed') {
            microphoneGainContextRef.current.close().catch(() => {
                /* noop cleanup */
            });
        }

        microphoneGainContextRef.current = null;
    }, []);

    const cleanupAiNoiseSuppression = useCallback(() => {
        const processor = aiNoiseSuppressionProcessorRef.current;
        aiNoiseSuppressionProcessorRef.current = null;

        try {
            processor?.stopProcessing?.();
        } catch {
            /* noop cleanup */
        }
    }, []);

    const buildOutgoingStream = useCallback(async (inputStream, isStillActive = () => true) => {
        // `rawInputStreamRef` is the stable source for metering and ear-return.
        // Any enhancement pipeline must preserve that separation, otherwise we reintroduce
        // the old class of bugs where ear-return works but the sent track is silent (or vice versa).
        const previousRawInputStream = rawInputStreamRef.current;
        const requestedMode = sanitizeAudioProcessingMode(audioProcessingMode);
        const aiSupported = supportsAiNoiseSuppression();
        const sourceTrack = inputStream.getAudioTracks?.()[0];
        let processingSourceStream = inputStream;
        let effectiveMode = requestedMode;
        let fallbackReason = null;
        let lastError = null;
        let nextAiProcessor = null;

        if (requestedMode === AUDIO_PROCESSING_MODES.AI) {
            if (!aiSupported) {
                effectiveMode = AUDIO_PROCESSING_MODES.STANDARD;
                fallbackReason = '当前浏览器不支持 AI 音轨处理，已回退到标准降噪';
            } else if (!sourceTrack) {
                effectiveMode = AUDIO_PROCESSING_MODES.STANDARD;
                fallbackReason = '麦克风音轨不可用，已回退到标准降噪';
            } else {
                let processor = null;

                try {
                    updateAudioProcessingStatus({ status: 'loading' });
                    if (sourceTrack.applyConstraints) {
                        await sourceTrack.applyConstraints({
                            sampleRate: { exact: 48000 },
                            channelCount: { exact: 1 }
                        });
                    }

                    const formatIssue = getAiInputFormatIssue(sourceTrack.getSettings?.() || {});
                    if (formatIssue) throw new Error(formatIssue);

                    const { NoiseSuppressionProcessor } = await loadAiNoiseSuppressionModule();
                    if (!NoiseSuppressionProcessor.isSupported()) {
                        throw new Error('MediaStreamTrack Insertable Streams is unavailable');
                    }

                    processor = new NoiseSuppressionProcessor();
                    const processedTrack = await processor.startProcessing(sourceTrack);
                    if (!processedTrack || processedTrack.readyState === 'ended') {
                        throw new Error('RNNoise returned an unavailable audio track');
                    }

                    nextAiProcessor = processor;
                    processingSourceStream = new MediaStream([processedTrack]);
                } catch (error) {
                    try {
                        processor?.stopProcessing?.();
                    } catch {
                        /* noop cleanup */
                    }

                    effectiveMode = AUDIO_PROCESSING_MODES.STANDARD;
                    lastError = error?.message || String(error);
                    fallbackReason = 'AI 降噪初始化失败，已回退到标准降噪';
                    console.warn('[Audio] RNNoise unavailable, using browser noise suppression:', error);
                }
            }

            if (effectiveMode === AUDIO_PROCESSING_MODES.STANDARD && sourceTrack?.applyConstraints) {
                try {
                    await sourceTrack.applyConstraints(createVoiceCaptureConstraints({
                        ...getCaptureProcessingOptions(AUDIO_PROCESSING_MODES.STANDARD)
                    }));
                } catch (error) {
                    lastError = lastError || error?.message || String(error);
                }
            }
        }

        if (!isStillActive()) {
            try {
                nextAiProcessor?.stopProcessing?.();
            } catch {
                /* noop cleanup */
            }
            if (processingSourceStream !== inputStream) {
                stopStreamTracks(processingSourceStream);
            }
            stopStreamTracks(inputStream);
            return null;
        }

        // Keep the previous outgoing chain alive while the lazy RNNoise module initializes.
        // Tear it down only after the replacement track is ready to minimize audible gaps.
        cleanupMicrophoneGainPipeline();
        cleanupAiNoiseSuppression();
        aiNoiseSuppressionProcessorRef.current = nextAiProcessor;
        rawInputStreamRef.current = inputStream;

        if (previousRawInputStream && previousRawInputStream !== inputStream) {
            stopStreamTracks(previousRawInputStream);
        }

        updateAudioProcessingStatus({
            requestedMode,
            effectiveMode,
            status: fallbackReason ? 'fallback' : 'active',
            aiSupported,
            fallbackReason,
            lastError
        });

        if (!microphoneEnhancementEnabled) {
            return processingSourceStream;
        }

        const AudioContextClass = window.AudioContext || window.webkitAudioContext;
        if (!AudioContextClass) {
            return processingSourceStream;
        }

        const microphoneGainContext = new AudioContextClass({ latencyHint: 'interactive' });
        microphoneGainContextRef.current = microphoneGainContext;

        const ensureMicrophoneGainContext = () => {
            if (microphoneGainContext.state !== 'suspended') return;

            microphoneGainContext.resume().catch(() => {
                /* wait for user interaction */
            });
        };

        ensureMicrophoneGainContext();

        const source = microphoneGainContext.createMediaStreamSource(processingSourceStream);
        const gainNode = microphoneGainContext.createGain();
        const compressor = microphoneGainContext.createDynamicsCompressor();
        const limiter = microphoneGainContext.createDynamicsCompressor();
        const destination = microphoneGainContext.createMediaStreamDestination();
        const silentSink = microphoneGainContext.createGain();

        gainNode.gain.value = OUTGOING_MAKEUP_GAIN;
        compressor.threshold.value = -18;
        compressor.knee.value = 8;
        compressor.ratio.value = 2;
        compressor.attack.value = 0.006;
        compressor.release.value = 0.14;
        configureVoiceLimiter(limiter);
        silentSink.gain.value = 0;

        source.connect(gainNode);
        gainNode.connect(compressor);
        compressor.connect(limiter);
        limiter.connect(destination);
        limiter.connect(silentSink);

        silentSink.connect(microphoneGainContext.destination);

        microphoneGainSourceRef.current = source;
        microphoneGainNodeRef.current = gainNode;
        microphoneCompressorRef.current = compressor;
        microphoneLimiterRef.current = limiter;
        microphoneGainDestinationRef.current = destination;
        microphoneGainSinkRef.current = silentSink;

        window.addEventListener('pointerdown', ensureMicrophoneGainContext);
        window.addEventListener('keydown', ensureMicrophoneGainContext);
        window.addEventListener('touchstart', ensureMicrophoneGainContext);

        microphoneGainResumeCleanupRef.current = () => {
            window.removeEventListener('pointerdown', ensureMicrophoneGainContext);
            window.removeEventListener('keydown', ensureMicrophoneGainContext);
            window.removeEventListener('touchstart', ensureMicrophoneGainContext);
        };

        return destination.stream;
    }, [
        audioProcessingMode,
        cleanupAiNoiseSuppression,
        cleanupMicrophoneGainPipeline,
        microphoneEnhancementEnabled,
        rawInputStreamRef,
        updateAudioProcessingStatus
    ]);

    return {
        microphoneLimiterRef,
        cleanupMicrophoneGainPipeline,
        cleanupAiNoiseSuppression,
        buildOutgoingStream
    };
};
