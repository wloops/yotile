import type { AvatarImage } from "./client";
import { mountPlushBot } from "./vendor/plush-engine.mjs";
import {
  resolvePlushShape,
  seededPhase,
  resolvePlushExpression,
  resolveAvatarAppearance,
  resolveStickerScene,
  type AvatarAppearance,
} from "./avatarAppearance";
import { pickLocale } from "./i18n";

function plushAssetBase(): string {
  if (typeof document === "undefined") return "/yotile-plush/";
  try {
    return new URL("yotile-plush/", document.baseURI).href;
  } catch {
    return "/yotile-plush/";
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function urlToDataUrl(url: string): Promise<string> {
  if (url.startsWith("data:")) return url;
  const response = await fetch(url);
  const blob = await response.blob();
  const buffer = await blob.arrayBuffer();
  return `data:${blob.type || "image/webp"};base64,${bytesToBase64(new Uint8Array(buffer))}`;
}

function emojiAvatarSvg(emoji: string, color: string): AvatarImage {
  const safeColor = /^#[0-9a-f]{6}$/i.test(color) ? color : "#6366f1";
  const escaped = emoji
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256">` +
    `<rect x="8" y="8" width="240" height="240" rx="56" fill="${safeColor}" fill-opacity="0.18" stroke="${safeColor}" stroke-opacity="0.28" stroke-width="6"/>` +
    `<text x="128" y="138" text-anchor="middle" dominant-baseline="central" font-size="128" font-family="Apple Color Emoji, Segoe UI Emoji, Noto Color Emoji, sans-serif">${escaped}</text>` +
    `</svg>`;
  return {
    mime: "image/svg+xml",
    data: bytesToBase64(new TextEncoder().encode(svg)),
  };
}

export async function exportBotAvatar({
  icon,
  color,
  seed,
  appearance,
}: {
  icon: string;
  color: string;
  seed: string;
  appearance?: AvatarAppearance | undefined;
}): Promise<AvatarImage | undefined> {
  if (typeof document === "undefined") return undefined;
  const shape = resolvePlushShape(icon, seed);
  if (!shape) return emojiAvatarSvg(icon.trim() || "🤖", color);

  const safeColor = /^#[0-9a-f]{6}$/i.test(color) ? color : "#d64550";
  const options = resolveAvatarAppearance(appearance);
  if (options.material === "sticker") {
    try {
      const { drawStickerPoster } = await import("./stickerRendering");
      const poster = drawStickerPoster(
        document,
        resolveStickerScene(shape, safeColor, options),
        224,
        256,
      );
      const data = poster?.toDataURL("image/png").split(",")[1];
      if (data) return { mime: "image/png", data };
    } catch {
      // Use the same plush fallback as the editor if the renderer cannot load.
    }
  }
  const host = document.createElement("div");
  host.style.cssText =
    "position:fixed;left:-9999px;top:-9999px;width:256px;height:256px;pointer-events:none;opacity:0;";
  document.body.appendChild(host);

  let handle: { dispose: () => void } | null = null;
  try {
    handle = mountPlushBot(host, {
      shape,
      color: safeColor,
      state: "idle",
      expression: resolvePlushExpression(options.expression, seed),
      transition: "cut",
      size: 224,
      eyeScale: 1.08,
      paused: true,
      follow: false,
      fps: 12,
      initialPhase: seededPhase(seed),
      assetBase: plushAssetBase(),
    });

    // Wait briefly for FE() to finish tinting the felt body WebP into a blob/data URL.
    let svg: SVGSVGElement | null = null;
    const deadline = performance.now() + 800;
    while (performance.now() < deadline) {
      svg = host.querySelector("svg");
      const imgs = svg ? [...svg.querySelectorAll("image")] : [];
      const ready = imgs.some((node) => {
        const href = node.getAttribute("href") ?? node.getAttribute("xlink:href") ?? "";
        return href.startsWith("blob:") || href.startsWith("data:");
      });
      if (svg && ready) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (!svg) return undefined;

    const clone = svg.cloneNode(true) as SVGSVGElement;
    clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    clone.setAttribute("xmlns:xlink", "http://www.w3.org/1999/xlink");
    clone.setAttribute("width", "256");
    clone.setAttribute("height", "256");

    const imageNodes = [...clone.querySelectorAll("image")];
    await Promise.all(
      imageNodes.map(async (node) => {
        const href = node.getAttribute("href") ?? node.getAttribute("xlink:href");
        if (!href || href.startsWith("data:")) return;
        const resolved = href.startsWith("blob:") ? href : new URL(href, document.baseURI).href;
        const inlined = await urlToDataUrl(resolved);
        node.setAttribute("href", inlined);
        node.removeAttribute("xlink:href");
      }),
    );

    const xml = new XMLSerializer().serializeToString(clone);
    const svgDataUrl = `data:image/svg+xml;base64,${bytesToBase64(new TextEncoder().encode(xml))}`;
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error(pickLocale("SVG rendering failed", "SVG 渲染失败")));
      el.src = svgDataUrl;
    });

    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = 256;
    const ctx = canvas.getContext("2d");
    if (!ctx) return undefined;
    ctx.drawImage(img, 0, 0, 256, 256);
    const pngDataUrl = canvas.toDataURL("image/png");
    const base64 = pngDataUrl.replace(/^data:image\/png;base64,/, "");
    return base64 ? { mime: "image/png", data: base64 } : undefined;
  } catch {
    return undefined;
  } finally {
    handle?.dispose();
    host.remove();
  }
}
