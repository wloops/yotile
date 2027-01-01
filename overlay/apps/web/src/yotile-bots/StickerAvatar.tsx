import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { resolveStickerMotion } from "./avatarAppearance";
import type { StickerScene } from "./vendor/bloub-sticker.mjs";
import { pickLocale, useYotileLocale } from "./i18n";

export const STICKER_FALLBACK = () =>
  pickLocale(
    "WebGL2 stickers are unavailable on this device. Showing a plush avatar.",
    "当前设备无法渲染 WebGL2 贴纸，已显示毛绒头像。",
  );

export function StickerAvatar({
  scene,
  size,
  animate,
  fallback,
}: {
  scene: StickerScene;
  size: number;
  animate: boolean;
  fallback: ReactNode;
}) {
  useYotileLocale();
  const canvas = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);
  const { shape, color, expression, view, state } = scene;

  const motionMode = resolveStickerMotion(state, size, animate);

  useLayoutEffect(() => {
    const target = canvas.current;
    if (!target || failed) return;
    const motion = target.ownerDocument.defaultView!.matchMedia("(prefers-reduced-motion: reduce)");
    let disposed = false;
    let cleanup: (() => void) | undefined;
    let sync: (() => void) | undefined;
    void import("./stickerRendering")
      .then(({ paintSticker }) => {
        if (disposed) return;
        sync = () => {
          cleanup?.();
          cleanup = paintSticker(
            target,
            { shape, color, expression, view, state },
            size,
            motion.matches ? "still" : motionMode,
            () => setFailed(true),
          );
        };
        sync();
        if (motionMode !== "still") motion.addEventListener("change", sync);
      })
      .catch(() => {
        if (!disposed) setFailed(true);
      });
    return () => {
      disposed = true;
      cleanup?.();
      if (sync) motion.removeEventListener("change", sync);
    };
  }, [shape, color, expression, view, state, size, motionMode, failed]);

  if (failed) {
    return (
      <span title={STICKER_FALLBACK()} data-sticker-fallback="">
        {fallback}
      </span>
    );
  }
  return (
    <canvas
      ref={canvas}
      data-sticker-state={state}
      data-sticker-expression={expression}
      data-sticker-view={view}
      className="block"
      style={{ width: size, height: size }}
    />
  );
}
