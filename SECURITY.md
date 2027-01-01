# Security policy

## Report a vulnerability privately

Use [GitHub private vulnerability reporting](https://github.com/wloops/yotile/security/advisories/new). Include the affected Yotile commit, upstream Desktop version, platform, impact, and the smallest reproduction you can share. Redact credentials, private repository details, local paths, and Bot or project content. If private reporting is unavailable, ask a maintainer for a private channel before sharing details.

## Local and connected trust boundaries

- The companion daemon listens on loopback at `127.0.0.1:28426` by default. Local routes validate the `Host` header and allow known Desktop app origins plus HTTP(S) loopback origins. Fetch Metadata checks reject originless cross-site requests and `no-cors` writes. Keep the local API on loopback and avoid forwarding it through a general-purpose proxy.
- Some requests from native Desktop arrive without `Origin` or `Sec-Fetch-*` headers. Route-level authorization still applies. Device pairing and signed requests protect device-scoped operations. Bot bearer credentials grant Bot-scoped access where supported. The running daemon and trusted local processes share the operating-system user's trust boundary.
- Hub operation is opt-in. Expose only the documented `/hub/v1/*` surface through the configured HTTPS tunnel and provision device credentials only to trusted hosts. A Hub credential with snapshot access can read the authoritative data exposed to that device. Keep Hub and Tracker credentials, local bindings, and runtime files on their intended host. Keep Git snapshot repositories private when they contain Bot or project data. [Hub operations](docs/storage-v2.md)
