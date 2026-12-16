import { afterEach, describe, expect, test, vi } from 'vitest';
import { connectPlaybackOutput, observePlayback, playRemoteStream, syncRemoteAudioOutputDevice, syncRemotePlaybackVolume } from '../remoteAudio';
import { resolveMemberVolumes } from '../audioUtils';

afterEach(() => vi.unstubAllGlobals());

describe('deafened remote playback', () => {
    test('changing a member volume keeps the gain muted', () => {
        const gainNode = { gain: { value: 0 } };
        const remoteAudiosRef = { current: new Map([['peer-1', { audioElement: { _gainNode: gainNode } }]]) };
        const remoteAudioContextRef = { current: { state: 'suspended', resume: vi.fn().mockResolvedValue() } };
        const options = {
            connectedPeer: null,
            remoteGainNodeRef: { current: null },
            remoteAudiosRef,
            remoteAudioContextRef,
            isDeafened: true
        };

        syncRemotePlaybackVolume({ ...options, userVolumes: { 'peer-1': 1500 } });

        expect(gainNode.gain.value).toBe(0);
        expect(remoteAudioContextRef.current.resume).not.toHaveBeenCalled();
        remoteAudioContextRef.current.state = 'running';
        syncRemotePlaybackVolume({ ...options, isDeafened: false, userVolumes: { 'peer-1': 1500 } });
        expect(gainNode.gain.value).toBe(15);
        expect(remoteAudioContextRef.current.resume).toHaveBeenCalledOnce();
        syncRemotePlaybackVolume({ ...options, isDeafened: false, userVolumes: { 'peer-1': 800 } });
        expect(gainNode.gain.value).toBe(8);
    });

    test.each([[true, 0], [false, 15]])('new track respects deafen=%s at maximum boost', (isDeafened, expected) => {
        const params = () => ({ value: 0 });
        const gainNode = { gain: { value: 1 }, connect: vi.fn() };
        const audioContext = {
            state: isDeafened ? 'suspended' : 'running', resume: vi.fn(), destination: {},
            createMediaStreamSource: () => ({ connect: vi.fn() }),
            createGain: vi.fn(() => gainNode).mockReturnValueOnce({ gain: params(), connect: vi.fn() }),
            createWaveShaper: () => ({ connect: vi.fn() }),
            createDynamicsCompressor: () => ({
                threshold: params(), knee: params(), ratio: params(),
                attack: params(), release: params(), connect: vi.fn()
            })
        };
        const audio = { play: () => Promise.resolve(), style: {} };
        vi.stubGlobal('window', { AudioContext: function AudioContext() { return audioContext; } });
        vi.stubGlobal('document', {
            createElement: () => audio,
            body: { appendChild: vi.fn() }
        });

        playRemoteStream({
            remoteStream: {}, userId: 'peer-1', userVolumes: { 'peer-1': 1500 },
            isDeafened, selectedAudioOutput: '', remoteAudioContextRef: { current: null }
        });

        expect(gainNode.gain.value).toBe(expected);
        expect(audioContext.resume).not.toHaveBeenCalled();
    });
});

test('output guard preserves quiet samples and rounds peaks symmetrically', () => {
    const headroom = { gain: {}, connect: vi.fn() };
    const guard = { connect: vi.fn() };
    connectPlaybackOutput({ createGain: () => headroom, createWaveShaper: () => guard }, { connect: vi.fn() });
    expect(headroom.gain.value).toBe(0.25);
    expect(guard.curve[4096]).toBe(0);
    expect(guard.curve[4608]).toBe(0.5);
    expect(guard.curve[3072]).toBe(-guard.curve[5120]);
    expect(Math.max(...guard.curve)).toBeLessThan(1);
});

test('gain changes ramp once, but closing headphones immediately cancels the ramp', () => {
    const gain = { setTargetAtTime: vi.fn(), setValueAtTime: vi.fn(), cancelScheduledValues: vi.fn() };
    const audioElement = { _gainNode: { gain, context: { currentTime: 1 } } };
    const options = { remoteAudiosRef: { current: new Map([['a', { audioElement }]]) }, remoteAudioContextRef: { current: null } };
    syncRemotePlaybackVolume(options);
    for (let i = 0; i < 2; i++) syncRemotePlaybackVolume({ ...options, userVolumes: { a: 1500 } });
    expect(gain.setTargetAtTime).toHaveBeenCalledOnce();
    expect(gain.setTargetAtTime).toHaveBeenCalledWith(15, 1, 0.006);
    syncRemotePlaybackVolume({ ...options, isDeafened: true });
    expect(gain.cancelScheduledValues).toHaveBeenCalledWith(1);
    expect(gain.setValueAtTime).toHaveBeenCalledWith(0, 1);
});

test('a failed output device change can be retried', async () => {
    const setSinkId = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce();
    const options = { sinkId: 'usb', remoteAudioContextRef: { current: { setSinkId } }, remoteAudiosRef: { current: new Map() } };
    expect(await syncRemoteAudioOutputDevice(options)).toBe(false);
    expect(await syncRemoteAudioOutputDevice(options)).toBe(true);
});

test('account volume follows reconnects without matching guests by nickname', () => {
    const members = [{ userId: 'alice', funId: 'new' }, { funId: 'guest', name: 'alice' }];
    expect(resolveMemberVolumes(members, { 'account:alice': 0, old: 1500 })).toEqual({ new: 0, guest: 100 });
});

test('selecting default routes the shared sink once and also routes fallback elements', async () => {
    const ctx = { setSinkId: vi.fn() };
    const fallback = { setSinkId: vi.fn() };
    const options = {
        remoteAudioContextRef: { current: ctx },
        remoteAudiosRef: { current: new Map([
            ['a', { audioElement: { _gainNode: {} } }],
            ['b', { audioElement: fallback }]
        ]) }
    };
    for (const sinkId of ['headphones', '', 'default']) {
        await syncRemoteAudioOutputDevice({ ...options, sinkId });
    }
    expect(ctx.setSinkId.mock.calls).toEqual([['headphones'], ['']]);
    expect(fallback.setSinkId.mock.calls).toEqual(ctx.setSinkId.mock.calls);
    syncRemotePlaybackVolume({ ...options, userVolumes: { b: 1500 }, remoteAudiosRef: { current: new Map([['b', { audioElement: fallback }]]) } });
    expect(fallback.volume).toBe(1);
});

test('leveling is opt-in and meter cleanup disconnects only its own taps', () => {
    const compressor = { connect: vi.fn(), disconnect: vi.fn(), attack: {}, release: {}, knee: {}, threshold: {}, ratio: {} };
    const context = {
        createDynamicsCompressor: vi.fn(() => compressor),
        createAnalyser: () => ({ getFloatTimeDomainData: data => { data[0] = 0.5; } })
    };
    const node = () => ({ context, connect: vi.fn(), disconnect: vi.fn(), gain: {} });
    const audioElement = { _source: node(), _gainNode: node() };
    const options = { remoteAudiosRef: { current: new Map([['a', { audioElement }]]) }, remoteAudioContextRef: { current: context } };
    syncRemotePlaybackVolume(options);
    expect(context.createDynamicsCompressor).not.toHaveBeenCalled();
    const report = vi.fn();
    const close = observePlayback(audioElement, report);
    expect(report).toHaveBeenCalledWith({ input: -6, output: -6, fallback: false });
    syncRemotePlaybackVolume({ ...options, leveledPeers: { a: true } });
    expect(compressor.connect).toHaveBeenCalledWith(audioElement._gainNode);
    close();
    expect(audioElement._source.disconnect).not.toHaveBeenCalledWith(compressor);
    syncRemotePlaybackVolume(options);
    expect(audioElement._source.connect).toHaveBeenCalledWith(audioElement._gainNode);
});
