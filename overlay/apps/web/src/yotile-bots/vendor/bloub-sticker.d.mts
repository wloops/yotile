export interface StickerScene {
  shape:
    | "circle"
    | "triangle"
    | "squircle"
    | "soft-square"
    | "capsule"
    | "hexagon"
    | "pebble"
    | "cloud"
    | "ghost"
    | "pentagon";
  color: `#${string}`;
  expression: "natural" | "focus" | "smile" | "curious" | "surprise";
  view: "auto" | "center" | "up" | "side";
  state: "idle" | "work" | "listen";
}

export interface StickerGaze {
  x: number;
  y: number;
}

export interface StickerPose {
  sample(elapsed: number, size: number, gaze?: StickerGaze): unknown;
}

export function createStickerPose(scene: StickerScene): StickerPose;
export function createStickerSurface(gl: WebGL2RenderingContext): {
  draw(pose: StickerPose, elapsed: number, size: number, gaze?: StickerGaze): void;
  dispose(): void;
};
