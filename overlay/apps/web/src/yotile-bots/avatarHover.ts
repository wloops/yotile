import type { PlushLook } from "./vendor/plush-engine.mjs";

const HOVER_GROUP =
  "[data-avatar-hover], button, a, [role='button'], [role='link'], [role='menuitem']";

export interface AvatarPoint {
  readonly x: number;
  readonly y: number;
}

export function avatarHoverTarget(avatar: HTMLElement) {
  const group =
    avatar.closest<HTMLElement>("[data-avatar-hover]") ??
    avatar.closest<HTMLElement>(`${HOVER_GROUP}, [tabindex]`);
  return group?.matches(HOVER_GROUP) ? group : avatar;
}

export function avatarPointerAim(
  { left, top, width, height }: Pick<DOMRect, "left" | "top" | "width" | "height">,
  clientX: number,
  clientY: number,
): AvatarPoint | undefined {
  if (!width || !height) return;
  // Look from the avatar, not the center of its hit target. Soft-limit distant pointers.
  return {
    x: Math.tanh(3 * ((clientX - left) / width - 0.5)),
    y: Math.tanh(3 * ((clientY - top) / height - 0.5)),
  };
}

export function watchAvatarHover(
  avatar: HTMLElement,
  {
    point,
    focus,
    stop,
  }: {
    point: (aim: AvatarPoint) => void;
    focus: () => void;
    stop: () => void;
  },
) {
  const target = avatarHoverTarget(avatar);
  const listeners = new AbortController();
  const { signal } = listeners;
  const win = avatar.ownerDocument.defaultView;
  function deactivate() {
    win?.removeEventListener("blur", deactivate);
    stop();
  }
  const isHoverPointer = (event: PointerEvent) => event.pointerType !== "touch" && event.isPrimary;
  const move = (event: PointerEvent) => {
    if (!isHoverPointer(event)) return;
    const aim = avatarPointerAim(avatar.getBoundingClientRect(), event.clientX, event.clientY);
    if (aim) {
      win?.addEventListener("blur", deactivate, { once: true });
      point(aim);
    }
  };
  const leave = (event: PointerEvent) => {
    if (isHoverPointer(event)) deactivate();
  };
  target.addEventListener("pointerenter", move, { signal });
  target.addEventListener("pointermove", move, { signal });
  target.addEventListener("pointerleave", leave, { signal });
  target.addEventListener("pointercancel", leave, { signal });
  target.addEventListener(
    "focusin",
    (event) => {
      if (event.target instanceof Element && event.target.matches(":focus-visible")) {
        win?.addEventListener("blur", deactivate, { once: true });
        focus();
      }
    },
    { signal },
  );
  target.addEventListener(
    "focusout",
    (event) => {
      if (!(event.relatedTarget instanceof Node) || !target.contains(event.relatedTarget))
        deactivate();
    },
    { signal },
  );
  return () => {
    listeners.abort();
    deactivate();
  };
}

// Blend over the existing Bloub clock; this neither starts another loop nor disables blinking.
export function createPointerLook() {
  let target: AvatarPoint | null = null;
  let x = 0;
  let y = 0;
  let weight = 0;
  let previous: number | undefined;
  return {
    set(aim: AvatarPoint | null) {
      target = aim;
      if (!aim) {
        x = y = weight = 0;
        previous = undefined;
      }
    },
    sample(rest: PlushLook, time: number): PlushLook {
      if (!target) return rest;
      const t = 1 - Math.exp(-18 * Math.max(0, time - (previous ?? time)));
      previous = time;
      x += (target.x - x) * t;
      y += (target.y - y) * t;
      weight += (1 - weight) * t;
      return {
        ...rest,
        yaw: rest.yaw + (28 * x - rest.yaw) * weight,
        pitch: rest.pitch + (10 - 25 * y - rest.pitch) * weight,
        mix: rest.mix + (1 - rest.mix) * weight,
        wander: rest.wander * (1 - weight),
      };
    },
  };
}
