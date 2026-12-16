import { useEffect } from 'react';
import { syncRemoteAudioOutputDevice, syncRemotePlaybackVolume } from '../../lib/remoteAudio';

export const useRemoteAudioPlayback = ({
    isDeafened, remoteAudioContextRef, remoteAudiosRef, selectedAudioOutput, userVolumes, leveledPeers,
    sfuConnectedPeers, setAudioDeviceNotice
}) => {
    useEffect(() => {
        if (!sfuConnectedPeers.size) return;
        let active = true;
        syncRemoteAudioOutputDevice({ sinkId: selectedAudioOutput, remoteAudioContextRef, remoteAudiosRef })
            .then(applied => {
                if (active && !applied) setAudioDeviceNotice({
                    type: 'warning',
                    message: '通话输出设备切换失败，声音可能仍从原设备播放。请检查设备或选择系统默认输出。'
                });
            });
        return () => { active = false; };
    }, [selectedAudioOutput, remoteAudioContextRef, remoteAudiosRef, sfuConnectedPeers, setAudioDeviceNotice]);

    useEffect(() => {
        syncRemotePlaybackVolume({ userVolumes, remoteAudiosRef, remoteAudioContextRef, isDeafened, leveledPeers });
    }, [isDeafened, remoteAudiosRef, remoteAudioContextRef, userVolumes, leveledPeers]);
};
