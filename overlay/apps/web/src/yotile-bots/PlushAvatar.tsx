import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { cn } from "~/lib/utils";
import { avatarHoverTarget, createPointerLook, watchAvatarHover } from "./avatarHover";
import {
  mountPlushBot,
  type PlushMountHandle,
  type PlushMountProps,
  type PlushShapeId,
  type PlushState,
} from "./vendor/plush-engine.mjs";

import {
  resolvePlushExpression,
  seededPhase,
  type AvatarExpression,
  type PlushExpressionId,
} from "./avatarAppearance";

interface HoverFace {
  readonly state: PlushState;
  readonly expression: PlushExpressionId | null;
}

const HOVER_WINK: HoverFace = { state: "wink", expression: null };
const HOVER_FACES: readonly HoverFace[] = [
  HOVER_WINK,
  { state: "idle", expression: "surpris" },
  { state: "idle", expression: "excite" },
  { state: "idle", expression: "attentif" },
  { state: "idle", expression: "curieux" },
];

const AVATAR_FPS = 80;
const BACKGROUND_AVATAR_FPS = 30;

function randomHoverFace(previous: HoverFace | null, resting: PlushExpressionId): HoverFace {
  const choices = HOVER_FACES.filter((face) => face !== previous && face.expression !== resting);
  return choices[Math.floor(Math.random() * choices.length)] ?? HOVER_WINK;
}

function moodExpressionForState(state: PlushState): PlushExpressionId | null {
  if (state === "thinking") return "attentif";
  if (state === "notify") return "curieux";
  return null;
}

function plushAssetBase(): string {
  if (typeof document === "undefined") return "/yotile-plush/";
  try {
    return new URL("yotile-plush/", document.baseURI).href;
  } catch {
    return "/yotile-plush/";
  }
}

function readReducedMotion(): boolean {
  if (typeof window === "undefined") return false;
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

export function PlushCharacter({
  shape,
  color,
  seed = "yotile-bot",
  size,
  state = "idle",
  expression = "auto",
  animate = "hover",
  follow = false,
  gazeOnHover = false,
  transition = "cut",
  className,
}: {
  readonly shape: PlushShapeId;
  readonly color: string;
  readonly seed?: string;
  readonly size: number;
  readonly state?: PlushState;
  readonly expression?: AvatarExpression;
  readonly animate?: "always" | "hover" | "never";
  readonly follow?: boolean;
  readonly gazeOnHover?: boolean;
  readonly transition?: "flip" | "pop" | "warp" | "dissolve" | "cut";
  readonly className?: string;
}) {
  const mountRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<PlushMountHandle | null>(null);
  const [interacting, setInteracting] = useState(false);
  const [hoverFace, setHoverFace] = useState<HoverFace | null>(null);
  const [reducedMotion, setReducedMotion] = useState(readReducedMotion);

  const safeColor = /^#[0-9a-f]{6}$/i.test(color) ? color : "#d64550";
  const restingExpression = resolvePlushExpression(expression, seed);
  const restingRef = useRef(restingExpression);
  restingRef.current = restingExpression;
  const interactingRef = useRef(false);
  const [pointer] = useState(createPointerLook);

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setReducedMotion(media.matches);
    sync();
    media.addEventListener?.("change", sync);
    return () => media.removeEventListener?.("change", sync);
  }, []);

  const trackGaze = gazeOnHover && state === "idle" && !reducedMotion && animate !== "never";
  useLayoutEffect(() => {
    const el = mountRef.current;
    if (!el || animate === "never" || (gazeOnHover && !trackGaze)) return;

    const startInteraction = () => {
      if (interactingRef.current) return;
      setHoverFace((prev) => randomHoverFace(prev, restingRef.current));
      interactingRef.current = true;
      setInteracting(true);
    };
    const stopInteraction = () => {
      if (!interactingRef.current) return;
      interactingRef.current = false;
      setInteracting(false);
    };
    if (trackGaze) {
      return watchAvatarHover(el, {
        point: (aim) => {
          pointer.set(aim);
          startInteraction();
        },
        focus: startInteraction,
        stop: () => {
          pointer.set(null);
          stopInteraction();
        },
      });
    }

    // Keep the legacy expression-only hover for locations that did not opt in.
    const interactionTarget = avatarHoverTarget(el);
    const startFocusInteraction = (event: FocusEvent) => {
      if (event.target instanceof Element && event.target.matches(":focus-visible")) {
        startInteraction();
      }
    };
    const stopFocusInteraction = (event: FocusEvent) => {
      if (
        !(event.relatedTarget instanceof Node) ||
        !interactionTarget.contains(event.relatedTarget)
      ) {
        stopInteraction();
      }
    };

    interactionTarget.addEventListener("pointerenter", startInteraction);
    interactionTarget.addEventListener("pointerleave", stopInteraction);
    interactionTarget.addEventListener("focusin", startFocusInteraction);
    interactionTarget.addEventListener("focusout", stopFocusInteraction);
    return () => {
      interactionTarget.removeEventListener("pointerenter", startInteraction);
      interactionTarget.removeEventListener("pointerleave", stopInteraction);
      interactionTarget.removeEventListener("focusin", startFocusInteraction);
      interactionTarget.removeEventListener("focusout", stopFocusInteraction);
      stopInteraction();
    };
  }, [animate, gazeOnHover, trackGaze, pointer]);

  const isBusyState =
    state === "thinking" || state === "notify" || state === "wink" || state === "wide";
  const showHoverFace = interacting && !reducedMotion && state === "idle" && animate !== "never";
  const activeHover = showHoverFace ? hoverFace : null;
  const effectiveState = activeHover?.state ?? state;
  const effectiveExpression =
    moodExpressionForState(state) ?? activeHover?.expression ?? restingExpression;
  const isFollowing = follow && !gazeOnHover && !reducedMotion && animate !== "never";
  const isRunning =
    !reducedMotion &&
    animate !== "never" &&
    (animate === "always" || isBusyState || interacting || isFollowing);
  const fps =
    isBusyState && !interacting && !isFollowing && animate !== "always"
      ? BACKGROUND_AVATAR_FPS
      : AVATAR_FPS;
  const eyeScale = size <= 44 ? 1.18 : 1.05;
  const initialPhase = seededPhase(seed);

  const mountProps: PlushMountProps = {
    shape,
    color: safeColor,
    state: effectiveState,
    expression: effectiveExpression,
    transition,
    size,
    eyeScale,
    paused: !isRunning,
    follow: isFollowing,
    pointerLook: trackGaze && interacting ? pointer.sample : undefined,
    fps,
    initialPhase,
    assetBase: plushAssetBase(),
  };

  const lastKeyRef = useRef("");
  const propKey = [
    shape,
    safeColor,
    effectiveState,
    effectiveExpression,
    transition,
    size,
    eyeScale,
    isRunning,
    isFollowing,
    trackGaze && interacting,
    fps,
    initialPhase,
  ].join("|");

  useLayoutEffect(() => {
    const el = mountRef.current;
    if (!el) return;
    lastKeyRef.current = propKey;
    const handle = mountPlushBot(el, mountProps);
    handleRef.current = handle;
    return () => {
      handle.dispose();
      handleRef.current = null;
    };
    // Mount once per container; subsequent updates flow reactively via handle.update().
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useLayoutEffect(() => {
    if (!handleRef.current || lastKeyRef.current === propKey) return;
    lastKeyRef.current = propKey;
    handleRef.current.update(mountProps);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [propKey]);

  return (
    <div
      ref={mountRef}
      data-plush-state={effectiveState}
      data-plush-expression={effectiveExpression}
      aria-hidden="true"
      className={cn(
        "relative inline-flex shrink-0 select-none items-center justify-center",
        className,
      )}
      style={{ width: size, height: size }}
    />
  );
}
