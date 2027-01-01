export type PlushState = "idle" | "wink" | "wide" | "thinking" | "notify" | "asleep" | "failed";
export type PlushCharacterId = "cloe" | "fred" | "malu" | "nexo" | "vita" | "yoshi";
export type PlushShapeId =
  | "cercle"
  | "galet"
  | "squircle"
  | "triangle"
  | "hexagone"
  | "nuage"
  | "capsule"
  | "fantome"
  | "pentagone"
  | "carre"
  | "losange"
  | "meduse"
  | "poulpe";

export interface PlushMountProps {
  readonly shape?: PlushShapeId | undefined;
  readonly character?: PlushCharacterId | undefined;
  readonly color?: string | undefined;
  readonly state?: PlushState | undefined;
  readonly expression?: string | undefined;
  readonly transition?: "flip" | "pop" | "warp" | "dissolve" | "cut" | undefined;
  readonly size: number;
  readonly eyeScale?: number | undefined;
  readonly paused?: boolean | undefined;
  readonly follow?: boolean | undefined;
  readonly pointerLook?: ((rest: PlushLook, time: number) => PlushLook) | undefined;
  readonly fps?: number | undefined;
  readonly initialPhase?: number | undefined;
  readonly assetBase: string;
}

export interface PlushLook {
  readonly yaw: number;
  readonly pitch: number;
  readonly mix: number;
  readonly spin: number;
  readonly wander: number;
  readonly blink?: number;
}

export interface PlushMountHandle {
  update(next: PlushMountProps): void;
  dispose(): void;
}

export declare function mountPlushBot(
  container: HTMLElement,
  initial: PlushMountProps,
): PlushMountHandle;
