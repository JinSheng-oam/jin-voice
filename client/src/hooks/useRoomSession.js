import { useCallback, useEffect, useRef } from 'react';
import { showAlert } from '../stores/useDialogStore';
import { recordClientMetric } from '../lib/telemetry';

const getUrlRoomId = () => new URLSearchParams(window.location.search).get('roomId');

const syncUrlRoomId = (roomId) => {
    const params = new URLSearchParams(window.location.search);

    if (roomId) {
        params.set('roomId', roomId);
    } else {
        params.delete('roomId');
    }

    const queryString = params.toString();
    const nextUrl = queryString
        ? `${window.location.pathname}?${queryString}`
        : window.location.pathname;

    window.history.replaceState(null, '', nextUrl);
};

export const useRoomSession = ({
    socket,
    selectedRoomId,
    joinedRoomId,
    selectedRoomName,
    roomUsers,
    setRooms,
    setJoinedRoom,
    markRoomJoinPending,
    clearSelectedRoom,
    clearMessages,
    clearPrivateMessages,
    removeRoom,
    updateRoomName,
    setRoomUsers,
    updateRoomUser,
    onRoomJoined,
    onRoomJoinFailed,
    onRoomDeleted,
    onInviteRoom
}) => {
    const selectedRoomIdRef = useRef(selectedRoomId);
    const onRoomJoinedRef = useRef(onRoomJoined);
    const onRoomJoinFailedRef = useRef(onRoomJoinFailed);
    const onRoomDeletedRef = useRef(onRoomDeleted);
    const onInviteRoomRef = useRef(onInviteRoom);
    const pendingCreateRef = useRef(null);
    const pendingJoinRef = useRef(null);
    const joinSequence = useRef(0);
    const roomPasswordsRef = useRef(new Map());
    const lastJoinedRoomRef = useRef(joinedRoomId
        ? { roomId: joinedRoomId, roomName: selectedRoomName, users: roomUsers }
        : null);
    const joinStartedAtRef = useRef(null);
    const initialInviteRoomIdRef = useRef(getUrlRoomId());
    const inviteHandledRef = useRef(false);

    useEffect(() => {
        selectedRoomIdRef.current = selectedRoomId;
    }, [selectedRoomId]);

    useEffect(() => {
        if (joinedRoomId && joinedRoomId === selectedRoomId) {
            lastJoinedRoomRef.current = {
                roomId: joinedRoomId,
                roomName: selectedRoomName,
                users: roomUsers
            };
        }
    }, [joinedRoomId, roomUsers, selectedRoomId, selectedRoomName]);

    useEffect(() => {
        onRoomJoinedRef.current = onRoomJoined;
    }, [onRoomJoined]);

    useEffect(() => {
        onRoomJoinFailedRef.current = onRoomJoinFailed;
    }, [onRoomJoinFailed]);

    useEffect(() => {
        onInviteRoomRef.current = onInviteRoom;
    }, [onInviteRoom]);

    useEffect(() => {
        onRoomDeletedRef.current = onRoomDeleted;
    }, [onRoomDeleted]);

    useEffect(() => {
        if (selectedRoomId && (!initialInviteRoomIdRef.current || inviteHandledRef.current)) {
            syncUrlRoomId(selectedRoomId);
        }
    }, [selectedRoomId]);

    const refreshRooms = useCallback(() => {
        if (!socket) return;
        socket.emit('getRooms');
    }, [socket]);

    const clearPendingCreate = useCallback((error = null) => {
        const pendingCreate = pendingCreateRef.current;
        if (!pendingCreate) return;

        window.clearTimeout(pendingCreate.timeoutId);
        pendingCreateRef.current = null;

        if (error) {
            pendingCreate.reject(error);
        }
    }, []);

    const resolvePendingCreateIfReady = useCallback(() => {
        const pendingCreate = pendingCreateRef.current;
        if (!pendingCreate?.created || !pendingCreate.joined) return;

        window.clearTimeout(pendingCreate.timeoutId);
        pendingCreateRef.current = null;
        pendingCreate.resolve({
            roomId: pendingCreate.roomId,
            roomName: pendingCreate.roomName
        });
    }, []);

    const createRoom = useCallback((payload) => new Promise((resolve, reject) => {
        if (!socket) {
            reject(new Error('Socket is not connected.'));
            return;
        }

        clearPendingCreate(new Error('Previous room creation was cancelled.'));
        pendingJoinRef.current = null;

        const timeoutId = window.setTimeout(() => {
            clearPendingCreate(new Error('创建房间超时，请稍后重试。'));
        }, 8000);

        pendingCreateRef.current = {
            created: false,
            joined: false,
            roomId: '',
            roomName: payload?.roomName || '',
            password: payload?.password || '',
            timeoutId,
            resolve,
            reject
        };
        joinStartedAtRef.current = performance.now();

        socket.emit('createRoom', payload);
    }), [clearPendingCreate, socket]);

    const leaveRoom = useCallback((roomId = selectedRoomIdRef.current) => {
        const wasJoining = Boolean(pendingJoinRef.current);
        if (roomId) {
            roomPasswordsRef.current.delete(roomId);
        }
        selectedRoomIdRef.current = null;
        pendingJoinRef.current = null;
        lastJoinedRoomRef.current = null;

        if (!socket) {
            clearSelectedRoom();
            clearMessages();
            clearPrivateMessages?.();
            syncUrlRoomId(null);
            return false;
        }

        if (roomId || wasJoining) {
            socket.emit('leaveRoom', wasJoining ? {} : { roomId });
        }

        clearSelectedRoom();
        clearMessages();
        clearPrivateMessages?.();
        syncUrlRoomId(null);
        return true;
    }, [clearPrivateMessages, clearSelectedRoom, clearMessages, socket]);

    const joinRoom = useCallback((roomId, options = {}) => {
        if (!roomId || !socket) return false;

        const effectivePassword = options.password ?? roomPasswordsRef.current.get(roomId);
        if (options.password) {
            roomPasswordsRef.current.set(roomId, options.password);
        }

        const previousRoom = lastJoinedRoomRef.current;
        const keepCurrentRoom = previousRoom && previousRoom.roomId !== roomId;

        selectedRoomIdRef.current = roomId;
        const requestId = ++joinSequence.current;
        pendingJoinRef.current = { roomId, previousRoom, requestId };
        joinStartedAtRef.current = performance.now();

        if (!keepCurrentRoom) {
            if (typeof markRoomJoinPending === 'function') {
                markRoomJoinPending(roomId);
            } else {
                setRoomUsers([]);
            }
            clearMessages();
            clearPrivateMessages?.();
        }

        socket.emit('joinRoom', {
            roomId,
            requestId,
            ...(effectivePassword ? { password: effectivePassword } : {})
        }, (response = {}) => {
            const pendingJoin = pendingJoinRef.current;
            if (!response.error || pendingJoin?.requestId !== requestId) return;

            roomPasswordsRef.current.delete(roomId);
            pendingJoinRef.current = null;
            onRoomJoinFailedRef.current?.({ roomId, error: response.error });
            const restoreRoom = pendingJoin.previousRoom;
            if (restoreRoom && restoreRoom.roomId !== roomId) {
                selectedRoomIdRef.current = restoreRoom.roomId;
            } else {
                selectedRoomIdRef.current = null;
                lastJoinedRoomRef.current = null;
                clearSelectedRoom();
                syncUrlRoomId(null);
            }
        });

        return true;
    }, [clearMessages, clearPrivateMessages, clearSelectedRoom, markRoomJoinPending, setRoomUsers, socket]);

    useEffect(() => {
        if (!socket) return;

        const onRoomsList = (roomsList) => {
            setRooms(roomsList);
        };

        const onRoomCreatedEvent = ({ roomId, roomName }) => {
            const pendingCreate = pendingCreateRef.current;
            if (!pendingCreate) return;

            if (pendingCreate.password && roomId) {
                roomPasswordsRef.current.set(roomId, pendingCreate.password);
            }
            pendingCreate.created = true;
            pendingCreate.roomId = roomId;
            pendingCreate.roomName = roomName;
            resolvePendingCreateIfReady();
        };

        const onRoomJoinedEvent = ({ roomId, roomName, users = [], requestId }) => {
            if (requestId != null && requestId !== pendingJoinRef.current?.requestId) return;
            const pendingCreate = pendingCreateRef.current;
            const isCreateJoin = pendingCreate?.created && pendingCreate.roomId === roomId;
            if (pendingJoinRef.current?.roomId !== roomId && !isCreateJoin) return;

            if (lastJoinedRoomRef.current?.roomId !== roomId) {
                clearMessages();
                clearPrivateMessages?.();
            }
            pendingJoinRef.current = null;
            selectedRoomIdRef.current = roomId;
            lastJoinedRoomRef.current = { roomId, roomName, users };
            setJoinedRoom(roomId, roomName, users);
            if (joinStartedAtRef.current !== null) {
                recordClientMetric('room_join_succeeded', performance.now() - joinStartedAtRef.current);
                joinStartedAtRef.current = null;
            }

            if (isCreateJoin) {
                pendingCreate.joined = true;
                pendingCreate.roomId = roomId;
                pendingCreate.roomName = roomName;
                resolvePendingCreateIfReady();
            }

            onRoomJoinedRef.current?.({ roomId, roomName, users });
        };

        const onRoomUsersChanged = ({ users = [] }) => {
            setRoomUsers(users);
        };

        const onUserUpdated = ({ funId, name: updatedName }) => {
            updateRoomUser(funId, updatedName);
        };

        const onRoomError = ({ message }) => {
            if (joinStartedAtRef.current !== null) {
                recordClientMetric('room_join_failed', performance.now() - joinStartedAtRef.current);
                joinStartedAtRef.current = null;
            }
            const hasPendingCreate = Boolean(pendingCreateRef.current);

            if (message) {
                clearPendingCreate(new Error(message));
            }

            if (message && !hasPendingCreate) {
                setTimeout(() => {
                    void showAlert({
                        title: '房间操作失败',
                        message
                    });
                }, 10);
            }
        };

        const onRoomDeletedEvent = ({ roomId, roomName }) => {
            removeRoom(roomId);
            roomPasswordsRef.current.delete(roomId);
            if (pendingJoinRef.current?.roomId === roomId) {
                pendingJoinRef.current = null;
            }
            if (lastJoinedRoomRef.current?.roomId === roomId) {
                lastJoinedRoomRef.current = null;
            }

            if (selectedRoomIdRef.current === roomId) {
                selectedRoomIdRef.current = null;
                clearSelectedRoom();
                clearMessages();
                clearPrivateMessages?.();
                syncUrlRoomId(null);
                onRoomDeletedRef.current?.({ roomId, roomName });
                setTimeout(() => {
                    void showAlert({
                        title: '房间已删除',
                        message: `房间「${roomName || roomId}」已被删除。`
                    });
                }, 10);
            }
        };

        const onRoomRenamedEvent = ({ roomId, roomName }) => {
            updateRoomName?.(roomId, roomName);
        };

        const restoreSelectedRoom = () => {
            refreshRooms();

            const inviteRoomId = initialInviteRoomIdRef.current;
            if (inviteRoomId && !inviteHandledRef.current) {
                inviteHandledRef.current = true;
                onInviteRoomRef.current?.(inviteRoomId);
                return;
            }
            if (selectedRoomIdRef.current) {
                joinRoom(selectedRoomIdRef.current);
            }
        };

        const onSocketDisconnect = () => {
            pendingJoinRef.current = null;
            const targetRoomId = selectedRoomIdRef.current;
            if (targetRoomId) {
                markRoomJoinPending?.(targetRoomId);
            }
            clearPendingCreate(new Error('连接已断开，创建房间已取消。'));
        };

        socket.on('roomsList', onRoomsList);
        socket.on('roomsUpdated', onRoomsList);
        socket.on('roomCreated', onRoomCreatedEvent);
        socket.on('roomJoined', onRoomJoinedEvent);
        socket.on('userJoinedRoom', onRoomUsersChanged);
        socket.on('userLeftRoom', onRoomUsersChanged);
        socket.on('userUpdated', onUserUpdated);
        socket.on('roomError', onRoomError);
        socket.on('roomDeleted', onRoomDeletedEvent);
        socket.on('roomRenamed', onRoomRenamedEvent);
        socket.on('connect', restoreSelectedRoom);
        socket.on('disconnect', onSocketDisconnect);

        if (socket.connected) {
            restoreSelectedRoom();
        }

        return () => {
            socket.off('roomsList', onRoomsList);
            socket.off('roomsUpdated', onRoomsList);
            socket.off('roomCreated', onRoomCreatedEvent);
            socket.off('roomJoined', onRoomJoinedEvent);
            socket.off('userJoinedRoom', onRoomUsersChanged);
            socket.off('userLeftRoom', onRoomUsersChanged);
            socket.off('userUpdated', onUserUpdated);
            socket.off('roomError', onRoomError);
            socket.off('roomDeleted', onRoomDeletedEvent);
            socket.off('roomRenamed', onRoomRenamedEvent);
            socket.off('connect', restoreSelectedRoom);
            socket.off('disconnect', onSocketDisconnect);
        };
    }, [
        clearSelectedRoom,
        clearMessages,
        clearPrivateMessages,
        clearPendingCreate,
        joinRoom,
        markRoomJoinPending,
        refreshRooms,
        removeRoom,
        resolvePendingCreateIfReady,
        setJoinedRoom,
        setRoomUsers,
        setRooms,
        socket,
        updateRoomName,
        updateRoomUser
    ]);

    const handleRemovedFromRoom = useCallback((roomId) => {
        if (roomId) {
            roomPasswordsRef.current.delete(roomId);
        }
        if (pendingJoinRef.current?.roomId === roomId) {
            pendingJoinRef.current = null;
        }
        if (lastJoinedRoomRef.current?.roomId === roomId) {
            lastJoinedRoomRef.current = null;
        }
        if (selectedRoomIdRef.current === roomId) {
            selectedRoomIdRef.current = null;
            clearSelectedRoom();
            clearMessages();
            clearPrivateMessages?.();
            syncUrlRoomId(null);
        }
    }, [clearMessages, clearPrivateMessages, clearSelectedRoom]);

    return {
        createRoom,
        joinRoom,
        leaveRoom,
        refreshRooms,
        handleRemovedFromRoom
    };
};
