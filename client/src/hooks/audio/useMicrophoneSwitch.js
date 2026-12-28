import { useEffect } from 'react';
import { recordClientMetric } from '../../lib/telemetry';
import { buildInputSignature, stopStreamTracks } from './audioPipelineUtils';

export const useMicrophoneSwitch = ({
    active, selectedAudioInput, audioProcessingMode, microphoneEnhancementEnabled, stream,
    initialSetupInFlightRef, currentInputDeviceIdRef, appliedInputSignatureRef,
    streamBuildVersionRef, requestInputStream, buildOutgoingStream, applyActiveStream
}) => {
    useEffect(() => {
        if (!active || !navigator.mediaDevices?.getUserMedia) return;
        if (initialSetupInFlightRef.current) return;
        const targetDeviceId = selectedAudioInput || '';
        const signature = buildInputSignature({
            deviceId: targetDeviceId || currentInputDeviceIdRef.current,
            audioProcessingMode,
            microphoneEnhancementEnabled
        });
        if (
            stream &&
            appliedInputSignatureRef.current === signature &&
            (!targetDeviceId || currentInputDeviceIdRef.current === targetDeviceId)
        ) {
            return;
        }
        let cancelled = false;
        const buildVersion = streamBuildVersionRef ? ++streamBuildVersionRef.current : 0;
        const isCurrentBuild = () => !cancelled && (!streamBuildVersionRef || streamBuildVersionRef.current === buildVersion);
        const startedAt = performance.now();

        const switchMicrophone = async () => {
            try {
                const inputStream = await requestInputStream(targetDeviceId);
                if (!isCurrentBuild()) return stopStreamTracks(inputStream);
                const outgoingStream = await buildOutgoingStream(inputStream, isCurrentBuild);
                if (!isCurrentBuild() || !outgoingStream) {
                    if (outgoingStream && outgoingStream !== inputStream) stopStreamTracks(outgoingStream);
                    stopStreamTracks(inputStream);
                    return;
                }
                const resolvedDeviceId = targetDeviceId || inputStream.getAudioTracks?.()[0]?.getSettings?.().deviceId || '';
                const appliedSignature = buildInputSignature({
                    deviceId: resolvedDeviceId,
                    audioProcessingMode,
                    microphoneEnhancementEnabled
                });
                applyActiveStream(outgoingStream, appliedSignature, resolvedDeviceId);
                recordClientMetric('device_switch_succeeded', performance.now() - startedAt);
            } catch (error) {
                if (!isCurrentBuild()) return;
                recordClientMetric('device_switch_failed', performance.now() - startedAt);
                console.error('Mic switch failed:', error);
            }
        };
        void switchMicrophone();
        return () => { cancelled = true; };
    }, [
        active, appliedInputSignatureRef, applyActiveStream, audioProcessingMode,
        buildOutgoingStream, currentInputDeviceIdRef, initialSetupInFlightRef,
        microphoneEnhancementEnabled, requestInputStream, selectedAudioInput, stream,
        streamBuildVersionRef
    ]);
};
