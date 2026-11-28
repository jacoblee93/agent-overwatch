# Agent Overwatch relay

A Cloudflare Worker (with Durable Objects) that sends Apple push notifications for
self-hosted bridges. Only the app's publisher can hold its APNs key, so App Store
installs get push through this relay instead of every user needing a key.

How it works:

1. The watch registers its push token for a bridge: `POST /v1/push/handles {bridgeId, token, environment}` and gets back a pending `{handle}`.
2. The watch hands the handle to its bridge over their own encrypted connection.
3. The bridge claims it: `POST /v1/push/handles/:handle/claim`. Only claimed handles get pushes.
4. The bridge sends `POST /v1/push {handle, payload, collapseId}`.

Bridge requests are signed with the bridge's Ed25519 key (`x-ow-key`, `x-ow-time`, `x-ow-sig` over `METHOD\nPATH\nTIME\nsha256(body)`), and each signature works once. A bridge's ID is a hash of its public key, and its handles live in its own Durable Object, so it can only reach its own watches. Payloads are rebuilt from an allowlist (alert title/subtitle/body, category, a few IDs) and capped in size.

Limits and cleanup:

- Every request, before any work: 120 a minute per IP, and 3,000 a minute overall. Cloudflare counts these per location, so they're approximate.
- Per bridge: 30 signed requests a minute, and 2,000 pushes a day (counted exactly).
- Registrations: 10 a minute per IP.
- Per bridge: up to 20 pending and 20 claimed handles. Junk registrations only ever displace other pending ones.
- Per push token: at most 5 bridges at once (a per-token Durable Object), so a watch's token can't be claimed by unlimited bridges.
- Pending handles expire after 10 minutes, and claimed ones after 90 days without a push. A daily alarm cleans up, and an empty bridge keeps no state.
- Dead tokens are dropped when Apple reports them.
- Nothing logs tokens or notification contents.

Not yet covered: proving that a registration comes from the genuine app (Apple's App Attest). Until then, someone who knows a watch's push token (for example a machine it was once paired with) can still claim it under a bridge of their own, within the per-token cap.

## Deploy your own

```bash
pnpm install
```

```bash
cp wrangler.example.toml wrangler.toml
```

In `wrangler.toml` (not committed), set `APNS_TOPIC` to your watch app's bundle ID: your `OVERWATCH_BUNDLE_ID` from `Config/Local.xcconfig` plus `.watchkitapp`. Then deploy:

```bash
pnpm wrangler deploy
```

Then set the APNs key (from developer.apple.com → Keys, with Apple Push Notifications service), its key ID and your team ID as secrets.

```bash
pnpm wrangler secret put APNS_KEY < AuthKey_XXXXXXXXXX.p8
```

```bash
pnpm wrangler secret put APNS_KEY_ID
```

```bash
pnpm wrangler secret put APNS_TEAM_ID
```

Point your app build at it with `OVERWATCH_RELAY_URL` in `Config/Local.xcconfig`, and your bridges with `"relay": { "url": "https://…" }` in their config (see [docs/BUILDING.md](../docs/BUILDING.md#push-notifications)).

## Develop

`pnpm test` runs the signature and payload tests. `pnpm dev` starts a local copy with Wrangler. Put a test key in `.dev.vars` (it's git-ignored). Note that local runs can't reach Apple, because APNs needs HTTP/2.
