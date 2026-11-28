# Building the app

The repo builds and runs in the simulator as it is: open `AgentOverwatch.xcodeproj`, pick the `AgentOverwatch` scheme and a watch simulator, and run.

The apps:

- **The watch app** (`AgentOverwatch/`, watchOS 10+), with its complication (`OverwatchWidget/`). It runs on its own, with or without your iPhone nearby.
- **The iPhone app** (`Container/`, iOS 17+). Small: it carries `overwatch pair`'s QR code to the watch, and lists the Macs the watch is paired with. App Store Connect sees this one, with the watch app inside.

## Your own copy

To run it on your own watch, through your own TestFlight or the App Store, the build needs your Apple developer details. They go in a local file that isn't committed:

```bash
cp Config/Local.example.xcconfig Config/Local.xcconfig
```

- `OVERWATCH_TEAM_ID`: your team ID (Xcode → Settings → Accounts, or developer.apple.com → Membership). Needs a paid Apple Developer account.
- `OVERWATCH_BUNDLE_ID`: a bundle ID prefix you own, like `com.yourname.agentoverwatch`. The iPhone app gets this ID, the watch app `<prefix>.watchkitapp`, the complication `<prefix>.watchkitapp.widget`, and their shared App Group `group.<prefix>`. Every target, the entitlements and the code read it from here.
- `OVERWATCH_RELAY_URL`: your push relay, or empty for none (see [Push notifications](#push-notifications)).

## TestFlight

TestFlight installs over the internet, so Xcode never has to find your watch on the network, which corporate networks, firewalls and VPNs often prevent.

1. With `Config/Local.xcconfig` filled in, open each target's **Signing & Capabilities** in Xcode once, so Xcode registers the App Group and Push Notifications.
2. At [developer.apple.com → Identifiers](https://developer.apple.com/account/resources/identifiers/list), register your bundle ID prefix as an explicit App ID if it isn't there. (Xcode registers the watch app's IDs itself, but not this one.)
3. In [App Store Connect](https://appstoreconnect.apple.com/apps), create an app: platform **iOS**, with that bundle ID.
4. Run `scripts/testflight.sh`. It archives, signs and uploads, with a new build number each time.
5. When Apple has processed it (10–30 minutes; see the app's **TestFlight** tab), add yourself to an internal testing group and install AgentOverwatch from the TestFlight app on your iPhone. The watch app installs with it (or from the Watch app → Available Apps).

To update, run `scripts/testflight.sh` again and update from TestFlight.

**Straight from Xcode instead:** pick the `AgentOverwatch` scheme and your watch, and run. For Xcode to see the watch, it must be on the same Wi-Fi as the Mac with your iPhone connected to Xcode, and Developer Mode on (watch Settings → Privacy & Security).

## Push notifications

Apple only delivers push for your bundle ID with your APNs key, so your build can't use the published app's relay. Pick one:

- **Your own relay** (`relay/`, a Cloudflare Worker; the free tier is plenty). Copy `relay/wrangler.example.toml` to `relay/wrangler.toml` (not committed), set `APNS_TOPIC` to `<prefix>.watchkitapp`, deploy, and add your APNs key as a secret: see [relay/README.md](../relay/README.md). Set `OVERWATCH_RELAY_URL` to it, and point your bridges at it with `"relay": { "url": "https://…" }` in `~/.agent-overwatch/config.json`.
- **Your APNs key on each bridge**, no relay: `overwatch push setup AuthKey_XXXXXXXXXX.p8`, and add `"topic": "<prefix>.watchkitapp"` to the `push` entry in the bridge's config. Leave `OVERWATCH_RELAY_URL` empty. See [SETUP.md](SETUP.md#push-notifications).
- **Neither:** the watch still checks in about every 15 minutes, and live whenever the app is open. ntfy works too ([USAGE.md](USAGE.md#notifications)).

Bridges installed from npm use the published app's relay by default.
