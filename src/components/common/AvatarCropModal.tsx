import React, { useState, useRef, useEffect, useCallback } from 'react';
import { X, ZoomIn, ZoomOut, RotateCw, RotateCcw, Check, FlipHorizontal2 } from 'lucide-react';

interface AvatarCropModalProps {
  imageSrc: string | null;
  onConfirm: (croppedDataUrl: string) => void;
  onCancel: () => void;
  title?: string;
  subtitle?: string;
  confirmLabel?: string;
  shape?: 'circle' | 'rect';
  aspectRatio?: number;
  outputWidth?: number;
  outputHeight?: number;
}

type CropPresetMode = 'circle' | 'square' | 'free';
type DragAction =
  | { type: 'panImage'; startX: number; startY: number; origOffsetX: number; origOffsetY: number }
  | { type: 'moveBox'; startX: number; startY: number; origBox: CropBox }
  | { type: 'nw' | 'ne' | 'sw' | 'se'; startX: number; startY: number; origBox: CropBox };

interface CropBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

const MIN_BOX_SIZE = 56;

export const AvatarCropModal: React.FC<AvatarCropModalProps> = ({
  imageSrc,
  onConfirm,
  onCancel,
  title = 'Crop Profile Picture',
  subtitle = 'Drag corners or box to crop anywhere, zoom or rotate',
  confirmLabel = 'Apply DP',
  shape = 'circle',
  aspectRatio = 1,
  outputWidth,
  outputHeight
}) => {
  const isFixedRectWallpaper = shape === 'rect';

  const [imgEl, setImgEl] = useState<HTMLImageElement | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [flipH, setFlipH] = useState(false);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [presetMode, setPresetMode] = useState<CropPresetMode>('circle');
  const [cropBox, setCropBox] = useState<CropBox>({ x: 30, y: 30, w: 220, h: 220 });

  const dragRef = useRef<DragAction | null>(null);

  const safeRatio = Math.max(0.4, Math.min(2, aspectRatio || 1));
  const stageW = isFixedRectWallpaper
    ? safeRatio < 1
      ? Math.round(310 * safeRatio)
      : 280
    : 280;
  const stageH = isFixedRectWallpaper
    ? safeRatio < 1
      ? 310
      : Math.round(280 / safeRatio)
    : 280;

  const swapped = rotation % 180 !== 0;
  const orientedW = imgEl ? (swapped ? imgEl.naturalHeight : imgEl.naturalWidth) : 1;
  const orientedH = imgEl ? (swapped ? imgEl.naturalWidth : imgEl.naturalHeight) : 1;

  // In DP mode show the FULL photo ('contain') so user can crop any part; in fixed wallpaper mode fill ('cover')
  const baseScale = imgEl
    ? isFixedRectWallpaper
      ? Math.max(stageW / orientedW, stageH / orientedH)
      : Math.min(stageW / orientedW, stageH / orientedH)
    : 1;
  const effectiveScale = baseScale * zoom;

  const initBoxForImage = useCallback(
    (img: HTMLImageElement, rot: number, mode: CropPresetMode) => {
      const isSwapped = rot % 180 !== 0;
      const ow = isSwapped ? img.naturalHeight : img.naturalWidth;
      const oh = isSwapped ? img.naturalWidth : img.naturalHeight;
      const bs = Math.min(stageW / ow, stageH / oh);
      const dispW = ow * bs;
      const dispH = oh * bs;

      if (mode === 'free') {
        const w = Math.max(MIN_BOX_SIZE, Math.round(dispW * 0.88));
        const h = Math.max(MIN_BOX_SIZE, Math.round(dispH * 0.88));
        setCropBox({
          x: Math.round((stageW - w) / 2),
          y: Math.round((stageH - h) / 2),
          w,
          h
        });
      } else {
        const side = Math.max(MIN_BOX_SIZE, Math.round(Math.min(dispW, dispH) * 0.9));
        setCropBox({
          x: Math.round((stageW - side) / 2),
          y: Math.round((stageH - side) / 2),
          w: side,
          h: side
        });
      }
    },
    [stageW, stageH]
  );

  useEffect(() => {
    if (!imageSrc) {
      setImgEl(null);
      return;
    }
    setLoadError(null);
    setZoom(1);
    setRotation(0);
    setFlipH(false);
    setOffset({ x: 0, y: 0 });
    setPresetMode('circle');

    const img = new Image();
    if (!imageSrc.startsWith('data:') && !imageSrc.startsWith('blob:')) {
      img.crossOrigin = 'anonymous';
    }
    img.onload = () => {
      setImgEl(img);
      if (!isFixedRectWallpaper) {
        initBoxForImage(img, 0, 'circle');
      }
    };
    img.onerror = () => setLoadError('Could not load this image for cropping.');
    img.src = imageSrc;
  }, [imageSrc, isFixedRectWallpaper, initBoxForImage]);

  if (!imageSrc) return null;

  const clampOffset = (nx: number, ny: number, currentZoom = zoom, nextRot = rotation) => {
    if (!imgEl) return { x: nx, y: ny };
    const isSwapped = nextRot % 180 !== 0;
    const ow = isSwapped ? imgEl.naturalHeight : imgEl.naturalWidth;
    const oh = isSwapped ? imgEl.naturalWidth : imgEl.naturalHeight;
    const bs = isFixedRectWallpaper
      ? Math.max(stageW / ow, stageH / oh)
      : Math.min(stageW / ow, stageH / oh);
    const w = ow * bs * currentZoom;
    const h = oh * bs * currentZoom;

    if (isFixedRectWallpaper) {
      const maxX = Math.max(0, (w - stageW) / 2);
      const maxY = Math.max(0, (h - stageH) / 2);
      return {
        x: Math.min(maxX, Math.max(-maxX, nx)),
        y: Math.min(maxY, Math.max(-maxY, ny))
      };
    }

    const maxX = Math.max(stageW * 0.4, w / 2);
    const maxY = Math.max(stageH * 0.4, h / 2);
    return {
      x: Math.min(maxX, Math.max(-maxX, nx)),
      y: Math.min(maxY, Math.max(-maxY, ny))
    };
  };

  const handleStagePointerDown = (e: React.PointerEvent) => {
    if (!imgEl) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      type: 'panImage',
      startX: e.clientX,
      startY: e.clientY,
      origOffsetX: offset.x,
      origOffsetY: offset.y
    };
  };

  const startBoxAction = (
    actionType: 'moveBox' | 'nw' | 'ne' | 'sw' | 'se',
    e: React.PointerEvent
  ) => {
    e.stopPropagation();
    const stageEl = (e.currentTarget.closest('[data-crop-stage="true"]') as HTMLElement) || e.currentTarget;
    stageEl.setPointerCapture(e.pointerId);
    dragRef.current = {
      type: actionType,
      startX: e.clientX,
      startY: e.clientY,
      origBox: { ...cropBox }
    };
  };

  const handleStagePointerMove = (e: React.PointerEvent) => {
    const active = dragRef.current;
    if (!active) return;

    const dx = e.clientX - active.startX;
    const dy = e.clientY - active.startY;

    if (active.type === 'panImage') {
      setOffset(clampOffset(active.origOffsetX + dx, active.origOffsetY + dy));
      return;
    }

    if (active.type === 'moveBox') {
      const b = active.origBox;
      const nx = Math.max(0, Math.min(stageW - b.w, b.x + dx));
      const ny = Math.max(0, Math.min(stageH - b.h, b.y + dy));
      setCropBox({ ...b, x: nx, y: ny });
      return;
    }

    // Resizing via corner handles
    const b = active.origBox;
    const keepSquare = presetMode !== 'free';

    if (keepSquare) {
      let nextSide = b.w;
      if (active.type === 'se') {
        const delta = Math.max(dx, dy);
        const maxSide = Math.min(stageW - b.x, stageH - b.y);
        nextSide = Math.max(MIN_BOX_SIZE, Math.min(maxSide, b.w + delta));
        setCropBox({ x: b.x, y: b.y, w: nextSide, h: nextSide });
      } else if (active.type === 'nw') {
        const right = b.x + b.w;
        const bottom = b.y + b.h;
        const delta = Math.max(-dx, -dy);
        const maxSide = Math.min(right, bottom);
        nextSide = Math.max(MIN_BOX_SIZE, Math.min(maxSide, b.w + delta));
        setCropBox({ x: right - nextSide, y: bottom - nextSide, w: nextSide, h: nextSide });
      } else if (active.type === 'ne') {
        const bottom = b.y + b.h;
        const delta = Math.max(dx, -dy);
        const maxSide = Math.min(stageW - b.x, bottom);
        nextSide = Math.max(MIN_BOX_SIZE, Math.min(maxSide, b.w + delta));
        setCropBox({ x: b.x, y: bottom - nextSide, w: nextSide, h: nextSide });
      } else if (active.type === 'sw') {
        const right = b.x + b.w;
        const delta = Math.max(-dx, dy);
        const maxSide = Math.min(right, stageH - b.y);
        nextSide = Math.max(MIN_BOX_SIZE, Math.min(maxSide, b.w + delta));
        setCropBox({ x: right - nextSide, y: b.y, w: nextSide, h: nextSide });
      }
      return;
    }

    // Free aspect ratio resizing
    let left = b.x;
    let top = b.y;
    let right = b.x + b.w;
    let bottom = b.y + b.h;

    if (active.type === 'nw' || active.type === 'sw') {
      left = Math.max(0, Math.min(right - MIN_BOX_SIZE, b.x + dx));
    }
    if (active.type === 'ne' || active.type === 'se') {
      right = Math.min(stageW, Math.max(left + MIN_BOX_SIZE, b.x + b.w + dx));
    }
    if (active.type === 'nw' || active.type === 'ne') {
      top = Math.max(0, Math.min(bottom - MIN_BOX_SIZE, b.y + dy));
    }
    if (active.type === 'sw' || active.type === 'se') {
      bottom = Math.min(stageH, Math.max(top + MIN_BOX_SIZE, b.y + b.h + dy));
    }

    setCropBox({
      x: left,
      y: top,
      w: right - left,
      h: bottom - top
    });
  };

  const handleStagePointerUp = () => {
    dragRef.current = null;
  };

  const handleZoomChange = (nextZoom: number) => {
    const clampedZoom = Math.min(3, Math.max(1, Number(nextZoom.toFixed(2))));
    setZoom(clampedZoom);
    setOffset(prev => clampOffset(prev.x, prev.y, clampedZoom));
  };

  const handleRotate = () => {
    const nextRot = (rotation + 90) % 360;
    setRotation(nextRot);
    setOffset(prev => clampOffset(prev.x, prev.y, zoom, nextRot));
  };

  const handleSelectPresetMode = (nextMode: CropPresetMode) => {
    setPresetMode(nextMode);
    if (nextMode !== 'free') {
      // Snap current crop box cleanly into a 1:1 square around its center
      const cx = cropBox.x + cropBox.w / 2;
      const cy = cropBox.y + cropBox.h / 2;
      const side = Math.max(MIN_BOX_SIZE, Math.min(cropBox.w, cropBox.h, stageW, stageH));
      const nx = Math.max(0, Math.min(stageW - side, cx - side / 2));
      const ny = Math.max(0, Math.min(stageH - side, cy - side / 2));
      setCropBox({ x: nx, y: ny, w: side, h: side });
    }
  };

  const handleReset = () => {
    setZoom(1);
    setRotation(0);
    setFlipH(false);
    setOffset({ x: 0, y: 0 });
    if (imgEl && !isFixedRectWallpaper) {
      initBoxForImage(imgEl, 0, presetMode);
    }
  };

  const handleApplyCrop = () => {
    if (!imgEl) return;
    try {
      const canvas = document.createElement('canvas');

      if (isFixedRectWallpaper) {
        const outW = outputWidth ?? 720;
        const outH = outputHeight ?? Math.round(outW / safeRatio);
        canvas.width = outW;
        canvas.height = outH;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        const scaleX = outW / stageW;
        const scaleY = outH / stageH;
        ctx.fillStyle = '#0a0a0c';
        ctx.fillRect(0, 0, outW, outH);

        ctx.save();
        ctx.translate(outW / 2 + offset.x * scaleX, outH / 2 + offset.y * scaleY);
        ctx.rotate((rotation * Math.PI) / 180);
        if (flipH) ctx.scale(-1, 1);
        const drawW = imgEl.naturalWidth * effectiveScale * scaleX;
        const drawH = imgEl.naturalHeight * effectiveScale * scaleY;
        ctx.drawImage(imgEl, -drawW / 2, -drawH / 2, drawW, drawH);
        ctx.restore();

        onConfirm(canvas.toDataURL('image/jpeg', 0.88));
        return;
      }

      // Custom interactive crop box mapping
      const maxOut = outputWidth ?? 440;
      const outW =
        presetMode === 'free'
          ? Math.max(120, Math.round(maxOut * (cropBox.w / Math.max(cropBox.w, cropBox.h))))
          : maxOut;
      const outH =
        presetMode === 'free'
          ? Math.max(120, Math.round(maxOut * (cropBox.h / Math.max(cropBox.w, cropBox.h))))
          : outputHeight ?? maxOut;

      canvas.width = outW;
      canvas.height = outH;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const s = outW / cropBox.w;
      const imgCenterX = stageW / 2 + offset.x;
      const imgCenterY = stageH / 2 + offset.y;
      const destCenterX = (imgCenterX - cropBox.x) * s;
      const destCenterY = (imgCenterY - cropBox.y) * s;

      ctx.fillStyle = '#0a0a0c';
      ctx.fillRect(0, 0, outW, outH);

      ctx.save();
      ctx.translate(destCenterX, destCenterY);
      ctx.rotate((rotation * Math.PI) / 180);
      if (flipH) ctx.scale(-1, 1);
      const drawW = imgEl.naturalWidth * effectiveScale * s;
      const drawH = imgEl.naturalHeight * effectiveScale * s;
      ctx.drawImage(imgEl, -drawW / 2, -drawH / 2, drawW, drawH);
      ctx.restore();

      const quality = maxOut <= 400 ? 0.84 : 0.88;
      onConfirm(canvas.toDataURL('image/jpeg', quality));
    } catch {
      setLoadError(
        'This photo cannot be cropped due to browser security rules. Please upload a photo from your device.'
      );
    }
  };

  return (
    <div
      className="fixed inset-0 z-[75] flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/85 backdrop-blur-md"
      onClick={onCancel}
    >
      <div
        onClick={e => e.stopPropagation()}
        className="w-full sm:max-w-md max-h-[94dvh] flex flex-col rounded-t-3xl sm:rounded-3xl bg-[var(--bg-sidebar)] border-t sm:border border-[var(--accent-border)] gold-glow shadow-2xl overflow-hidden text-[var(--text-main)]"
      >
        <div className="sm:hidden pt-2.5 pb-1 bg-[var(--bg-card)] flex justify-center shrink-0">
          <div className="w-10 h-1 rounded-full bg-neutral-400/40" />
        </div>

        <div className="px-4 py-3 border-b border-neutral-200 dark:border-white/5 bg-[var(--bg-card)] flex items-center justify-between shrink-0">
          <div className="min-w-0 pr-2">
            <h3 className="text-sm font-bold text-[var(--text-main)] truncate">{title}</h3>
            <p className="text-[11px] text-[var(--text-muted)] truncate">{subtitle}</p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label="Cancel crop"
            className="w-9 h-9 rounded-full bg-neutral-200/50 dark:bg-neutral-800/60 hover:bg-neutral-300 dark:hover:bg-neutral-700 flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-main)] shrink-0 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 sm:p-5 flex flex-col items-center gap-3.5 overflow-y-auto flex-1">
          {loadError ? (
            <div className="w-full p-4 rounded-2xl bg-rose-500/10 border border-rose-500/30 text-xs text-rose-400 text-center">
              {loadError}
            </div>
          ) : (
            <>
              {/* Crop Mode Switcher for DP Mode */}
              {!isFixedRectWallpaper && (
                <div className="w-full grid grid-cols-3 gap-1.5 p-1 rounded-xl bg-[var(--bg-card)] border border-[var(--accent-border)]">
                  {(
                    [
                      { id: 'circle', label: 'Circle DP' },
                      { id: 'square', label: 'Square 1:1' },
                      { id: 'free', label: 'Free Crop' }
                    ] as const
                  ).map(opt => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => handleSelectPresetMode(opt.id)}
                      className={`min-h-[36px] py-1.5 px-2 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
                        presetMode === opt.id
                          ? 'bg-[var(--accent-surface)] border border-[var(--accent-primary)] text-[var(--accent-primary)] font-bold shadow-sm'
                          : 'text-[var(--text-muted)] hover:text-[var(--text-main)]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}

              {/* Interactive Crop Stage */}
              <div
                data-crop-stage="true"
                onPointerDown={handleStagePointerDown}
                onPointerMove={handleStagePointerMove}
                onPointerUp={handleStagePointerUp}
                onPointerCancel={handleStagePointerUp}
                style={{ width: stageW, height: stageH }}
                className="relative rounded-2xl overflow-hidden bg-neutral-950 border border-[var(--accent-border)] touch-none select-none cursor-grab active:cursor-grabbing shadow-inner shrink-0"
              >
                {imgEl && (
                  <img
                    src={imageSrc}
                    alt="Crop preview"
                    draggable={false}
                    style={{
                      width: imgEl.naturalWidth * baseScale,
                      height: imgEl.naturalHeight * baseScale,
                      maxWidth: 'none',
                      maxHeight: 'none',
                      transform: `translate(-50%, -50%) translate(${offset.x}px, ${offset.y}px) rotate(${rotation}deg) scale(${
                        flipH ? -zoom : zoom
                      }, ${zoom})`
                    }}
                    className="absolute left-1/2 top-1/2 pointer-events-none select-none"
                  />
                )}

                {isFixedRectWallpaper ? (
                  <div className="absolute inset-0 pointer-events-none">
                    <div className="absolute inset-1.5 rounded-xl border-2 border-dashed border-[var(--accent-primary)]/85" />
                    <div className="absolute inset-x-0 top-1/3 h-px bg-white/20" />
                    <div className="absolute inset-x-0 top-2/3 h-px bg-white/20" />
                    <div className="absolute inset-y-0 left-1/3 w-px bg-white/20" />
                    <div className="absolute inset-y-0 left-2/3 w-px bg-white/20" />
                  </div>
                ) : (
                  /* Draggable & Resizable Free Crop Box Overlay */
                  <div
                    onPointerDown={e => startBoxAction('moveBox', e)}
                    style={{
                      left: cropBox.x,
                      top: cropBox.y,
                      width: cropBox.w,
                      height: cropBox.h,
                      boxShadow: '0 0 0 9999px rgba(0, 0, 0, 0.58)'
                    }}
                    className="absolute cursor-move touch-none select-none border-2 border-white/90"
                  >
                    {/* Circle preview mask inside square box when Circle DP mode is selected */}
                    {presetMode === 'circle' && (
                      <div className="absolute inset-0 rounded-full border-2 border-dashed border-[var(--accent-primary)] pointer-events-none" />
                    )}

                    {/* Subtle grid guides inside crop frame */}
                    <div className="absolute inset-x-0 top-1/3 h-px bg-white/20 pointer-events-none" />
                    <div className="absolute inset-x-0 top-2/3 h-px bg-white/20 pointer-events-none" />
                    <div className="absolute inset-y-0 left-1/3 w-px bg-white/20 pointer-events-none" />
                    <div className="absolute inset-y-0 left-2/3 w-px bg-white/20 pointer-events-none" />

                    {/* 4 Corner Resize Handles with generous mobile touch zones */}
                    <button
                      type="button"
                      aria-label="Resize top left"
                      onPointerDown={e => startBoxAction('nw', e)}
                      className="absolute -top-3.5 -left-3.5 w-8 h-8 flex items-center justify-center cursor-nwse-resize touch-none"
                    >
                      <span className="w-4 h-4 border-t-[3px] border-l-[3px] border-[var(--accent-primary)] rounded-tl-sm" />
                    </button>
                    <button
                      type="button"
                      aria-label="Resize top right"
                      onPointerDown={e => startBoxAction('ne', e)}
                      className="absolute -top-3.5 -right-3.5 w-8 h-8 flex items-center justify-center cursor-nesw-resize touch-none"
                    >
                      <span className="w-4 h-4 border-t-[3px] border-r-[3px] border-[var(--accent-primary)] rounded-tr-sm" />
                    </button>
                    <button
                      type="button"
                      aria-label="Resize bottom left"
                      onPointerDown={e => startBoxAction('sw', e)}
                      className="absolute -bottom-3.5 -left-3.5 w-8 h-8 flex items-center justify-center cursor-nesw-resize touch-none"
                    >
                      <span className="w-4 h-4 border-b-[3px] border-l-[3px] border-[var(--accent-primary)] rounded-bl-sm" />
                    </button>
                    <button
                      type="button"
                      aria-label="Resize bottom right"
                      onPointerDown={e => startBoxAction('se', e)}
                      className="absolute -bottom-3.5 -right-3.5 w-8 h-8 flex items-center justify-center cursor-nwse-resize touch-none"
                    >
                      <span className="w-4 h-4 border-b-[3px] border-r-[3px] border-[var(--accent-primary)] rounded-br-sm" />
                    </button>
                  </div>
                )}
              </div>

              {/* Zoom, Rotate, Flip & Reset Controls */}
              <div className="w-full space-y-2.5">
                <div className="flex items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => handleZoomChange(zoom - 0.15)}
                    aria-label="Zoom out"
                    className="min-w-[44px] min-h-[44px] rounded-xl bg-[var(--bg-card)] border border-[var(--accent-border)] flex items-center justify-center text-[var(--text-main)] hover:border-[var(--accent-primary)] cursor-pointer"
                  >
                    <ZoomOut className="w-4 h-4" />
                  </button>

                  <input
                    type="range"
                    min={1}
                    max={3}
                    step={0.05}
                    value={zoom}
                    onChange={e => handleZoomChange(parseFloat(e.target.value))}
                    aria-label="Zoom level"
                    className="flex-1 accent-[var(--accent-primary)] cursor-pointer"
                  />

                  <button
                    type="button"
                    onClick={() => handleZoomChange(zoom + 0.15)}
                    aria-label="Zoom in"
                    className="min-w-[44px] min-h-[44px] rounded-xl bg-[var(--bg-card)] border border-[var(--accent-border)] flex items-center justify-center text-[var(--text-main)] hover:border-[var(--accent-primary)] cursor-pointer"
                  >
                    <ZoomIn className="w-4 h-4" />
                  </button>
                </div>

                <div className="flex items-center justify-center gap-2 flex-wrap">
                  <button
                    type="button"
                    onClick={handleRotate}
                    className="min-h-[40px] px-3 py-2 rounded-xl bg-[var(--bg-card)] border border-[var(--accent-border)] hover:border-[var(--accent-primary)] text-xs font-semibold text-[var(--text-main)] flex items-center gap-1.5 cursor-pointer"
                  >
                    <RotateCw className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                    <span>Rotate 90°</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setFlipH(prev => !prev)}
                    className={`min-h-[40px] px-3 py-2 rounded-xl border text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors ${
                      flipH
                        ? 'bg-[var(--accent-surface)] border-[var(--accent-primary)] text-[var(--accent-primary)]'
                        : 'bg-[var(--bg-card)] border-[var(--accent-border)] hover:border-[var(--accent-primary)] text-[var(--text-main)]'
                    }`}
                  >
                    <FlipHorizontal2 className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                    <span>Flip</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleReset}
                    className="min-h-[40px] px-3 py-2 rounded-xl bg-[var(--bg-card)] border border-[var(--accent-border)] hover:border-[var(--accent-primary)] text-xs font-semibold text-[var(--text-muted)] hover:text-[var(--text-main)] flex items-center gap-1.5 cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Reset</span>
                  </button>
                </div>
              </div>
            </>
          )}
        </div>

        <div className="px-4 py-3.5 pb-[max(0.9rem,env(safe-area-inset-bottom))] border-t border-neutral-200 dark:border-white/5 bg-[var(--bg-card)] flex items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={onCancel}
            className="flex-1 min-h-[44px] py-2.5 rounded-xl border border-[var(--accent-border)] text-xs font-semibold text-[var(--text-main)] hover:bg-neutral-200/40 dark:hover:bg-white/5 cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!imgEl || Boolean(loadError)}
            onClick={handleApplyCrop}
            className="flex-1 min-h-[44px] py-2.5 rounded-xl gold-button-accent text-xs font-bold text-black flex items-center justify-center gap-1.5 disabled:opacity-50 cursor-pointer"
          >
            <Check className="w-4 h-4 stroke-[2.5]" />
            <span>{confirmLabel}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
