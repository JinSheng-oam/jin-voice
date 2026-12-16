export const normalizeVoiceActivationThreshold = (value) => Math.max(5, Math.min(60, Number(value) || 15));

export const configureVoiceLimiter = (limiter) => {
    if (!limiter) return limiter;
    limiter.threshold.value = -3;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.002;
    limiter.release.value = 0.08;
    return limiter;
};

export const MAX_MEMBER_VOLUME = 1500;

export const memberVolumeKey = (member) => member.userId ? `account:${member.userId}` : member.funId;

export const resolveMemberVolumes = (members, saved) => Object.fromEntries(
    members.filter(member => member?.funId).map(member => [
        member.funId, saved[memberVolumeKey(member)] ?? saved[member.funId] ?? 100
    ])
);

// Reserve a third of the slider for attenuation, normal boost and quiet mics each.
export const sliderToVolume = (position) => {
    if (position <= 100) return position;
    if (position <= 200) return 100 + (position - 100) * 4;
    return 500 + (position - 200) * 10;
};

export const volumeToSlider = (volume) => {
    if (volume <= 100) return volume;
    if (volume <= 500) return 100 + (volume - 100) / 4;
    return 200 + (volume - 500) / 10;
};

export const getPlaybackGainValue = (volume = 100) => {
    const safeVolume = Math.max(0, Math.min(MAX_MEMBER_VOLUME, Number(volume) || 0));

    if (safeVolume <= 100) {
        return Math.pow(safeVolume / 100, 2.2);
    }

    return 1 + ((safeVolume - 100) / 100);
};

export const getVoiceActivationThresholds = ({
    threshold = 15,
    openSensitivity = 6,
    noiseTolerance = 8
} = {}) => {
    const baseThreshold = normalizeVoiceActivationThreshold(threshold);
    const safeOpenSensitivity = Math.max(0, Math.min(12, Number(openSensitivity) || 0));
    const safeNoiseTolerance = Math.max(0, Math.min(16, Number(noiseTolerance) || 0));
    const openThreshold = Math.max(0, Math.min(100, baseThreshold + safeNoiseTolerance - safeOpenSensitivity));
    const closeThreshold = Math.max(0, Math.min(100, openThreshold - (4 + safeOpenSensitivity * 0.5)));

    return {
        openThreshold,
        closeThreshold
    };
};

export const getVoiceTransmissionDecision = ({
    isMuted = false,
    pushToTalkEnabled = false,
    pushToTalkPressed = false,
    voiceActivationEnabled = false,
    volume = 0,
    previousMuted = false,
    lastVoiceDetectedAt = 0,
    now = 0,
    voiceActivationThreshold = 15,
    voiceActivationOpenSensitivity = 6,
    voiceActivationReleaseDelay = 520,
    voiceActivationNoiseTolerance = 8
} = {}) => {
    if (isMuted) {
        return {
            shouldMuteOutput: true,
            state: 'manual-muted',
            lastVoiceDetectedAt
        };
    }

    if (pushToTalkEnabled) {
        const shouldMuteOutput = !pushToTalkPressed;
        return {
            shouldMuteOutput,
            state: shouldMuteOutput ? 'push-to-talk-muted' : 'live',
            lastVoiceDetectedAt
        };
    }

    if (!voiceActivationEnabled) {
        return {
            shouldMuteOutput: false,
            state: 'live',
            lastVoiceDetectedAt: 0
        };
    }

    const { openThreshold, closeThreshold } = getVoiceActivationThresholds({
        threshold: voiceActivationThreshold,
        openSensitivity: voiceActivationOpenSensitivity,
        noiseTolerance: voiceActivationNoiseTolerance
    });

    const safeVolume = Math.max(0, Math.min(100, Number(volume) || 0));
    const safeReleaseDelay = Math.max(0, Number(voiceActivationReleaseDelay) || 0);
    let nextLastVoiceDetectedAt = lastVoiceDetectedAt;
    let shouldMuteOutput;

    if (safeVolume >= openThreshold) {
        nextLastVoiceDetectedAt = now;
        shouldMuteOutput = false;
    } else if (!previousMuted) {
        const withinReleaseWindow = now - nextLastVoiceDetectedAt < safeReleaseDelay;
        shouldMuteOutput = !withinReleaseWindow && safeVolume < closeThreshold;
    } else {
        shouldMuteOutput = safeVolume < openThreshold;
    }

    return {
        shouldMuteOutput,
        state: shouldMuteOutput ? 'voice-gated' : 'live',
        lastVoiceDetectedAt: nextLastVoiceDetectedAt
    };
};
