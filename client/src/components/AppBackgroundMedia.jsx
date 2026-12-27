import React, { useEffect, useRef } from 'react';
import { resolveApiAssetUrl } from '../lib/connectionConfig';

const AppBackgroundMedia = ({ appearance }) => {
  const videoRef = useRef(null);
  const isVideo = appearance?.backgroundMode === 'media' && appearance?.backgroundMediaType === 'video';
  const mediaUrl = resolveApiAssetUrl(appearance?.backgroundImageUrl || '');

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !isVideo) return undefined;
    const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    const syncPlayback = () => {
      if (motionQuery.matches || document.hidden) video.pause();
      else void video.play().catch((error) => {
        if (error.name !== 'AbortError') console.error('背景视频播放失败', error);
      });
    };
    syncPlayback();
    motionQuery.addEventListener('change', syncPlayback);
    document.addEventListener('visibilitychange', syncPlayback);
    return () => {
      motionQuery.removeEventListener('change', syncPlayback);
      document.removeEventListener('visibilitychange', syncPlayback);
    };
  }, [isVideo, mediaUrl]);

  return (
    <div className="app-background-media" aria-hidden="true">
      {isVideo && mediaUrl ? (
        <video ref={videoRef} key={mediaUrl} src={mediaUrl} loop muted playsInline preload="metadata" />
      ) : null}
    </div>
  );
};

export default AppBackgroundMedia;
