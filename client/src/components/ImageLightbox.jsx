import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FiMaximize2, FiMinus, FiPlus, FiX } from 'react-icons/fi';
import { resolveApiAssetUrl } from '../lib/connectionConfig';

const IMAGE_ZOOM_MIN = 0.5;
const IMAGE_ZOOM_FIT = 1;
const IMAGE_ZOOM_MAX = 4;
const IMAGE_ZOOM_STEP = 0.5;

const ImageLightbox = ({ image, onClose }) => {
    const [zoom, setZoom] = useState(IMAGE_ZOOM_FIT);
    const [offset, setOffset] = useState({ x: 0, y: 0 });
    const stageRef = useRef(null);
    const dragRef = useRef(null);

    useEffect(() => {
        const previousOverflow = document.body.style.overflow;
        const closeOnEscape = (event) => {
            if (event.key === 'Escape') onClose();
        };

        document.body.style.overflow = 'hidden';
        window.addEventListener('keydown', closeOnEscape);
        return () => {
            document.body.style.overflow = previousOverflow;
            window.removeEventListener('keydown', closeOnEscape);
        };
    }, [onClose]);

    const clampOffset = (nextOffset, nextZoom = zoom) => {
        const stage = stageRef.current?.getBoundingClientRect();
        if (!stage || nextZoom <= IMAGE_ZOOM_FIT) return { x: 0, y: 0 };

        const maxX = stage.width * (nextZoom - 1) / 2;
        const maxY = stage.height * (nextZoom - 1) / 2;
        return {
            x: Math.max(-maxX, Math.min(maxX, nextOffset.x)),
            y: Math.max(-maxY, Math.min(maxY, nextOffset.y))
        };
    };

    const applyZoom = React.useCallback((nextZoom) => {
        const clampedZoom = Math.max(IMAGE_ZOOM_MIN, Math.min(IMAGE_ZOOM_MAX, nextZoom));
        setZoom(clampedZoom);
        setOffset((current) => {
            const stage = stageRef.current?.getBoundingClientRect();
            if (!stage || clampedZoom <= IMAGE_ZOOM_FIT) return { x: 0, y: 0 };
            const maxX = stage.width * (clampedZoom - 1) / 2;
            const maxY = stage.height * (clampedZoom - 1) / 2;
            return {
                x: Math.max(-maxX, Math.min(maxX, current.x)),
                y: Math.max(-maxY, Math.min(maxY, current.y))
            };
        });
    }, []);

    useEffect(() => {
        const stage = stageRef.current;
        if (!stage) return undefined;
        const handleWheel = (event) => {
            event.preventDefault();
            setZoom((currentZoom) => {
                const nextZoom = Math.max(IMAGE_ZOOM_MIN, Math.min(IMAGE_ZOOM_MAX, currentZoom + (event.deltaY < 0 ? 0.25 : -0.25)));
                setOffset((currentOffset) => {
                    const rect = stage.getBoundingClientRect();
                    if (!rect || nextZoom <= IMAGE_ZOOM_FIT) return { x: 0, y: 0 };
                    const maxX = rect.width * (nextZoom - 1) / 2;
                    const maxY = rect.height * (nextZoom - 1) / 2;
                    return {
                        x: Math.max(-maxX, Math.min(maxX, currentOffset.x)),
                        y: Math.max(-maxY, Math.min(maxY, currentOffset.y))
                    };
                });
                return nextZoom;
            });
        };
        stage.addEventListener('wheel', handleWheel, { passive: false });
        return () => stage.removeEventListener('wheel', handleWheel);
    }, []);

    const handlePointerDown = (event) => {
        if (zoom <= IMAGE_ZOOM_FIT) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        dragRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            offsetX: offset.x,
            offsetY: offset.y
        };
    };

    const handlePointerMove = (event) => {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        setOffset(clampOffset({
            x: drag.offsetX + event.clientX - drag.startX,
            y: drag.offsetY + event.clientY - drag.startY
        }));
    };

    const stopDragging = (event) => {
        if (dragRef.current?.pointerId !== event.pointerId) return;
        dragRef.current = null;
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
        }
    };

    return createPortal((
        <div
            className="chat-image-lightbox"
            role="dialog"
            aria-modal="true"
            aria-label="图片预览"
            onMouseDown={(event) => {
                if (event.target === event.currentTarget) onClose();
            }}
        >
            <div
                ref={stageRef}
                className={`chat-image-lightbox__stage ${zoom > IMAGE_ZOOM_FIT ? 'is-zoomed' : ''}`}
                onDoubleClick={() => applyZoom(zoom > IMAGE_ZOOM_FIT ? IMAGE_ZOOM_FIT : 2)}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={stopDragging}
                onPointerCancel={stopDragging}
            >
                <img
                    src={resolveApiAssetUrl(image.dataUrl)}
                    alt={image.name || '聊天图片预览'}
                    draggable={false}
                    style={{
                        transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${zoom})`
                    }}
                />
            </div>
            <button
                type="button"
                className="chat-image-lightbox__close"
                onClick={onClose}
                aria-label="关闭图片预览"
            >
                <FiX size={20} />
            </button>
            <div className="chat-image-lightbox__toolbar" aria-label="图片缩放控制">
                <button
                    type="button"
                    onClick={() => applyZoom(zoom - IMAGE_ZOOM_STEP)}
                    disabled={zoom <= IMAGE_ZOOM_MIN}
                    aria-label="缩小图片"
                >
                    <FiMinus size={18} />
                </button>
                <span>{Math.round(zoom * 100)}%</span>
                <button
                    type="button"
                    onClick={() => applyZoom(zoom + IMAGE_ZOOM_STEP)}
                    disabled={zoom >= IMAGE_ZOOM_MAX}
                    aria-label="放大图片"
                >
                    <FiPlus size={18} />
                </button>
                <button type="button" onClick={() => applyZoom(IMAGE_ZOOM_FIT)} aria-label="适应屏幕">
                    <FiMaximize2 size={17} />
                </button>
                <small>滚轮缩放 · 放大后拖动</small>
            </div>
        </div>
    ), document.body);
};

export default ImageLightbox;
