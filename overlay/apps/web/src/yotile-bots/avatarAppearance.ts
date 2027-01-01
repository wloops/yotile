import type { PlushShapeId } from "./vendor/plush-engine.mjs";
import type { StickerScene } from "./vendor/bloub-sticker.mjs";
import { pickLocale } from "./localeText.ts";

export type { PlushShapeId };

interface PlushShapeMeta {
  readonly id: PlushShapeId;
  readonly label: string;
}

export const PLUSH_SHAPES = [
  {
    id: "cercle",
    get label() {
      return pickLocale("Sphere", "圆球");
    },
  },
  {
    id: "hexagone",
    get label() {
      return pickLocale("Hexagon", "六边");
    },
  },
  {
    id: "galet",
    get label() {
      return pickLocale("Pebble", "鹅卵石");
    },
  },
  {
    id: "triangle",
    get label() {
      return pickLocale("Triangle", "小三角");
    },
  },
  {
    id: "squircle",
    get label() {
      return pickLocale("Squircle", "方圆");
    },
  },
  {
    id: "nuage",
    get label() {
      return pickLocale("Cloud", "云朵");
    },
  },
  {
    id: "capsule",
    get label() {
      return pickLocale("Capsule", "胶囊");
    },
  },
  {
    id: "fantome",
    get label() {
      return pickLocale("Ghost", "小幽灵");
    },
  },
  {
    id: "pentagone",
    get label() {
      return pickLocale("Pentagon", "五边");
    },
  },
  {
    id: "carre",
    get label() {
      return pickLocale("Soft square", "软方块");
    },
  },
] as const satisfies readonly PlushShapeMeta[];

type AvatarShape = (typeof PLUSH_SHAPES)[number]["id"];

const PLUSH_EXPRESSIONS = [
  "neutre",
  "attentif",
  "heureux",
  "curieux",
  "fier",
  "excite",
  "surpris",
  "timide",
] as const;

export type PlushExpressionId = (typeof PLUSH_EXPRESSIONS)[number];

const SHAPE_SET = new Set<string>(PLUSH_SHAPES.map((s) => s.id));
const PLUSH_PREFIX = "plush:";

export function plushIconValue(shape: PlushShapeId): string {
  return PLUSH_PREFIX + shape;
}

function stableHash(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash);
}

function seededPlushShape(seed: string): AvatarShape {
  return PLUSH_SHAPES[stableHash(`${seed}:shape`) % PLUSH_SHAPES.length]!.id;
}

function seededPlushExpression(seed: string): PlushExpressionId {
  return PLUSH_EXPRESSIONS[stableHash(`${seed}:expr`) % PLUSH_EXPRESSIONS.length]!;
}

export function seededPhase(seed: string): number {
  return (stableHash(`${seed}:phase`) % 1000) / 1000;
}

/**
 * Resolves a Bot's icon into a plush shape id when using plush mode or default ("🤖"/empty).
 * Returns null only when the user explicitly chose a custom non-default emoji.
 */
export function resolvePlushShape(icon: string | undefined, seed: string): AvatarShape | null {
  const trimmed = (icon ?? "").trim();
  if (!trimmed || trimmed === "🤖") {
    return seededPlushShape(seed);
  }
  if (trimmed.startsWith(PLUSH_PREFIX)) {
    const id = trimmed.slice(PLUSH_PREFIX.length);
    return (SHAPE_SET.has(id) ? id : "cercle") as AvatarShape;
  }
  return null;
}

export const AVATAR_EXPRESSIONS = {
  get auto() {
    return pickLocale("Auto", "自动");
  },
  get natural() {
    return pickLocale("Neutral", "自然");
  },
  get focus() {
    return pickLocale("Focused", "专注");
  },
  get smile() {
    return pickLocale("Happy", "开心");
  },
  get curious() {
    return pickLocale("Curious", "好奇");
  },
} as const;

export const STICKER_VIEWS = {
  get auto() {
    return pickLocale("Auto", "自动");
  },
  get center() {
    return pickLocale("Straight ahead", "正视");
  },
  get up() {
    return pickLocale("Upper right", "右上");
  },
  get side() {
    return pickLocale("Left", "左侧");
  },
} as const;

export type AvatarExpression = keyof typeof AVATAR_EXPRESSIONS;
export type StickerView = keyof typeof STICKER_VIEWS;

export interface AvatarAppearance {
  material?: "plush" | "sticker";
  expression?: AvatarExpression;
  view?: StickerView;
}

export function resolveAvatarAppearance(
  value?: AvatarAppearance | null,
): Required<AvatarAppearance> {
  return {
    material: value?.material === "sticker" ? "sticker" : "plush",
    expression:
      value?.expression && Object.hasOwn(AVATAR_EXPRESSIONS, value.expression)
        ? value.expression
        : "auto",
    view: value?.view && Object.hasOwn(STICKER_VIEWS, value.view) ? value.view : "auto",
  };
}

export function avatarAppearanceForSave(value: AvatarAppearance): AvatarAppearance | null {
  const { material, expression, view } = resolveAvatarAppearance(value);
  const appearance: AvatarAppearance = {
    ...(material === "sticker" ? { material } : {}),
    ...(expression !== "auto" ? { expression } : {}),
    ...(material === "sticker" && view !== "auto" ? { view } : {}),
  };
  return Object.keys(appearance).length ? appearance : null;
}

const PLUSH_FACES = {
  natural: "neutre",
  focus: "attentif",
  smile: "heureux",
  curious: "curieux",
} as const;

export function resolvePlushExpression(
  expression: AvatarExpression,
  seed: string,
): PlushExpressionId {
  return expression === "auto" ? seededPlushExpression(seed) : PLUSH_FACES[expression];
}

const STICKER_SHAPES: Record<AvatarShape, StickerScene["shape"]> = {
  cercle: "circle",
  hexagone: "hexagon",
  galet: "pebble",
  triangle: "triangle",
  squircle: "squircle",
  nuage: "cloud",
  capsule: "capsule",
  fantome: "ghost",
  pentagone: "pentagon",
  carre: "soft-square",
};

export function resolveStickerMotion(state: StickerScene["state"], size: number, animate: boolean) {
  if (!animate) return "still";
  if (state === "idle") return "hover";
  return size >= 48 ? "status" : "still";
}

export function resolveStickerScene(
  shape: AvatarShape,
  color: string,
  appearance: Required<AvatarAppearance>,
  state: "idle" | "thinking" | "notify" = "idle",
): StickerScene {
  return {
    shape: STICKER_SHAPES[shape],
    color: /^#[0-9a-f]{6}$/i.test(color) ? (color.toLowerCase() as `#${string}`) : "#d64550",
    state: state === "thinking" ? "work" : state === "notify" ? "listen" : "idle",
    expression:
      state === "thinking"
        ? "focus"
        : state === "notify"
          ? "curious"
          : appearance.expression === "auto"
            ? "natural"
            : appearance.expression,
    view: state === "idle" ? appearance.view : "auto",
  };
}
