import React, { useContext, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { FiVolume2 } from 'react-icons/fi';
import { SocketContext } from '../socket-context';
import { MAX_MEMBER_VOLUME, sliderToVolume, volumeToSlider } from '../lib/audioUtils';

const formatPeak = (value) => (value == null ? '静音' : `${value} dB`);

function MemberPlayback({ peerId }) {
    const { watchPlayback, sfuConnectedPeers, leveledPeers, setLeveledPeers } = useContext(SocketContext);
    const [meter, setMeter] = useState(null);

    useEffect(() => {
        if (sfuConnectedPeers.has(peerId)) return watchPlayback(peerId, setMeter);
        return undefined;
    }, [peerId, sfuConnectedPeers, watchPlayback]);

    if (!sfuConnectedPeers.has(peerId)) return <small>等待对方接入语音</small>;
    if (meter?.fallback) return <small>兼容播放中，实际音量最高 100%</small>;
    return (
        <div className="member-playback">
            <label>
                <input
                    type="checkbox"
                    checked={Boolean(leveledPeers[peerId])}
                    onChange={(event) => {
                        const checked = event.target.checked;
                        setLeveledPeers((previous) => ({ ...previous, [peerId]: checked }));
                    }}
                />
                人声均衡
            </label>
            <small title="峰值相对数字满刻度，混音前测量">
                接收 {formatPeak(meter?.input)} · 混音前 {formatPeak(meter?.output)}
            </small>
        </div>
    );
}

const MemberContextMenu = ({ contextMenu, userVolumes, adjustUserVolume, rangeRef }) => {
    if (!contextMenu) return null;

    const currentVolume = userVolumes[contextMenu.userId] ?? 100;

    return createPortal(
        <div
            onClick={(event) => event.stopPropagation()}
            className="channel-context-menu"
            style={{ top: contextMenu.y, left: contextMenu.x }}
            role="dialog"
            aria-label={`${contextMenu.userName} 的单独音量`}
        >
            <div className="channel-context-menu__header">
                <div className="channel-context-menu__avatar">
                    <FiVolume2 size={16} />
                </div>
                <div>
                    <strong>{contextMenu.userName}</strong>
                    <span>单独音量 · {currentVolume}%</span>
                </div>
            </div>

            <input
                ref={rangeRef}
                type="range"
                min="0"
                max="300"
                value={volumeToSlider(currentVolume)}
                aria-valuetext={`${currentVolume}%`}
                onChange={(event) => adjustUserVolume(contextMenu.userId, sliderToVolume(event.target.valueAsNumber))}
                className="channel-context-menu__range"
                aria-label={`${contextMenu.userName} 的音量`}
            />

            <div className="channel-context-menu__scale">
                <span>0%</span>
                <span>100%</span>
                <span>500%</span>
                <span>{MAX_MEMBER_VOLUME}%</span>
            </div>
            <MemberPlayback key={contextMenu.userId} peerId={contextMenu.userId} />
        </div>,
        document.body
    );
};

export default MemberContextMenu;
