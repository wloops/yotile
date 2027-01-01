# Bloub sticker adapter

The local bundle uses [Bloub Core v3.0.1](https://github.com/meowsora/bloub/tree/98df624d2a025f34b3e1e4e214df11dd5ccf6328) under MIT. `entry.ts` imports the sticker surface, frame sampler, and shared geometry directly; it does not include Bloub's flat, plush, or matrix renderers. No package install or network access is needed at runtime.

To rebuild, check out that revision of Bloub separately. From the Yotile Bots repository root, set `BLOUB` to the checkout path relative to the root (or an absolute path) and run with esbuild 0.28.2:

```sh
vendor=t3code/apps/web/src/yotile-bots/vendor
esbuild sticker-engine/entry.ts --bundle --minify --format=esm --target=es2022 \
  --alias:bloub-core="$BLOUB/packages/core/src" --legal-comments=none \
  --banner:js='/*! Bloub Core v3.0.1 (98df624d2a025f34b3e1e4e214df11dd5ccf6328) — MIT, Jérémy Perret and MeowSora. See yotile-plush/bloub-sticker.LICENSE. */' \
  --outfile="$vendor/bloub-sticker.mjs"
cp "$BLOUB/LICENSE" t3code/apps/web/public/yotile-plush/bloub-sticker.LICENSE
node export.mjs
```
