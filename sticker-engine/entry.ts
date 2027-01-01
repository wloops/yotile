// Local adapter for the sticker finish in Bloub Core v3.0.1. See README.md here.
import { createEngine } from "bloub-core/animation/engine.ts";
import { resolveColor } from "bloub-core/catalog/colors.ts";
import {
  expressionView,
  findExpression,
  type ExpressionId,
  type View,
} from "bloub-core/catalog/expressions.ts";
import { defineShape, findShape, type ShapeId } from "bloub-core/catalog/shapes.ts";
import { createSticker } from "bloub-core/materials/sticker/index.ts";
import { lookToward } from "bloub-core/states/gaze.ts";
import { resolveState } from "bloub-core/states/index.ts";
import { createRenderer } from "bloub-core/webgl/renderer.ts";

export interface StickerScene {
  shape: ShapeId | "soft-square";
  color: `#${string}`;
  expression: ExpressionId;
  view: View;
  state: "idle" | "work" | "listen";
}

export interface StickerGaze {
  x: number;
  y: number;
}

let softSquare: ReturnType<typeof defineShape> | undefined;

export function createStickerPose(scene: StickerScene) {
  const face = expressionView(findExpression(scene.expression)!, scene.view);
  const shape =
    scene.shape === "soft-square"
      ? (softSquare ??= defineShape({
          radius: (angle) => 0.84 / (Math.cos(angle) ** 8 + Math.sin(angle) ** 8) ** (1 / 8),
        }))
      : findShape(scene.shape)!;
  const color = resolveColor(scene.color, "light")!;
  const engine = createEngine({ state: scene.state, shape, face });
  const poster = resolveState(scene.state).posterFor(face);
  return {
    color,
    sample(elapsed: number, size: number, gaze?: StickerGaze) {
      // Change the projected eyes only; don't use the player's optional body lean.
      engine.setLook(gaze && lookToward(gaze.x, gaze.y, 1));
      return engine.sample(poster + elapsed, size);
    },
  };
}

export function createStickerSurface(gl: WebGL2RenderingContext) {
  const renderer = createRenderer(gl);
  const binding = {
    create: createSticker,
    owner: {},
    settings: { type: "sticker" } as const,
    contact: null,
    onCleanupError: () => {},
  };
  return {
    draw(
      pose: ReturnType<typeof createStickerPose>,
      elapsed: number,
      size: number,
      gaze?: StickerGaze,
    ) {
      renderer.draw(pose.sample(elapsed, size, gaze), pose.color, {
        ...binding,
        clock: elapsed,
        size,
        still: elapsed === 0,
      });
    },
    dispose: renderer.dispose,
  };
}
