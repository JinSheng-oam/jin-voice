const { registerChatHandlers } = require('../socket/chatHandlers');
const { registerPeerHandlers } = require('../socket/peerHandlers');
const { registerRoomHandlers } = require('../socket/roomHandlers');
const { registerSfuHandlers } = require('../socket/sfuHandlers');

test.each(['close', 'replace'])('a delayed SFU start cannot undo %s', async action => {
    const handlers = {};
    const socket = { id: 'socket', on: (event, fn) => { handlers[event] = fn; } };
    const room = { beginPeerSession: jest.fn(), getRouterRtpCapabilities: jest.fn(), removePeer: jest.fn() };
    let finish;
    const getOrCreateRoom = jest.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
        .mockResolvedValue(room);
    registerSfuHandlers(socket, {
        requireActiveRoomMember: () => true, normalizeSfuSessionId: id => id,
        userIdMap: new Map([['socket', 'peer']]),
        mediasoupManager: { getOrCreateRoom, getRoom: () => room, removeRoomIfEmpty: jest.fn() }
    });
    const original = { roomId: 'room', sfuSessionId: 'old' };
    const first = handlers.startSfuSession(original);
    if (action === 'close') handlers.closeSfuSession(original);
    else await handlers.startSfuSession({ ...original, sfuSessionId: 'new' });
    finish(room);
    await first;
    expect(room.beginPeerSession.mock.calls).toEqual(action === 'close' ? [] : [['peer', 'new']]);
});
const { createSocketRuntime } = require('../socket/socketRuntime');

const collectEvents = (register, dependencies = {}) => {
    const events = [];
    register({ on: (event) => events.push(event) }, dependencies);
    return events;
};

describe('Socket module contracts', () => {
    test('each concern registers its existing event surface', () => {
        expect(collectEvents(registerPeerHandlers)).toEqual([
            'requestFileTransfer', 'acceptFileTransferRequest', 'rejectFileTransferRequest',
            'callUser', 'answerCall', 'iceCandidate'
        ]);
        expect(collectEvents(registerChatHandlers)).toEqual([
            'sendMessage', 'sendPrivateMessage', 'deleteMessage'
        ]);
        expect(collectEvents(registerRoomHandlers)).toEqual([
            'createRoom', 'joinRoom', 'leaveRoom', 'deleteRoom', 'renameRoom',
            'setRoomLocked', 'removeRoomMember', 'requestRoomMute', 'updateName'
        ]);
        expect(collectEvents(registerSfuHandlers)).toEqual([
            'startSfuSession', 'closeSfuSession', 'getRouterRtpCapabilities',
            'createWebRtcTransport', 'connectTransport', 'produce', 'consume', 'getProducers'
        ]);
    });

    test('runtime keeps identity and signaling validation behind a stable API', () => {
        const runtime = createSocketRuntime({
            io: { sockets: { sockets: new Map() } },
            prisma: {},
            mediasoupManager: {}
        });
        expect(runtime.normalizeGuestId('valid-guest-id-1234')).toBe('valid-guest-id-1234');
        expect(runtime.normalizeGuestId('bad')).toMatch(/^[0-9a-f-]{36}$/u);
        expect(runtime.normalizeSfuSessionId('valid-session-id-1234')).toBe('valid-session-id-1234');
        expect(runtime.isSafeSignalPayload({ type: 'offer' })).toBe(true);
        expect(runtime.isSafeSignalPayload({ payload: 'x'.repeat(129 * 1024) })).toBe(false);
    });

    test('guest room creation receives the display-name dependency', async () => {
        const handlers = {};
        const socket = {
            id: 'socket-1',
            data: { guestId: 'guest-1', user: null },
            emit: jest.fn(),
            on: (event, handler) => { handlers[event] = handler; }
        };
        const prisma = { room: { create: jest.fn().mockResolvedValue({}) } };
        const broadcastRoomsUpdated = jest.fn().mockResolvedValue(undefined);

        registerRoomHandlers(socket, {
            ROOM_CREATE_COOLDOWN_MS: 0,
            activeRoomUsers: new Map(),
            attachSocketToRoom: () => ({ users: [] }),
            bcrypt: { hash: jest.fn() },
            broadcastRoomsUpdated,
            generateRoomId: () => 'room-1',
            getSocketDisplayName: () => '访客0001',
            guestRoomOwners: new Map(),
            leaveAllRoomsForSocket: jest.fn().mockResolvedValue(undefined),
            normalizeRoomName: (name) => name,
            prisma,
            roomCreateTimestamps: new Map(),
            userIdMap: new Map([[socket.id, 'fun-1']])
        });

        await handlers.createRoom({ roomName: '开黑房', isPrivate: false });

        expect(prisma.room.create).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ ownerName: '访客0001' })
        }));
        expect(broadcastRoomsUpdated).toHaveBeenCalled();
    });

    test('public messages resolve the sender room from the active-room dependency', async () => {
        const handlers = {};
        const roomEmit = jest.fn();
        const socket = {
            id: 'socket-1',
            emit: jest.fn(),
            on: (event, handler) => { handlers[event] = handler; }
        };
        const message = { id: 1, content: '开黑吗', roomId: 'room-1' };
        const prisma = { message: { create: jest.fn().mockResolvedValue(message) } };

        registerChatHandlers(socket, {
            MAX_CHAT_MESSAGE_LENGTH: 500,
            activeRoomUsers: new Map([['room-1', new Map([['fun-1', {}]])]]),
            buildMessagePayload: (value) => value,
            checkSocketRateLimit: () => true,
            getSocketDisplayName: () => '玩家一',
            getSocketUserId: () => null,
            io: { to: () => ({ emit: roomEmit }) },
            prisma,
            userIdMap: new Map([[socket.id, 'fun-1']])
        });

        await handlers.sendMessage({ text: '开黑吗' });

        expect(prisma.message.create).toHaveBeenCalledWith({
            data: expect.objectContaining({ content: '开黑吗', roomId: 'room-1', senderFunId: 'fun-1' })
        });
        expect(roomEmit).toHaveBeenCalledWith('receiveMessage', message);
    });

    test('public image messages are validated and persisted with the room message', async () => {
        const handlers = {};
        const socket = {
            id: 'socket-1',
            emit: jest.fn(),
            on: (event, handler) => { handlers[event] = handler; }
        };
        const prisma = {
            message: {
                create: jest.fn().mockResolvedValue({
                    id: 2,
                    content: '',
                    imageData: 'data:image/webp;base64,YQ=='
                })
            }
        };

        registerChatHandlers(socket, {
            MAX_CHAT_MESSAGE_LENGTH: 500,
            activeRoomUsers: new Map([['room-1', new Map([['fun-1', {}]])]]),
            buildMessagePayload: (value) => value,
            checkSocketRateLimit: () => true,
            getSocketDisplayName: () => '玩家一',
            getSocketUserId: () => null,
            io: { to: () => ({ emit: jest.fn() }) },
            prisma,
            userIdMap: new Map([[socket.id, 'fun-1']])
        });

        await handlers.sendMessage({
            image: {
                dataUrl: 'data:image/webp;base64,YQ==',
                name: '战绩.webp',
                width: 1280,
                height: 720
            }
        });

        expect(prisma.message.create).toHaveBeenCalledWith({
            data: expect.objectContaining({
                content: '',
                imageName: '战绩.webp',
                imageWidth: 1280,
                imageHeight: 720
            })
        });
    });

    test('private deletion uses recorded participants instead of forged client fields', async () => {
        const senderHandlers = {};
        const intruderHandlers = {};
        const sentEvents = [];
        const privateMessages = new Map();
        const userIdMap = new Map([['sender', 'fun-a'], ['intruder', 'fun-c']]);
        const dependencies = {
            MAX_CHAT_MESSAGE_LENGTH: 500,
            activeRoomUsers: new Map([['room-1', new Map([
                ['fun-a', {}], ['fun-b', {}], ['fun-c', {}]
            ])]]),
            checkSocketRateLimit: () => true,
            getSharedPeerContext: () => ({ targetSocketId: 'recipient', senderFunId: 'fun-a', roomId: 'room-1' }),
            getSocketDisplayName: () => '玩家一',
            getSocketUserId: () => null,
            io: { to: (socketId) => ({ emit: (event, payload) => sentEvents.push({ socketId, event, payload }) }) },
            isSocketAdmin: () => false,
            privateMessages,
            reverseIdMap: new Map([['fun-a', 'sender'], ['fun-b', 'recipient'], ['fun-c', 'intruder']]),
            userIdMap
        };
        const sender = { id: 'sender', emit: jest.fn(), on: (event, handler) => { senderHandlers[event] = handler; } };
        const intruder = { id: 'intruder', emit: jest.fn(), on: (event, handler) => { intruderHandlers[event] = handler; } };
        registerChatHandlers(sender, dependencies);
        registerChatHandlers(intruder, dependencies);

        senderHandlers.sendPrivateMessage({ to: 'fun-b', text: '战术' });
        const messageId = sentEvents[0].payload.id;
        const reject = jest.fn();
        await intruderHandlers.deleteMessage({ privateMessageId: messageId, from: 'fun-c', to: 'fun-b' }, reject);
        expect(reject).toHaveBeenCalledWith({ error: 'Only administrators or the sender can delete this message.' });
        expect(privateMessages.has(messageId)).toBe(true);

        const accept = jest.fn();
        await senderHandlers.deleteMessage({ privateMessageId: messageId, from: 'fun-c', to: 'fun-c' }, accept);
        expect(accept).toHaveBeenCalledWith({ success: true, messageId, from: 'fun-a' });
        expect(sentEvents.filter(({ event }) => event === 'privateMessageDeleted').map(({ socketId }) => socketId))
            .toEqual(['sender', 'recipient']);
    });

    test('room transitions on one socket finish in request order', async () => {
        const handlers = {};
        let finishFirstLookup;
        const firstLookup = new Promise((resolve) => { finishFirstLookup = resolve; });
        let currentRoom = null;
        const socket = {
            id: 'socket-1', data: { user: null }, emit: jest.fn(),
            to: () => ({ emit: jest.fn() }),
            on: (event, handler) => { handlers[event] = handler; }
        };
        const findUnique = jest.fn(({ where }) => (
            where.id === 'room-a' ? firstLookup : Promise.resolve({ id: where.id, name: where.id })
        ));
        registerRoomHandlers(socket, {
            attachSocketToRoom: (_socket, roomId) => {
                currentRoom = roomId;
                return { roomUser: { funId: 'fun-1' }, users: [] };
            },
            broadcastRoomsUpdated: jest.fn().mockResolvedValue(undefined),
            leaveAllRoomsForSocket: jest.fn().mockImplementation(async () => { currentRoom = null; }),
            leaveRoomHandler: jest.fn().mockImplementation(async () => { currentRoom = null; }),
            prisma: { room: { findUnique }, message: { findMany: jest.fn().mockResolvedValue([]) } },
            userIdMap: new Map([[socket.id, 'fun-1']])
        });

        const first = handlers.joinRoom({ roomId: 'room-a' });
        const second = handlers.joinRoom({ roomId: 'room-b', requestId: 2 });
        await Promise.resolve();
        expect(findUnique).toHaveBeenCalledTimes(1);
        finishFirstLookup({ id: 'room-a', name: 'room-a' });
        await Promise.all([first, second]);
        expect(currentRoom).toBe('room-b');
        expect(socket.emit).toHaveBeenCalledWith('roomJoined', expect.objectContaining({ roomId: 'room-b', requestId: 2 }));
        expect(socket.emit.mock.calls.filter(([event]) => event === 'roomJoined').map(([, payload]) => payload.roomId))
            .toEqual(['room-a', 'room-b']);

        await handlers.leaveRoom({});
        expect(currentRoom).toBeNull();
    });

    test('file invitations are forwarded before P2P signaling begins', () => {
        const handlers = {};
        const targetEmit = jest.fn();
        const socket = {
            emit: jest.fn(),
            on: (event, handler) => { handlers[event] = handler; }
        };

        registerPeerHandlers(socket, {
            checkSocketRateLimit: () => true,
            getSharedPeerContext: () => ({
                targetSocketId: 'socket-2',
                senderFunId: 'fun-1',
                roomId: 'room-1'
            }),
            getSocketDisplayName: () => '玩家一',
            getSocketUserId: () => null,
            io: { to: () => ({ emit: targetEmit }) }
        });

        handlers.requestFileTransfer({
            requestId: 'file_12345678',
            to: 'fun-2',
            name: '战术.txt',
            size: 128,
            mime: 'text/plain'
        });

        expect(targetEmit).toHaveBeenCalledWith('fileTransferRequested', expect.objectContaining({
            requestId: 'file_12345678',
            from: 'fun-1',
            name: '战术.txt',
            size: 128
        }));
    });

    test('locked rooms reject non-managers before attaching them', async () => {
        const handlers = {};
        const socket = {
            data: { guestId: 'guest-2', user: null },
            emit: jest.fn(),
            on: (event, handler) => { handlers[event] = handler; }
        };
        const attachSocketToRoom = jest.fn();
        const leaveAllRoomsForSocket = jest.fn();
        const callback = jest.fn();

        registerRoomHandlers(socket, {
            attachSocketToRoom,
            bcrypt: { compare: jest.fn() },
            canSocketManageRoom: () => false,
            leaveAllRoomsForSocket,
            prisma: { room: { findUnique: jest.fn().mockResolvedValue({ id: 'room-1', isLocked: true }) } }
        });

        await handlers.joinRoom({ roomId: 'room-1' }, callback);

        expect(callback).toHaveBeenCalledWith({ error: '房间已锁定，请联系房主解锁。' });
        expect(attachSocketToRoom).not.toHaveBeenCalled();
        expect(leaveAllRoomsForSocket).not.toHaveBeenCalled();
    });

    test('room managers can lock a room and broadcast the new state', async () => {
        const handlers = {};
        const roomEmit = jest.fn();
        const socket = { on: (event, handler) => { handlers[event] = handler; } };
        const callback = jest.fn();
        const broadcastRoomsUpdated = jest.fn().mockResolvedValue(undefined);

        registerRoomHandlers(socket, {
            broadcastRoomsUpdated,
            canSocketManageRoom: () => true,
            io: { to: () => ({ emit: roomEmit }) },
            prisma: {
                room: {
                    findUnique: jest.fn().mockResolvedValue({ id: 'room-1' }),
                    update: jest.fn().mockResolvedValue({ isLocked: true })
                }
            }
        });

        await handlers.setRoomLocked({ roomId: 'room-1', locked: true }, callback);

        expect(roomEmit).toHaveBeenCalledWith('roomLockChanged', { roomId: 'room-1', isLocked: true });
        expect(callback).toHaveBeenCalledWith({ success: true, roomId: 'room-1', isLocked: true });
        expect(broadcastRoomsUpdated).toHaveBeenCalled();
    });
});
