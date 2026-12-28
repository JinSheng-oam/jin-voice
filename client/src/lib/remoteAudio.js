import { configureVoiceLimiter, getPlaybackGainValue } from './audioUtils';

const getAudioContextClass = () => window.AudioContext || window.webkitAudioContext;
const normalizeSinkId = (sinkId) => (sinkId && sinkId !== 'default' ? sinkId : '');
const isContextResumable = (ctx) => Boolean(ctx && ctx.state && ctx.state !== 'running' && ctx.state !== 'closed');

export const shouldUseDirectMediaPlayback = () => {
    if (typeof navigator === 'undefined') return false;
    const ua = navigator.userAgent || '';
    return /iP(hone|ad|od)/i.test(ua) ||
        (navigator.platform === 'MacIntel' && Number(navigator.maxTouchPoints) > 1);
};

const configureMobileAudioSession = (type = 'play-and-record') => {
    if (typeof navigator === 'undefined' || !navigator.audioSession) return;
    try {
        if (navigator.audioSession.type !== type) {
            navigator.audioSession.type = type;
        }
    } catch {
        /* ignore unsupported audioSession transitions */
    }
};

const ensureSharedAudioContext = (remoteAudioContextRef) => {
    const AudioContextClass = getAudioContextClass();
    if (!AudioContextClass) {
        throw new Error('AudioContext is not supported in this browser');
    }

    if (!remoteAudioContextRef.current) {
        remoteAudioContextRef.current = new AudioContextClass({ latencyHint: 'interactive' });
    }

    return remoteAudioContextRef.current;
};

// WaveShaper clamps its input to [-1, 1]. Reserve headroom before the
// curve so compressor overshoots round off instead of hard clipping.
export const connectPlaybackOutput = (ctx, limiter) => {
    const headroom = ctx.createGain();
    headroom.gain.value = 0.25;
    const guard = ctx.createWaveShaper();
    guard.curve = Float32Array.from({ length: 8193 }, (_, index) => {
        const x = (index - 4096) / 1024;
        const excess = Math.abs(x) - 0.85;
        return excess <= 0 ? x : Math.sign(x) * (0.85 + 0.14 * Math.tanh(excess / 0.14));
    });
    limiter.connect(headroom);
    headroom.connect(guard);
    guard.connect(ctx.destination);
};

const ensureMasterLimiter = (ctx) => {
    if (!ctx.__jinvoiceMasterLimiter) {
        const limiter = ctx.createDynamicsCompressor();
        configureVoiceLimiter(limiter);
        connectPlaybackOutput(ctx, limiter);
        ctx.__jinvoiceMasterLimiter = limiter;
    }

    return ctx.__jinvoiceMasterLimiter;
};

const disconnectNode = (node) => {
    if (!node) return;
    try {
        node.disconnect();
    } catch {
        /* noop cleanup */
    }
};

export const cleanupRemoteAudioEntry = (userData) => {
    if (!userData?.audioElement) return;

    const audioElement = userData.audioElement;
    audioElement.pause();
    audioElement.srcObject = null;

    disconnectNode(audioElement._source);
    disconnectNode(audioElement._gainNode);
    disconnectNode(audioElement._leveler);
    audioElement._leveler = null;
    audioElement._source = null;
    audioElement._gainNode = null;


    if (audioElement.parentNode) {
        audioElement.parentNode.removeChild(audioElement);
    }
};

const sinkChanges = new WeakMap();

const routeOutput = (target, sinkId) => {
    if (!target || sinkId == null) return;
    const id = normalizeSinkId(sinkId);
    const previous = sinkChanges.get(target);
    if (previous?.id === id) return previous.task;
    const change = { id };
    sinkChanges.set(target, change);
    change.task = Promise.resolve(previous?.task).then(async () => {
        if (sinkChanges.get(target) !== change) return;
        try {
            if (target.setSinkId) await target.setSinkId(id);
            else if (id) throw new Error('Output selection unavailable');
            return true;
        } catch {
            if (sinkChanges.get(target) === change) sinkChanges.delete(target);
            return false;
        }
    });
    return change.task;
};

export const syncRemoteAudioOutputDevice = async ({ sinkId, remoteAudioContextRef, remoteAudiosRef }) => {
    const tasks = [routeOutput(remoteAudioContextRef.current, sinkId)];
    remoteAudiosRef.current.forEach(({ audioElement }) => {
        if (!audioElement?._gainNode) tasks.push(routeOutput(audioElement, sinkId));
    });
    return (await Promise.all(tasks)).every(result => result !== false);
};

const setLeveler = (audio, enabled) => {
    if (!audio._source || Boolean(audio._leveler) === enabled) return;
    const source = audio._source;
    if (enabled) {
        const compressor = source.context.createDynamicsCompressor();
        compressor.threshold.value = -28;
        compressor.knee.value = 12;
        compressor.ratio.value = 3;
        compressor.attack.value = 0.008;
        compressor.release.value = 0.25;
        source.disconnect(audio._gainNode);
        source.connect(compressor);
        compressor.connect(audio._gainNode);
        audio._leveler = compressor;
    } else {
        source.disconnect(audio._leveler);
        audio._leveler.disconnect();
        audio._leveler = null;
        source.connect(audio._gainNode);
    }
};

const updatePlayback = (audio, volume, deafened, level = false) => {
    const gain = deafened ? 0 : getPlaybackGainValue(volume);
    if (audio._gainNode) {
        // Keep the hidden <audio> element muted so mobile browsers allow autoplay
        // without duplicating Web Audio output while still decoding WebRTC audio.
        audio.muted = true;
        audio.volume = 0;
        const { gain: param, context } = audio._gainNode;
        if (audio._targetGain !== gain) {
            if (param.setTargetAtTime && audio._targetGain !== undefined) {
                const now = context.currentTime;
                if (gain === 0) {
                    param.cancelScheduledValues(now);
                    param.setValueAtTime(0, now);
                } else {
                    param.cancelAndHoldAtTime?.(now);
                    param.setTargetAtTime(gain, now, 0.006);
                }
            } else {
                param.value = gain;
            }
            audio._targetGain = gain;
        }
        setLeveler(audio, level);
    } else {
        audio.muted = deafened || gain === 0;
        audio.volume = Math.min(gain, 1);
    }
};

export const playRemoteStream = ({
    remoteStream, userId, userVolumes, isDeafened, selectedAudioOutput, remoteAudioContextRef,
    levelEnabled = false, onPlaybackBlocked
}) => {
    configureMobileAudioSession('play-and-record');
    const audio = document.createElement('audio');
    audio.id = `sfu-audio-${userId}`;
    audio.srcObject = remoteStream;
    audio.autoplay = true;
    audio.playsInline = true;
    audio.setAttribute?.('playsinline', '');
    audio.style.display = 'none';
    if (!shouldUseDirectMediaPlayback()) {
        try {
            const ctx = ensureSharedAudioContext(remoteAudioContextRef);
            const limiter = ensureMasterLimiter(ctx);
            audio._source = ctx.createMediaStreamSource(remoteStream);
            audio._gainNode = ctx.createGain();
            audio._source.connect(audio._gainNode);
            audio._gainNode.connect(limiter);
            // Keep the WebRTC element muted & alive without duplicating Web Audio output.
            audio.muted = true;
            audio.volume = 0;
            if (!isDeafened && isContextResumable(ctx)) {
                // On mobile Chromium, ctx.resume() outside a user gesture can stay pending
                // indefinitely instead of rejecting, so flag blocked until it reaches running.
                onPlaybackBlocked?.(true);
                Promise.resolve(ctx.resume()).then(() => {
                    if (!isDeafened && !isContextResumable(ctx) && audio.paused !== true) {
                        onPlaybackBlocked?.(false);
                    }
                }).catch(() => {
                    if (!isDeafened) onPlaybackBlocked?.(true);
                });
            }
        } catch (error) {
            disconnectNode(audio._source);
            disconnectNode(audio._gainNode);
            audio._source = audio._gainNode = null;
            console.error('[SFU] Web Audio unavailable; playback capped at 100%:', error);
        }
    }
    updatePlayback(audio, userVolumes[userId], isDeafened, levelEnabled);
    void routeOutput(audio._gainNode ? remoteAudioContextRef.current : audio, selectedAudioOutput);
    document.body.appendChild(audio);
    const playPromise = audio.play?.();
    if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {
            if (!isDeafened) onPlaybackBlocked?.(true);
        });
    }
    return audio;
};

export const unlockRemoteAudioPlayback = async ({
    remoteAudioContextRef,
    remoteAudiosRef,
    isDeafened = false,
    createContext = false,
    onBlockedChange
} = {}) => {
    if (isDeafened) {
        onBlockedChange?.(false);
        return true;
    }
    configureMobileAudioSession('play-and-record');

    let ctx = remoteAudioContextRef?.current || null;
    if (!ctx && createContext && !shouldUseDirectMediaPlayback() && getAudioContextClass()) {
        try {
            ctx = ensureSharedAudioContext(remoteAudioContextRef);
        } catch {
            ctx = null;
        }
    }

    let blocked = false;
    const tasks = [];
    // Trigger ctx.resume() and audio.play() synchronously in the same user-gesture tick.
    if (ctx && isContextResumable(ctx)) {
        const resumeTask = Promise.race([
            Promise.resolve(ctx.resume())
                .then(() => {
                    if (isContextResumable(ctx)) blocked = true;
                })
                .catch(() => {
                    blocked = true;
                }),
            new Promise((resolve) => {
                setTimeout(() => {
                    if (isContextResumable(ctx)) blocked = true;
                    resolve();
                }, 500);
            })
        ]);
        tasks.push(resumeTask);
    }

    const entries = Array.from(remoteAudiosRef?.current?.values?.() || []);
    for (const { audioElement } of entries) {
        if (!audioElement || typeof audioElement.play !== 'function') continue;
        if (audioElement.paused === false) continue;
        tasks.push(
            Promise.resolve(audioElement.play()).catch(() => {
                blocked = true;
            })
        );
    }

    await Promise.all(tasks);
    onBlockedChange?.(blocked);
    return !blocked;
};

export const syncRemotePlaybackVolume = ({
    userVolumes = {}, remoteAudiosRef, remoteAudioContextRef, isDeafened = false, leveledPeers = {}
}) => {
    const ctx = remoteAudioContextRef.current;
    remoteAudiosRef.current.forEach(({ audioElement }, peerId) => {
        if (!audioElement) return;
        updatePlayback(audioElement, userVolumes[peerId], isDeafened, !!leveledPeers[peerId]);
        if (!isDeafened && audioElement.paused && typeof audioElement.play === 'function') {
            Promise.resolve(audioElement.play()).catch(() => {});
        }
    });
    if (!ctx || ctx.state === 'closed') return;
    // A previous suspend may still be pending when the user unmutes.
    const changed = ctx.__jinvoiceDeafened !== undefined && ctx.__jinvoiceDeafened !== isDeafened;
    ctx.__jinvoiceDeafened = isDeafened;
    if (isDeafened && (changed || ctx.state === 'running')) ctx.suspend().catch(() => {});
    if (!isDeafened && (changed || isContextResumable(ctx))) ctx.resume().catch(() => {});
};

// Meter taps do not feed the destination. Only the open member menu owns them.
export const observePlayback = (audio, report) => {
    if (!audio?._gainNode) {
        report({ fallback: Boolean(audio) });
        return;
    }
    const taps = [audio._source, audio._gainNode].map(node => {
        const analyser = node.context.createAnalyser();
        analyser.fftSize = 4096;
        node.connect(analyser);
        const data = new Float32Array(analyser.fftSize);
        return {
            read() {
                analyser.getFloatTimeDomainData(data);
                let peak = 0;
                for (const sample of data) peak = Math.max(peak, Math.abs(sample));
                return peak ? Math.round(20 * Math.log10(peak)) : null;
            },
            close() { node.disconnect(analyser); }
        };
    });
    const tick = () => report({ input: taps[0].read(), output: taps[1].read(), fallback: false });
    tick();
    const timer = setInterval(tick, 150);
    return () => {
        clearInterval(timer);
        taps.forEach(tap => { try { tap.close(); } catch { /* track already removed */ } });
    };
};
