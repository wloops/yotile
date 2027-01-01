# PM-024: Sticker gaze must not become a pose cache or a render loop

This replaces the CSS tilt from PM-023 without changing its hit targets or status priority. Sample Bloub's idle poster at a fixed time and use its projected eyes, without player body lean. Normalize pointer coordinates relative to the avatar even when the surrounding card or button owns the hover. The sticker shader may still adjust its paper fold to clear the eyes.

Only the resting/status posters go in the bounded shared cache. Hover redraws through that same document's WebGL2 surface until the eyes settle, then stops. Exit, status changes and reduced motion cancel pending frames and restore the correct poster; a busy pose never inherits the outgoing gaze.

The navigation browser test checks eye pixels and restoration at 32 px and 20 px. The daemon smoke suite also checks the bundled engine's eye projection and unchanged body transform without a browser.
