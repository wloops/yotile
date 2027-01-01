import { createSignal } from "solid-js";
import { createComponent, render } from "@solidjs/web";
import { PlushBot, type PlushState, type PlushShapeId, type PlushCharacterId } from "@norbert_bodziony/bloub/plush";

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

export function mountPlushBot(
  container: HTMLElement,
  initial: PlushMountProps,
): PlushMountHandle {
  const [props, setProps] = createSignal<PlushMountProps>(initial);

  const host = document.createElement("div");
  host.style.position = "relative";
  host.style.overflow = "visible";
  host.style.display = "inline-block";

  const scaler = document.createElement("div");
  scaler.style.width = "100px";
  scaler.style.height = "100px";
  scaler.style.position = "absolute";
  scaler.style.top = "50%";
  scaler.style.left = "50%";
  scaler.style.transformOrigin = "center center";
  scaler.style.display = "flex";
  scaler.style.alignItems = "center";
  scaler.style.justifyContent = "center";

  const applySize = (size: number) => {
    host.style.width = `${size}px`;
    host.style.height = `${size}px`;
    scaler.style.transform = `translate(-50%, -50%) scale(${(size * 1.1) / 100})`;
  };
  applySize(initial.size);

  host.appendChild(scaler);
  container.appendChild(host);

  const disposeRender = render(
    () =>
      createComponent<Parameters<typeof PlushBot>[0] & {
        pointerLook?: PlushMountProps["pointerLook"];
      }>(PlushBot, {
        size: 100,
        get character() {
          return props().character;
        },
        get shape() {
          return props().shape;
        },
        get color() {
          return props().color;
        },
        get state() {
          return props().state ?? "idle";
        },
        get expression() {
          return props().expression as never;
        },
        get transition() {
          return props().transition ?? "cut";
        },
        get eyeScale() {
          return props().eyeScale ?? 1.12;
        },
        get paused() {
          return props().paused ?? false;
        },
        get follow() {
          return props().follow ?? false;
        },
        // The bundled PlushBot passes this through to its existing state gaze script.
        get pointerLook() {
          return props().pointerLook;
        },
        get fps() {
          return props().fps ?? 30;
        },
        get initialPhase() {
          return props().initialPhase ?? 0;
        },
        get assetBase() {
          return props().assetBase;
        },
        autoPause: true,
        ariaLabel: "",
        style: "width:100px;height:100px;display:block;overflow:visible;",
      }),
    scaler,
  );

  return {
    update(next: PlushMountProps) {
      applySize(next.size);
      setProps(next);
    },
    dispose() {
      disposeRender();
      host.remove();
    },
  };
}
