import { expect, test, vi } from 'vitest';
import MediasoupClient from '../../mediasoup/MediasoupClient';

vi.mock('mediasoup-client', () => ({ Device: class { async load() {} } }));

test('a slow subscription does not block joining or local publication', async () => {
    const client = new MediasoupClient({ on: vi.fn(), off: vi.fn() });
    client._createSendTransport = vi.fn();
    client._createRecvTransport = vi.fn();
    client._request = vi.fn().mockResolvedValueOnce({ rtpCapabilities: {} })
        .mockResolvedValueOnce({ producers: [{ producerId: 'slow', peerId: 'other' }] });
    client.consumeProducer = vi.fn(() => new Promise(() => {}));
    await client.joinRoom('room', 'me');
    expect(client.consumeProducer).toHaveBeenCalledWith('slow', 'other');
    expect(client._isJoined).toBe(true);
    client.leaveRoom();
});

test('a temporary consume failure retries only that producer and leaving cancels retries', async () => {
    vi.useFakeTimers();
    try {
        const client = new MediasoupClient({});
        client.consumeProducer = vi.fn().mockRejectedValue(new Error('timeout'));
        client._subscribe('a', 'peer');
        await vi.advanceTimersByTimeAsync(700);
        expect(client.consumeProducer).toHaveBeenCalledTimes(2);
        client._closeConsumer('a');
        client._subscribe('b', 'peer');
        await vi.advanceTimersByTimeAsync(1);
        client.leaveRoom();
        await vi.runAllTimersAsync();
        expect(client.consumeProducer).toHaveBeenCalledTimes(3);
    } finally {
        vi.useRealTimers();
    }
});

test.each(['request', 'transport'])('closing a producer cancels pending %s work', async phase => {
    const client = new MediasoupClient({});
    client.device = { rtpCapabilities: {} };
    client._request = vi.fn().mockResolvedValue({ id: 'consumer' });
    const consumer = { close: vi.fn(), on: vi.fn() };
    client.recvTransport = { consume: vi.fn().mockResolvedValue(consumer) };
    client.onNewConsumer = vi.fn();
    const pending = client.consumeProducer('old', 'peer');
    if (phase === 'transport') await Promise.resolve();
    client._closeConsumer('old');
    await pending;
    expect(client.onNewConsumer).not.toHaveBeenCalled();
    expect(client.pendingConsumerIds.size).toBe(0);
    expect(consumer.close).toHaveBeenCalledTimes(phase === 'transport' ? 1 : 0);
});

test('unmuting before a muted synchronization settles still creates the producer', async () => {
    const client = new MediasoupClient({});
    const track = { readyState: 'live' };
    const stream = { getAudioTracks: () => [track] };
    const producer = { track, on() {}, pause: vi.fn(), resume: vi.fn() };
    client.sendTransport = { produce: vi.fn().mockResolvedValue(producer) };
    const muted = client.syncProducer(stream, true);
    const unmuted = client.syncProducer(stream, false);
    await Promise.all([muted, unmuted]);
    expect(client.producer).toBe(producer);
    expect(client.sendTransport.produce).toHaveBeenCalledWith(expect.objectContaining({ track, stopTracks: false }));
    expect(producer.resume).toHaveBeenCalled();
});

test('device changes and mute during initial produce reconcile to the latest state', async () => {
    const client = new MediasoupClient({});
    const oldTrack = { readyState: 'live' };
    const newTrack = { readyState: 'live' };
    const stream = (track) => ({ getAudioTracks: () => [track] });
    let complete;
    const producer = { track: oldTrack, on() {}, pause: vi.fn(), resume: vi.fn(),
        replaceTrack: vi.fn(async ({ track }) => { producer.track = track; }) };
    client.sendTransport = { produce: vi.fn(() => new Promise((resolve) => { complete = () => resolve(producer); })) };
    const pending = client.syncProducer(stream(oldTrack), false);
    oldTrack.readyState = 'ended';
    const updated = client.syncProducer(stream(newTrack), true);
    complete();
    await Promise.all([pending, updated]);
    expect(client.producer.track).toBe(newTrack);
    expect(producer.pause).toHaveBeenCalled();
    expect(producer.resume).not.toHaveBeenCalled();
    expect(client.sendTransport.produce).toHaveBeenCalledTimes(1);
});
