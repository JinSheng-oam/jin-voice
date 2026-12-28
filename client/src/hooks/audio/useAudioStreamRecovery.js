import { useCallback, useRef } from 'react';
import { recordClientMetric } from '../../lib/telemetry';
import { buildInputSignature, stopStreamTracks } from './audioPipelineUtils';

const STREAM_RECOVERY_MIN_INTERVAL_MS = 1500;
const STREAM_RECOVERY_MAX_BACKOFF_MS = 10000;

export const useAudioStreamRecovery = ({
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
}) => {
    const mutedTrackRecoveryTimerRef = useRef(null);
    const streamRecoveryInFlightRef = useRef(false);
    const streamRecoveryMetaRef = useRef({
        attempts: 0,
        lastReason: null,
        lastError: null,
        lastStartedAt: 0,
        lastSucceededAt: 0,
        lastFailedAt: 0,
        nextAllowedAt: 0,
        lastLoggedAt: 0
    });

    const recoverEndedStream = useCallback(async (reason = 'unknown') => {
        if (
            !audioSessionActiveRef.current ||
            streamRecoveryInFlightRef.current ||
            !navigator.mediaDevices?.getUserMedia
        ) {
            return;
        }

        const now = performance.now();
        const recoveryMeta = streamRecoveryMetaRef.current;
        if (now < recoveryMeta.nextAllowedAt) {
            return;
        }

        streamRecoveryInFlightRef.current = true;
        const buildVersion = streamBuildVersionRef ? ++streamBuildVersionRef.current : 0;
        const isCurrentBuild = () => audioSessionActiveRef.current && (!streamBuildVersionRef || streamBuildVersionRef.current === buildVersion);
        updateAudioProcessingStatus({ status: 'recovering' });
        streamRecoveryMetaRef.current = {
            ...recoveryMeta,
            attempts: recoveryMeta.attempts + 1,
            lastReason: reason,
            lastStartedAt: now,
            nextAllowedAt: now + STREAM_RECOVERY_MIN_INTERVAL_MS
        };

        try {
            const fallbackDeviceId = currentInputDeviceIdRef.current || selectedAudioInputRef.current;
            const nextSignature = buildInputSignature({
                deviceId: fallbackDeviceId,
                audioProcessingMode,
                microphoneEnhancementEnabled
            });
            const freshInputStream = await requestInputStream(fallbackDeviceId);
            if (!isCurrentBuild()) {
                stopStreamTracks(freshInputStream);
                return;
            }
            const outgoingStream = await buildOutgoingStream(freshInputStream, isCurrentBuild);
            if (!isCurrentBuild() || !outgoingStream) {
                if (outgoingStream && outgoingStream !== freshInputStream) stopStreamTracks(outgoingStream);
                stopStreamTracks(freshInputStream);
                return;
            }
            applyActiveStream(outgoingStream, nextSignature, fallbackDeviceId);
            const succeededAt = performance.now();
            recordClientMetric('audio_recovery_succeeded', succeededAt - now);
            streamRecoveryMetaRef.current = {
                ...streamRecoveryMetaRef.current,
                attempts: 0,
                lastError: null,
                lastSucceededAt: succeededAt,
                nextAllowedAt: succeededAt + STREAM_RECOVERY_MIN_INTERVAL_MS
            };
        } catch (error) {
            const failedAt = performance.now();
            recordClientMetric('audio_recovery_failed', failedAt - now);
            const attempts = streamRecoveryMetaRef.current.attempts;
            const backoff = Math.min(
                STREAM_RECOVERY_MAX_BACKOFF_MS,
                STREAM_RECOVERY_MIN_INTERVAL_MS * (2 ** Math.min(attempts, 3))
            );
            const shouldLog = failedAt - streamRecoveryMetaRef.current.lastLoggedAt > 5000;
            streamRecoveryMetaRef.current = {
                ...streamRecoveryMetaRef.current,
                lastError: error?.message || String(error),
                lastFailedAt: failedAt,
                nextAllowedAt: failedAt + backoff,
                lastLoggedAt: shouldLog ? failedAt : streamRecoveryMetaRef.current.lastLoggedAt
            };
            if (shouldLog) {
                console.error('[Audio] Failed to recover ended outgoing stream:', error);
            }
            updateAudioProcessingStatus({
                status: 'error',
                lastError: error?.message || String(error)
            });
        } finally {
            streamRecoveryInFlightRef.current = false;
        }
    }, [
        applyActiveStream,
        audioProcessingMode,
        audioSessionActiveRef,
        buildOutgoingStream,
        currentInputDeviceIdRef,
        microphoneEnhancementEnabled,
        requestInputStream,
        selectedAudioInputRef,
        streamBuildVersionRef,
        updateAudioProcessingStatus
    ]);

    return {
        mutedTrackRecoveryTimerRef,
        streamRecoveryInFlightRef,
        streamRecoveryMetaRef,
        recoverEndedStream
    };
};
