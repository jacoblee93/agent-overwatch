# Security

Agent Overwatch lets a watch start programs on your Mac, so the bridge is built to only listen to watches you paired, and to only run what you allowed.

## What the bridge will run

Only the commands in `agents`, only in `directories`, as your user. The watch picks both by ID and never sends a command line. Keep both lists tight.

## Connections

- **Mutual TLS.** The API port refuses any client without a certificate from this bridge's own CA, during the TLS handshake, before any HTTP is read. Revoked devices are dropped right after the handshake. Each request also needs a token, and a device's token only works with that device's certificate.
- **The watch trusts only your bridge.** It pins the bridge's CA when it pairs and ignores public CAs. The app turns off App Transport Security's default checks (`NSAllowsArbitraryLoads`) because ATS would reject the bridge's private certificates before the app's own pinning runs, and can't name hosts that aren't known in advance. The app enforces transport security itself: paired hosts trust only their pinned CA, token hosts get normal system validation, and plain `http://` is refused except to localhost.
- **Node, not Bun:** Bun 1.2.21's TLS server accepted self-signed client certificates that don't chain to the configured CA. Node rejects them, and the tests check four rogue-certificate shapes.

## Pairing

Pairing works over untrusted networks:

- The 12-digit code never crosses the network. `overwatch pair` makes it up and your iPhone carries it to the watch over Apple's encrypted watch link (or, with `--type`, the watch makes it up and you type it on the Mac).
- The watch sends `HMAC(code, server certificate fingerprint | its public key | nonce | name)`, using the fingerprint of the certificate it actually saw, so a man-in-the-middle with a different certificate fails. The bridge answers with an HMAC over everything it returns, which the watch checks before trusting the CA.
- About 40 bits of entropy, 5 attempts and a 5-minute expiry make the code impractical to guess.
- A re-pair can name the device it replaces, inside the MAC, and the bridge revokes exactly that device.

## Keys and secrets

- The CA and server keys are `0600` in `~/.agent-overwatch/pki` (`0700`). Device tokens are stored only as SHA-256 hashes. The watch's private key never leaves the watch (it's in the Secure Enclave on real hardware).
- GitHub goes through the `gh` CLI's own login; the bridge never holds a GitHub token, and repo names and PR numbers from the watch are validated before they reach `gh` (argument lists, no shell). The Linear key lives in the macOS Keychain (or `LINEAR_API_KEY`) and is never logged or served.

## Push

- **Through the relay:** the watch registers its push token with the relay itself; the bridge only gets an opaque handle, which it has to claim with a request signed by its own Ed25519 key (`relay-key.pem`), and can only push to handles it claimed. Payloads are rebuilt from an allowlist, everything is rate-limited, and the relay stores no notification contents. See [relay/README.md](../relay/README.md).
- **With your own APNs key:** the key stays on your Mac (`0600`; `overwatch doctor` checks). Watches register over the authenticated API, and a revoked device's registrations are dropped.

## Worktrees

The watch only sends "new branch: yes". The bridge picks the path and branch name and runs git with argument lists (no shell). Cleanup never forces: it checks for uncommitted and unmerged work first, and `git worktree remove` without `--force` refuses if anything changed in between.

## Approval rules

Auto-approved commands match exactly or by prefix, and a command containing shell metacharacters never matches, so an allowed `git status` can't carry `; rm -rf ~` along. "Always allow" from the watch only ever adds the exact command it approved.

## Reporting a vulnerability

Please report security issues privately through [GitHub's security advisories](https://github.com/jacoblee93/agent-overwatch/security/advisories/new) rather than in a public issue.
