import React, { useState, useContext, useEffect, useMemo } from 'react';
import { FiUsers, FiRadio, FiCompass, FiTrash2, FiEdit3, FiLogOut, FiShare2, FiLock, FiUnlock, FiVolumeX, FiWifi, FiWifiOff, FiCheckCircle, FiX } from 'react-icons/fi';
import { SocketContext } from './socket-context';
import { useAuth } from './useAuth';
import useRoomStore from './stores/useRoomStore';
import { useShallow } from 'zustand/react/shallow';
import ServerSidebar from './components/ServerSidebar';
import ChannelSidebar from './components/ChannelSidebar';
import Chat from './components/Chat';
import CreateRoomModal from './components/CreateRoomModal';
import MobileNavBar from './components/MobileNavBar';
import RoomManager from './components/RoomManager';
import SfuDiagnosticsPanel from './components/SfuDiagnosticsPanel';
import PreJoinModal from './components/PreJoinModal';
import SettingsModal from './components/SettingsModal';
import AppBackgroundMedia from './components/AppBackgroundMedia';
import useUIStore from './stores/useUIStore';
import useAudioStore from './stores/useAudioStore';
import { useRoomSession } from './hooks/useRoomSession';
import { useSiteAppearanceSync } from './hooks/useSiteAppearanceSync';
import { showAlert, showConfirm, showPrompt } from './stores/useDialogStore';
import { copyRoomInviteLink } from './lib/roomInvite';

const App = () => {
  const { socket, socketConnectionStatus, roomNotice, clearRoomNotice, voiceTransmissionState, unlockRemoteAudio } = useContext(SocketContext);
  const { isAuthenticated, isLoading, user, displayName, openAuthModal, logout, isAdmin } = useAuth();

  const {
    rooms, setRooms,
    selectedRoomId, joinedRoomId, clearSelectedRoom, clearMessages, clearPrivateMessages, removeRoom, updateRoomName,
    setJoinedRoom, markRoomJoinPending,
    selectedRoomName,
    roomUsers, setRoomUsers, updateRoomUser, updateRoomLock, recentRooms, removeRecentRoom
  } = useRoomStore(useShallow(state => ({
    rooms: state.rooms,
    setRooms: state.setRooms,
    selectedRoomId: state.selectedRoomId,
    joinedRoomId: state.joinedRoomId,
    clearSelectedRoom: state.clearSelectedRoom,
    clearMessages: state.clearMessages,
    clearPrivateMessages: state.clearPrivateMessages,
    removeRoom: state.removeRoom,
    setJoinedRoom: state.setJoinedRoom,
    markRoomJoinPending: state.markRoomJoinPending,
    selectedRoomName: state.selectedRoomName,
    roomUsers: state.roomUsers,
    setRoomUsers: state.setRoomUsers,
    updateRoomUser: state.updateRoomUser,
    updateRoomName: state.updateRoomName,
    updateRoomLock: state.updateRoomLock,
    recentRooms: state.recentRooms,
    removeRecentRoom: state.removeRecentRoom
  })));

  const { theme, siteAppearance, setSiteAppearance } = useUIStore(useShallow((state) => ({
    theme: state.theme,
    siteAppearance: state.siteAppearance,
    setSiteAppearance: state.setSiteAppearance
  })));

  useSiteAppearanceSync({ socket, theme, siteAppearance, setSiteAppearance });

  const [showCreateModal, setShowCreateModal] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [mobileTab, setMobileTab] = useState('servers');
  const [pendingEntry, setPendingEntry] = useState(null);
  const [isEnteringRoom, setIsEnteringRoom] = useState(false);
  const setIsMuted = useAudioStore((state) => state.setIsMuted);

  const { createRoom, joinRoom, leaveRoom, refreshRooms, handleRemovedFromRoom } = useRoomSession({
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
    onRoomJoined: () => {
      setPendingEntry(null);
      setIsEnteringRoom(false);
      setMobileTab('channels');
    },
    onRoomJoinFailed: ({ roomId, error } = {}) => {
      setIsEnteringRoom(false);
      if (typeof error === 'string' && /密码|password/i.test(error)) {
        setPendingEntry((current) => (
          current && current.roomId === roomId
            ? {
                ...current,
                options: { ...current.options, password: '' },
                requiresPassword: true,
                passwordError: error
              }
            : current
        ));
      }
    },
    onRoomDeleted: () => {
      setMobileTab('servers');
    },
    onInviteRoom: (roomId) => {
      const room = useRoomStore.getState().rooms.find((candidate) => candidate.roomId === roomId);
      setPendingEntry({
        kind: 'join',
        roomId,
        roomName: room?.name || '邀请房间',
        options: {},
        requiresPassword: Boolean(room?.isPrivate),
        passwordError: ''
      });
    }
  });

  const activeRoom = useMemo(
    () => rooms.find((room) => room.roomId === selectedRoomId),
    [rooms, selectedRoomId]
  );

  useEffect(() => {
    if (!socket) return undefined;
    const handleEntryError = () => setIsEnteringRoom(false);
    socket.on('roomError', handleEntryError);
    socket.on('disconnect', handleEntryError);
    socket.on('connect_error', handleEntryError);
    return () => {
      socket.off('roomError', handleEntryError);
      socket.off('disconnect', handleEntryError);
      socket.off('connect_error', handleEntryError);
    };
  }, [socket]);

  useEffect(() => {
    if (!socket) return undefined;
    const onRoomLockChanged = ({ roomId, isLocked } = {}) => updateRoomLock(roomId, isLocked);
    const onRemovedFromRoom = ({ roomId } = {}) => {
      if (roomId !== selectedRoomId) return;
      handleRemovedFromRoom(roomId);
      setPendingEntry(null);
      setMobileTab('servers');
    };
    socket.on('roomLockChanged', onRoomLockChanged);
    socket.on('removedFromRoom', onRemovedFromRoom);
    return () => {
      socket.off('roomLockChanged', onRoomLockChanged);
      socket.off('removedFromRoom', onRemovedFromRoom);
    };
  }, [handleRemovedFromRoom, selectedRoomId, socket, updateRoomLock]);

  const handleCreateRoom = () => {
    setShowCreateModal(true);
  };

  const handleDeleteRoom = async (room) => {
    if (!room?.roomId) return;

    const canDeleteRoom = Boolean(isAdmin || room.canManage);

    if (!canDeleteRoom) {
      await showAlert({
        title: '无法删除房间',
        message: '只有房主或管理员可以删除这个房间。'
      });
      return;
    }

    const confirmed = await showConfirm({
      title: '删除房间',
      message: `确定要删除房间「${room.name}」吗？此操作会让所有成员退出该房间。`,
      confirmText: '删除',
      danger: true
    });
    if (!confirmed) return;

    socket.emit('deleteRoom', { roomId: room.roomId });
  };

  const handleRenameRoom = async (room) => {
    if (!room?.roomId) return;

    const canRenameRoom = Boolean(isAdmin || room.canManage);

    if (!canRenameRoom) {
      await showAlert({
        title: '无法重命名',
        message: '只有房主或管理员可以修改这个房间名称。'
      });
      return;
    }

    const nextName = await showPrompt({
      title: '重命名房间',
      message: '输入新的房间名称。',
      defaultValue: room.name || '',
      placeholder: '房间名称',
      confirmText: '保存'
    });
    const trimmedName = nextName?.trim();
    if (!trimmedName || trimmedName === room.name) return;

    socket.emit('renameRoom', {
      roomId: room.roomId,
      roomName: trimmedName
    }, (response = {}) => {
      if (response.error) {
        void showAlert({
          title: '重命名失败',
          message: response.error
        });
      }
    });
  };

  const guardedJoinRoom = (roomId, options = {}) => {
    if (!roomId) return;
    if (roomId === selectedRoomId) {
      setMobileTab('channels');
      return;
    }

    const room = rooms.find((candidate) => candidate.roomId === roomId);
    setPendingEntry({
      kind: 'join',
      roomId,
      roomName: room?.name || '语音房间',
      options,
      requiresPassword: Boolean(room?.isPrivate && !options.password),
      passwordError: ''
    });
  };

  const handleCopyInvite = async () => {
    try {
      await copyRoomInviteLink(selectedRoomId);
      await showAlert({ title: '邀请链接已复制', message: '把链接发给队友，对方打开后会直接进入入房检查。' });
    } catch (error) {
      await showAlert({ title: '复制失败', message: error.message });
    }
  };

  const handleToggleRoomLock = () => {
    if (!activeRoom?.roomId) return;
    socket.emit('setRoomLocked', {
      roomId: activeRoom.roomId,
      locked: !activeRoom.isLocked
    }, (response = {}) => {
      if (response.error) void showAlert({ title: '更新房间锁失败', message: response.error });
    });
  };

  const handleRequestMuteAll = async () => {
    const confirmed = await showConfirm({
      title: '请求全员静音',
      message: '所有其他成员会立即关闭麦克风，并看到房主提示。',
      confirmText: '请求静音'
    });
    if (!confirmed) return;
    socket.emit('requestRoomMute', { roomId: selectedRoomId }, (response = {}) => {
      if (response.error) void showAlert({ title: '静音请求失败', message: response.error });
    });
  };

  const handleRemoveMember = async (member) => {
    const confirmed = await showConfirm({
      title: '移出成员',
      message: `将「${member.name || '该成员'}」移出当前房间？`,
      confirmText: '移出',
      danger: true
    });
    if (!confirmed) return;
    socket.emit('removeRoomMember', { roomId: selectedRoomId, targetFunId: member.funId }, (response = {}) => {
      if (response.error) void showAlert({ title: '移出失败', message: response.error });
    });
  };

  const handleCreateRoomSubmit = (data) => {
    setShowCreateModal(false);
    setPendingEntry({
      kind: 'create',
      roomName: data?.roomName || '新语音房间',
      payload: data
    });
  };

  const handleConfirmEntry = async ({ joinMuted, password }) => {
    if (!pendingEntry || isEnteringRoom) return;
    void unlockRemoteAudio?.({ createContext: true });
    setIsMuted(Boolean(joinMuted));
    setIsEnteringRoom(true);

    try {
      if (pendingEntry.kind === 'create') {
        await createRoom(pendingEntry.payload);
      } else {
        const nextOptions = password ? { ...pendingEntry.options, password } : pendingEntry.options;
        const didStart = joinRoom(pendingEntry.roomId, nextOptions);
        if (!didStart) throw new Error('当前连接不可用，请稍后重试。');
      }
    } catch (error) {
      setIsEnteringRoom(false);
      await showAlert({
        title: pendingEntry.kind === 'create' ? '创建房间失败' : '加入房间失败',
        message: error.message || '进入房间时出现问题，请稍后重试。'
      });
    }
  };

  const handleCancelEntry = () => {
    if (isEnteringRoom) return;
    setPendingEntry(null);
  };

  const handleLeaveRoom = () => {
    leaveRoom();
    setPendingEntry(null);
    setMobileTab('servers');
  };

  const handleLogout = async () => {
    try {
      await logout();
      setMobileTab('servers');
    } catch (error) {
      await showAlert({
        title: '退出登录失败',
        message: error?.message || '请稍后重试。'
      });
    }
  };

  if (isLoading) {
    return (
      <div className="main-full-width">
        <div className="room-manager-shell glass-panel loading-workspace">
          <div className="loading-workspace__hero">
            <div className="loading-workspace__badge">
              <span className="loading-workspace__pulse-dot"></span>
              正在恢复工作台
            </div>
            <h2>连接你的语音空间与账号状态</h2>
            <p>稍等片刻，我们正在同步房间列表、设备设置和当前会话。</p>
          </div>

          <div className="loading-workspace__grid" aria-hidden="true">
            <div className="loading-card">
              <div className="loading-skeleton loading-skeleton--eyebrow"></div>
              <div className="loading-skeleton loading-skeleton--title"></div>
              <div className="loading-skeleton loading-skeleton--line"></div>
              <div className="loading-skeleton loading-skeleton--line short"></div>
            </div>
            <div className="loading-card">
              <div className="loading-skeleton loading-skeleton--eyebrow"></div>
              <div className="loading-skeleton loading-skeleton--title"></div>
              <div className="loading-skeleton loading-skeleton--line"></div>
              <div className="loading-skeleton loading-skeleton--line short"></div>
            </div>
            <div className="loading-card">
              <div className="loading-skeleton loading-skeleton--eyebrow"></div>
              <div className="loading-skeleton loading-skeleton--title"></div>
              <div className="loading-skeleton loading-skeleton--line"></div>
              <div className="loading-skeleton loading-skeleton--line short"></div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <>
      <AppBackgroundMedia appearance={siteAppearance} />
      <div className={`app-kook-layout mobile-view-${mobileTab}`}>
      {socketConnectionStatus !== 'connected' && (
        <div className={`connection-status-banner is-${socketConnectionStatus}`} role="status">
          {socketConnectionStatus === 'restored' ? <FiCheckCircle size={16} /> : socketConnectionStatus === 'offline' ? <FiWifiOff size={16} /> : <FiWifi size={16} />}
          <span>{socketConnectionStatus === 'restored' ? '连接已恢复，语音房间正在同步。' : socketConnectionStatus === 'offline' ? '连接已断开，请检查网络后重试。' : '正在重新连接，期间不会发送声音。'}</span>
        </div>
      )}
      {roomNotice && (
        <div className={`room-notice-banner is-${roomNotice.type || 'info'}`} role="status">
          <span>{roomNotice.message}</span>
          <button type="button" onClick={clearRoomNotice} aria-label="关闭房间提示"><FiX size={15} /></button>
        </div>
      )}
        <ServerSidebar
        rooms={rooms}
        selectedRoom={selectedRoomId}
        currentUserName={displayName || '访客'}
          onSelectRoom={(id) => {
          if (id) {
            guardedJoinRoom(id);
          } else {
            handleLeaveRoom();
          }
        }}
        onCreateRoom={handleCreateRoom}
        onOpenSettings={() => setShowSettings(true)}
      />

      {selectedRoomId && (
        <>
          <ChannelSidebar
            roomId={selectedRoomId}
            roomName={selectedRoomName}
            users={roomUsers}
            onNavigateMobile={setMobileTab}
            onLeaveRoom={handleLeaveRoom}
            onOpenSettings={() => setShowSettings(true)}
            canManageRoom={Boolean(isAdmin || activeRoom?.canManage)}
            onRemoveMember={handleRemoveMember}
          />

          <main className="main-chat-area">
            <section className="workspace-summary">
              <div className="workspace-summary__heading">
                <span className="workspace-summary__eyebrow">
                  <FiCompass size={14} />
                  当前空间
                </span>
                <h1>{selectedRoomName || activeRoom?.name || '语音空间'}</h1>
                <p>
                  {activeRoom?.isPrivate ? '私密房间' : '开放房间'}，适合即时语音和文字协作。
                </p>
              </div>
                  <div className="workspace-summary__metrics workspace-summary__metrics--compact">
                    <div className="workspace-summary__state"><FiUsers size={16} />{roomUsers.length} 人在线</div>
                    <div className="workspace-summary__state"><FiRadio size={16} />{voiceTransmissionState === 'live' ? '正在发送' : voiceTransmissionState === 'manual-muted' ? '已静音' : voiceTransmissionState === 'push-to-talk-muted' ? '等待按键' : '语音感应闭麦'}</div>
                    <div className="workspace-summary__actions">
                      {(isAdmin || activeRoom?.canManage) && <>
                        <button className="btn btn-secondary" onClick={handleToggleRoomLock}>{activeRoom?.isLocked ? <FiUnlock size={16} /> : <FiLock size={16} />}{activeRoom?.isLocked ? '解锁房间' : '锁定房间'}</button>
                        <button className="btn btn-secondary" onClick={() => void handleRequestMuteAll()}><FiVolumeX size={16} />请求静音</button>
                        <button className="btn btn-secondary workspace-summary__danger" onClick={() => handleRenameRoom(activeRoom)}><FiEdit3 size={16} />重命名</button>
                        <button className="btn btn-danger workspace-summary__danger" onClick={() => handleDeleteRoom(activeRoom)}><FiTrash2 size={16} />删除房间</button>
                      </>}
                      <button type="button" className="btn btn-secondary" onClick={() => void handleCopyInvite()}><FiShare2 size={16} />复制邀请</button>
                      <button type="button" className="btn btn-danger workspace-summary__leave" onClick={handleLeaveRoom}><FiLogOut size={16} />离开房间</button>
                    </div>
                  </div>
            </section>

            <Chat />
          </main>
        </>
      )}

      {(!selectedRoomId || mobileTab === 'servers') && (
        <main className="main-full-width">
          <RoomManager
            currentUserName={displayName || '访客'}
            currentUserEmail={user?.email || ''}
            isAdmin={isAdmin}
            isAuthenticated={isAuthenticated}
            onOpenAuthModal={openAuthModal}
            onLogout={handleLogout}
            onCreateRoom={handleCreateRoom}
            onDeleteRoom={handleDeleteRoom}
            onRenameRoom={handleRenameRoom}
            onJoinRoom={guardedJoinRoom}
            onRefreshRooms={refreshRooms}
            recentRooms={recentRooms}
            onRemoveRecentRoom={removeRecentRoom}
          />
        </main>
      )}

      <MobileNavBar
        activeTab={mobileTab}
        onTabChange={setMobileTab}
        isRoomSelected={!!selectedRoomId}
      />

      {showCreateModal && (
        <CreateRoomModal
          onClose={() => setShowCreateModal(false)}
          onSubmit={handleCreateRoomSubmit}
        />
      )}
      {showSettings && (
        <SettingsModal onClose={() => setShowSettings(false)} />
      )}
      {pendingEntry && (
        <PreJoinModal
          roomName={pendingEntry.roomName}
          actionLabel={pendingEntry.kind === 'create' ? '创建并加入' : '加入房间'}
          isSubmitting={isEnteringRoom}
          requiresPassword={Boolean(pendingEntry.requiresPassword)}
          passwordError={pendingEntry.passwordError || ''}
          onCancel={handleCancelEntry}
          onConfirm={handleConfirmEntry}
        />
      )}
      <SfuDiagnosticsPanel />
      </div>
    </>
  );

};

export default App;
