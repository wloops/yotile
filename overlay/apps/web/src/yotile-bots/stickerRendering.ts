import { watchAvatarHover, type AvatarPoint } from "./avatarHover";
import {
  createStickerPose,
  createStickerSurface,
  type StickerGaze,
  type StickerPose,
  type StickerScene,
} from "./vendor/bloub-sticker.mjs";

const POSTER_LIMIT = 96;
const surfaces = new WeakMap<Document, ReturnType<typeof sharedStickerSurface>>();

function sharedStickerSurface(doc: Document) {
  // The source canvas is never mounted. Even a browser without OffscreenCanvas only needs one GL context.
  const source = doc.createElement("canvas");
  const gl = source.getContext("webgl2", {
    alpha: true,
    premultipliedAlpha: true,
    depth: false,
    stencil: false,
    antialias: false,
    preserveDrawingBuffer: true,
  });
  const surface = gl && createStickerSurface(gl);
  const posters = new Map<string, HTMLCanvasElement>();
  let failed = false;
  source.addEventListener("webglcontextlost", () => {
    failed = true;
    posters.clear();
  });

  function draw(
    pose: StickerPose,
    elapsed: number,
    size: number,
    pixels: number,
    gaze?: StickerGaze,
  ) {
    if (!surface || !gl || failed || gl.isContextLost()) return null;
    if (source.width !== pixels) source.width = pixels;
    if (source.height !== pixels) source.height = pixels;
    try {
      surface.draw(pose, elapsed, size, gaze);
      return gl.isContextLost() ? null : source;
    } catch {
      failed = true;
      surface.dispose();
      return null;
    }
  }

  function poster(scene: StickerScene, size: number, pixels: number) {
    const key = [
      scene.shape,
      scene.color,
      scene.expression,
      scene.view,
      scene.state,
      size,
      pixels,
    ].join("/");
    const cached = posters.get(key);
    if (cached) return cached;
    const frame = draw(createStickerPose(scene), 0, size, pixels);
    if (!frame) return null;
    const output = doc.createElement("canvas");
    output.width = output.height = pixels;
    const ctx = output.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(frame, 0, 0);
    if (posters.size === POSTER_LIMIT) posters.delete(posters.keys().next().value!);
    posters.set(key, output);
    return output;
  }

  return { draw, poster };
}

function getStickerSurface(doc: Document) {
  if (!surfaces.has(doc)) {
    // Some platforms throw instead of returning null for an unavailable graphics context.
    try {
      surfaces.set(doc, sharedStickerSurface(doc));
    } catch {
      surfaces.set(doc, { draw: () => null, poster: () => null });
    }
  }
  return surfaces.get(doc)!;
}

export function drawStickerPoster(
  doc: Document,
  scene: StickerScene,
  size: number,
  pixels: number,
) {
  return getStickerSurface(doc).poster(scene, size, pixels);
}

const CENTER: StickerGaze = { x: 0, y: 0 };
const GAZE_EPSILON = 0.005;

function trackSticker(
  canvas: HTMLCanvasElement,
  scene: StickerScene,
  paint: (pose?: StickerPose, gaze?: StickerGaze) => boolean,
) {
  const win = canvas.ownerDocument.defaultView!;
  let pose: StickerPose | undefined;
  let active = false;
  let frame = 0;
  let time = 0;
  let current = CENTER;
  let goal = CENTER;

  function start() {
    if (active) return;
    active = true;
    // Surprise's open eyes contrast with all four user-selectable resting expressions.
    pose ??= createStickerPose({ ...scene, expression: "surprise", view: "center" });
    paint(pose, CENTER);
  }

  function stop() {
    if (!active) return;
    win.cancelAnimationFrame(frame);
    frame = 0;
    current = goal = CENTER;
    active = false;
    paint();
  }

  function tick(now: number) {
    const t = 1 - Math.exp(-0.018 * Math.max(0, now - time));
    time = now;
    frame = 0;
    const x = current.x + (goal.x - current.x) * t;
    const y = current.y + (goal.y - current.y) * t;
    const settled = Math.max(Math.abs(goal.x - x), Math.abs(goal.y - y)) <= GAZE_EPSILON;
    current = settled ? goal : { x, y };
    if (paint(pose, current) && !settled) frame = win.requestAnimationFrame(tick);
  }

  function point(aim: AvatarPoint) {
    start();
    goal = aim;
    if (
      frame ||
      Math.max(Math.abs(goal.x - current.x), Math.abs(goal.y - current.y)) <= GAZE_EPSILON
    )
      return;
    time = win.performance.now();
    frame = win.requestAnimationFrame(tick);
  }

  return watchAvatarHover(canvas, { point, focus: start, stop });
}

export function paintSticker(
  canvas: HTMLCanvasElement,
  scene: StickerScene,
  size: number,
  motion: "still" | "hover" | "status",
  onFailure: () => void,
) {
  const doc = canvas.ownerDocument;
  const win = doc.defaultView!;
  const pixels = Math.round(size * Math.min(2, win.devicePixelRatio || 1));
  const ctx = canvas.getContext("2d");
  const surface = getStickerSurface(doc);
  const poster = surface.poster(scene, size, pixels);
  if (!ctx || !poster) {
    onFailure();
    return;
  }
  const output = ctx;
  canvas.width = canvas.height = pixels;
  ctx.drawImage(poster, 0, 0);

  if (motion === "hover") {
    return trackSticker(canvas, scene, (pose, gaze) => {
      // Always sample the same instant. Only the eyes move, and only the resting poster is cached.
      const image = pose ? surface.draw(pose, 0, size, pixels, gaze) : poster;
      if (!image) {
        onFailure();
        return false;
      }
      output.clearRect(0, 0, pixels, pixels);
      output.drawImage(image, 0, 0);
      return true;
    });
  }
  if (motion !== "status" || !win.IntersectionObserver) return;
  const pose = createStickerPose(scene);
  let frame = 0;
  let elapsed = 0;
  let previous: number | undefined;
  let disposed = false;
  const observer = new win.IntersectionObserver(([entry]) => {
    if (disposed) return;
    win.cancelAnimationFrame(frame);
    previous = undefined;
    if (entry?.isIntersecting) frame = win.requestAnimationFrame(tick);
  });

  function tick(time: number) {
    if (disposed) return;
    if (previous === undefined || time - previous >= 1000 / 30) {
      elapsed += previous === undefined ? 0 : Math.min(time - previous, 100) / 1000;
      previous = time;
      const sampled = surface.draw(pose, elapsed, size, pixels);
      if (!sampled) {
        observer.disconnect();
        onFailure();
        return;
      }
      output.clearRect(0, 0, pixels, pixels);
      output.drawImage(sampled, 0, 0);
    }
    frame = win.requestAnimationFrame(tick);
  }

  observer.observe(canvas);
  return () => {
    disposed = true;
    observer.disconnect();
    win.cancelAnimationFrame(frame);
  };
}
