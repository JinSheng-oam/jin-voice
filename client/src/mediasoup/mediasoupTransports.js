function attachTransportConnectHandler(client, { transport, transportKey, sessionId, label }) {
    transport.on('connect', async ({ dtlsParameters }, callback, errback) => {
        try {
            client._assertActive(sessionId);
            if (client[transportKey] !== transport) {
                throw new Error(`${label} transport is no longer active.`);
            }

            // Explicitly declare DTLS role as client for deterministic handshake.
            dtlsParameters.role = 'client';

            const response = await client._request('connectTransport', {
                roomId: client.roomId,
                sfuSessionId: client._sfuSessionId,
                transportId: transport.id,
                dtlsParameters
            });
            client._assertActive(sessionId);
            if (client[transportKey] !== transport) {
                throw new Error(`${label} transport is no longer active.`);
            }
            if (response.error) throw new Error(response.error);
            callback();
        } catch (err) {
            if (client._isActive(sessionId) && client[transportKey] === transport) {
                console.error(`[MediasoupClient] ${label} Transport connect failed:`, err);
            }
            errback(err);
        }
    });
}

function resolveIceServers(client, getIceServers) {
    return Array.isArray(client.iceServers) && client.iceServers.length > 0
        ? client.iceServers
        : getIceServers();
}

export async function createSendTransport(client, sessionId, getIceServers) {
    const transportInfo = await client._request('createWebRtcTransport', {
        roomId: client.roomId,
        sfuSessionId: client._sfuSessionId,
        type: 'send'
    });

    if (transportInfo.error) throw new Error(transportInfo.error);
    client._assertActive(sessionId);

    const sendTransport = client.device.createSendTransport({
        ...transportInfo,
        iceServers: resolveIceServers(client, getIceServers),
        iceTransportPolicy: 'all'
    });
    client.sendTransport = sendTransport;

    attachTransportConnectHandler(client, {
        transport: sendTransport,
        transportKey: 'sendTransport',
        sessionId,
        label: 'Send'
    });

    sendTransport.on('produce', async ({ kind, rtpParameters }, callback, errback) => {
        try {
            client._assertActive(sessionId);
            if (client.sendTransport !== sendTransport) {
                throw new Error('Send transport is no longer active.');
            }

            const { id, error } = await client._request('produce', {
                roomId: client.roomId,
                sfuSessionId: client._sfuSessionId,
                transportId: sendTransport.id,
                kind,
                rtpParameters
            });
            client._assertActive(sessionId);
            if (client.sendTransport !== sendTransport) {
                throw new Error('Send transport is no longer active.');
            }
            if (error) throw new Error(error);

            callback({ id });
        } catch (err) {
            if (client._isActive(sessionId) && client.sendTransport === sendTransport) {
                console.error('[MediasoupClient] Produce failed:', err);
            }
            errback(err);
        }
    });

    sendTransport.on('connectionstatechange', (state) => {
        if (state === 'failed' && client._isActive(sessionId) && client.sendTransport === sendTransport) {
            client.onTransportFailure?.('发送');
        }
    });
}

export async function createRecvTransport(client, sessionId, getIceServers) {
    const transportInfo = await client._request('createWebRtcTransport', {
        roomId: client.roomId,
        sfuSessionId: client._sfuSessionId,
        type: 'recv'
    });

    if (transportInfo.error) throw new Error(transportInfo.error);
    client._assertActive(sessionId);

    const recvTransport = client.device.createRecvTransport({
        ...transportInfo,
        iceServers: resolveIceServers(client, getIceServers),
        iceTransportPolicy: 'all'
    });
    client.recvTransport = recvTransport;

    attachTransportConnectHandler(client, {
        transport: recvTransport,
        transportKey: 'recvTransport',
        sessionId,
        label: 'Receive'
    });

    recvTransport.on('connectionstatechange', (state) => {
        if (state === 'failed' && client._isActive(sessionId) && client.recvTransport === recvTransport) {
            client.onTransportFailure?.('接收');
        }
    });
}
