import {
    calculateLossRate,
    classifyInboundAudioQuality,
    updateAudioAdaptation
} from '../lib/audioNetwork';

export const createInitialAudioNetworkState = () => ({
    profile: 'good',
    maxBitrate: 96000,
    roundTripTime: 0,
    lossRate: 0,
    packetsSent: 0,
    packetsLost: 0,
    lastUpdatedAt: 0,
    lastError: null
});

export const createInitialAudioQualityState = () => ({
    level: 'idle',
    jitterMs: 0,
    jitterBufferMs: 0,
    concealmentRate: 0,
    packetsDiscarded: 0,
    peerCount: 0,
    lastUpdatedAt: 0,
    lastError: null
});

export async function adaptProducerBitrate({ producer, audioNetworkState, audioAdaptationState }) {
    if (!producer || producer.closed || !producer.rtpSender) {
        return { audioNetworkState, audioAdaptationState };
    }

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

        if (!outbound) {
            return { audioNetworkState, audioAdaptationState };
        }

        const packetsSent = Number(outbound.packetsSent) || 0;
        const packetsLost = Number(remoteInbound?.packetsLost) || 0;
        const lossRate = Number.isFinite(remoteInbound?.fractionLost)
            ? Math.max(0, Number(remoteInbound.fractionLost))
            : calculateLossRate({
                packetsSent,
                packetsLost,
                previousPacketsSent: audioNetworkState.packetsSent,
                previousPacketsLost: audioNetworkState.packetsLost
            });
        const roundTripTime = Math.max(0, Number(remoteInbound?.roundTripTime) || 0);
        const nextAdaptationState = updateAudioAdaptation(audioAdaptationState, {
            roundTripTime,
            lossRate,
            now: Date.now()
        });
        const profile = nextAdaptationState.profile;

        if (profile.maxBitrate !== audioNetworkState.maxBitrate) {
            const parameters = producer.rtpSender.getParameters();
            if (parameters.encodings?.length) {
                parameters.encodings[0].maxBitrate = profile.maxBitrate;
                await producer.rtpSender.setParameters(parameters);
            }
        }

        return {
            audioAdaptationState: nextAdaptationState,
            audioNetworkState: {
                profile: profile.name,
                maxBitrate: profile.maxBitrate,
                roundTripTime,
                lossRate,
                smoothedRoundTripTime: nextAdaptationState.smoothedRoundTripTime,
                smoothedLossRate: nextAdaptationState.smoothedLossRate,
                packetsSent,
                packetsLost,
                lastUpdatedAt: Date.now(),
                lastError: null
            }
        };
    } catch (error) {
        return {
            audioAdaptationState,
            audioNetworkState: {
                ...audioNetworkState,
                lastUpdatedAt: Date.now(),
                lastError: error?.message || String(error)
            }
        };
    }
}

export async function collectConsumersAudioQuality({ consumers, previousByProducer, currentQualityState }) {
    if (!consumers.size) {
        return createInitialAudioQualityState();
    }

    try {
        const samples = await Promise.all(Array.from(consumers.entries(), async ([producerId, entry]) => {
            const stats = await entry.consumer.getStats();
            let inbound = null;
            stats.forEach((report) => {
                if (report.type === 'inbound-rtp' && (report.kind === 'audio' || report.mediaType === 'audio')) {
                    inbound = report;
                }
            });
            if (!inbound) return null;

            const previous = previousByProducer.get(producerId) || {};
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

            previousByProducer.set(producerId, {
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
        if (!validSamples.length) return currentQualityState;

        const aggregate = validSamples.reduce((result, sample) => ({
            jitterMs: Math.max(result.jitterMs, sample.jitterMs),
            jitterBufferMs: Math.max(result.jitterBufferMs, sample.jitterBufferMs),
            concealmentRate: Math.max(result.concealmentRate, sample.concealmentRate),
            packetsDiscarded: result.packetsDiscarded + sample.packetsDiscarded
        }), { jitterMs: 0, jitterBufferMs: 0, concealmentRate: 0, packetsDiscarded: 0 });

        return {
            ...aggregate,
            level: classifyInboundAudioQuality(aggregate),
            peerCount: validSamples.length,
            lastUpdatedAt: Date.now(),
            lastError: null
        };
    } catch (error) {
        return {
            ...currentQualityState,
            lastUpdatedAt: Date.now(),
            lastError: error?.message || String(error)
        };
    }
}
