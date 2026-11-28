import { watchFile } from "node:fs";
import { configPath, loadConfig, overwatchHome } from "./config.ts";
import { DeviceRegistry } from "./devices.ts";
import { ChangeFeed } from "./events.ts";
import { makeNotifier } from "./notify.ts";
import { GitHubSource } from "./github.ts";
import { LinearSource } from "./linear.ts";
import { makePushNotifier, PushRegistry } from "./push.ts";
import { loadRelayIdentity, RelayClient, relayURL } from "./relay.ts";
import { loadOrCreatePki } from "./pki.ts";
import { startServers } from "./servers.ts";
import { SessionManager } from "./sessions.ts";
import { funnelURLs } from "./tailscale.ts";

/** Runs the bridge in the foreground until SIGINT/SIGTERM. */
export async function runBridge() {
  const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);

  const { config, created } = loadConfig();
  if (created) log(`created ${configPath()} — edit it to add your agents and directories`);

  // No publicURL configured? Use whatever Tailscale Funnel forwards to the mTLS port.
  if (!config.secure.publicURL) {
    const found = funnelURLs(config.secure.port, config.secure.pairPort).api;
    if (found) {
      config.secure.publicURL = found;
      log(`public URL from Tailscale Funnel: ${found}`);
    }
  }
  const publicHost = config.secure.publicURL ? [new URL(config.secure.publicURL).hostname] : [];
  const pki = loadOrCreatePki(overwatchHome(), config.hostName, [...publicHost, ...(config.secure.publicHostnames ?? [])]);
  const devices = new DeviceRegistry(overwatchHome());

  const feed = new ChangeFeed();
  const sessions = new SessionManager(config, feed, log);
  const linear = new LinearSource();
  const github = new GitHubSource(() => config.directories);
  await github.checkAuth();
  const ntfy = makeNotifier(config, log);
  const pushRegistry = new PushRegistry(overwatchHome());
  const relayAt = relayURL(config);
  const relay = relayAt ? new RelayClient(relayAt, loadRelayIdentity(overwatchHome())) : undefined;
  const push = makePushNotifier(config, pushRegistry, (id) => devices.list().some((d) => d.id === id), log, undefined, relay);
  sessions.onNeedsInput((e) => {
    ntfy(e);
    push.notify(e);
  });

  const servers = await startServers({
    config,
    pki,
    devices,
    api: {
      config,
      feed,
      sessions,
      log,
      linear,
      github,
      push: { registry: pushRegistry, enabled: push.enabled },
      // The watch registers its push token with the relay only when the relay will actually send.
      ...(push.via === "relay" && relay
        ? { relay: { url: relay.url, bridgeId: relay.identity.bridgeId }, claimRelayHandle: (h: string) => relay.claim(h) }
        : {}),
    },
    log,
  });

  log(`Agent Overwatch bridge "${config.hostName}"`);
  log(`  local API (admin token):  http://${config.listen.hostname}:${servers.ports.local}`);
  log(`  secure API (mTLS):        https://${config.secure.hostname}:${servers.ports.secure}`);
  log(`  pairing:                  https://${config.secure.hostname}:${servers.ports.pairing}`);
  log(`  server cert SHA-256:      ${pki.serverFingerprint.slice(0, 16)}…`);
  log(
    `agents: ${config.agents.map((a) => a.id).join(", ") || "(none)"} · directories: ${config.directories.map((w) => w.id).join(", ") || "(none)"}`,
  );
  log(`linear: ${linear.enabled ? "on" : "off (overwatch linear login)"} · github: ${github.enabled ? "on" : "off (gh auth login)"}`);
  log(
    `push: ${push.enabled ? `on via ${push.via === "key" ? "your APNs key" : "the relay"} (${pushRegistry.list().length} watch${pushRegistry.list().length === 1 ? "" : "es"})` : "off"} · ntfy: ${config.notify?.ntfyUrl ? "on" : "off"} · paired devices: ${devices.list().length}`,
  );
  if (config.secure.hostname === "127.0.0.1") {
    log("reach it from anywhere, e.g. with Tailscale Funnel (raw TCP, so TLS stays end-to-end):");
    log(`  tailscale funnel --bg --tcp=443 tcp://localhost:${servers.ports.secure}`);
    log(`  tailscale funnel --bg --tcp=8443 tcp://localhost:${servers.ports.pairing}`);
  }
  log("pair a watch with:  overwatch pair");

  // Agents, directories and approval rules reload when the config changes (e.g. `overwatch dirs add`,
  // or "Always allow" on the watch), so they apply without a restart. Other settings need a restart.
  watchFile(configPath(), { interval: 1000 }, (cur, prev) => {
    if (cur.mtimeMs === prev.mtimeMs) return;
    try {
      const next = loadConfig().config;
      config.agents = next.agents;
      config.directories = next.directories;
      config.approvals = next.approvals;
      feed.bump();
      log(
        `config reloaded · agents: ${config.agents.map((a) => a.id).join(", ") || "(none)"} · directories: ${config.directories.map((d) => d.id).join(", ") || "(none)"}`,
      );
    } catch (e) {
      log(`config change ignored: ${(e as Error).message}`);
    }
  });

  async function shutdown() {
    log("shutting down");
    sessions.shutdown();
    await servers.close();
    process.exit(0);
  }
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
