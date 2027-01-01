# PM-025: Small plush avatars need local aim, not Bloub’s global follow

The sidebar’s 32 px Bot card and the chat header’s 20 px Bot name button share the sticker hit-target rules and normalize pointer coordinates against the avatar itself. Bloub’s plush `follow` uses the whole viewport and a global pointer listener; do not enable it for these two surfaces. The vendored plush adapter instead layers a local aim over the existing gaze script. Its eye projection, random entry expressions, blinking, texture and pause behavior stay in the plush renderer.

Pass the active thread’s status to the header for either material. Entering work, approval, input or reduced motion removes the local pointer handlers and clears aim; leaving or unmounting does the same. Static candidates do not opt in. The smoke test checks interpolation and reset; the Chromium navigation tests check the rendered SVG eye positions and sticker pixels on both real hit targets.

If regenerating the plush bundle, keep the two `pointerLook` passthroughs: the entry’s getter exposes it to `PlushBot`, and its inner `gaze` getter must wrap the existing `run(time)` result as `pointerLook(run(time), time)` only when supplied. Do not replace the built-in state gaze.
