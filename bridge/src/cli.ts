#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { createHash, randomInt, X509Certificate } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { connect } from "node:tls";
import { activePairingCode, MAX_PAIRING_ATTEMPTS, PAIRING_CODE_DIGITS, PAIRING_TTL_MS, parsePairingCode, setPairingCode } from "./auth.ts";
import { qrSvg, qrTerminal } from "./qr.ts";
import { runBridge } from "./bridge.ts";
import { type Config, configPath, loadConfig, overwatchHome, publicPairingURL, updateConfigFile } from "./config.ts";
import { daemon, daemonStatus } from "./daemon.ts";
import { DeviceRegistry } from "./devices.ts";
import { FUNNEL_PORTS, findTailscale, funnelPortUse, funnelStatus, funnelURLs, pickFunnelPorts, tailscaleRunning } from "./tailscale.ts";
import { agents } from "./agents.ts";
import { GitHubSource } from "./github.ts";
import { KEYCHAIN_ACCOUNT, KEYCHAIN_SERVICE, LinearSource, readLinearKey } from "./linear.ts";
import { dirs } from "./dirs.ts";
import { ApnsClient, checkPushConfig, expandHome, PushRegistry } from "./push.ts";
import { loadRelayIdentity, RelayClient, relayURL } from "./relay.ts";
import { pairingAddress } from "./pairing.ts";
import { VERSION } from "./version.ts";
import { listWorktrees, removeWorktree, worktreeRoot } from "./worktrees.ts";

const HELP = `overwatch — bridge between AgentOverwatch on your Apple Watch and your coding agents

Usage: overwatch <command>

  start            Run the bridge in the foreground (Ctrl-C to stop)
  daemon <cmd>     Run it in the background instead: start | stop | restart | status | logs
  agents [add|remove] The ACP agents the watch can start (any ACP program)
  dirs [add|remove] List the directories the watch can start threads in;
                   \`overwatch dirs add\` adds the current directory
  push [status|test] Apple push notifications: show setup, or send a test
  push setup <AuthKey_XXXXXXXXXX.p8> [--team TEAMID]
                    Turn push on with an APNs key from developer.apple.com
  worktrees [clean] List thread worktrees, or remove the ones with nothing to lose
  linear [login|logout] Show your assigned Linear issues on the watch
  github           Show your open GitHub PRs on the watch (uses \`gh\`)
  pair             Pair a watch: scan the QR code with your iPhone's camera
  pair [code]      Or type the 12-digit code the watch shows (--type to be asked)
  devices          List paired watches
  revoke <id>      Revoke a paired watch (takes effect immediately)
  doctor           Check the setup and explain how to fix problems
  init             Create the config if it doesn't exist
  token            Print the admin token (for curl / simulator token mode)
  --version        Print the version
  help             Show this help

Config: ${configPath()}`;

const [cmd, arg] = process.argv.slice(2);
let failures = 0; // doctor's problem count (declared before the command switch below runs)

switch (cmd) {
  case "start":
    await runBridge();
    break;

  case "init": {
    const { created } = loadConfig();
    console.log(created ? `Created ${configPath()}` : `Config already exists at ${configPath()}`);
    break;
  }

  case "pair":
    process.exitCode = await pairCommand(arg);
    break;

  case "devices": {
    const list = new DeviceRegistry(overwatchHome()).list();
    if (!list.length) console.log("No paired devices. Pair one with: overwatch pair");
    for (const d of list) {
      const seen = d.lastSeenAt ? new Date(d.lastSeenAt).toLocaleString() : "never";
      console.log(`${d.id.slice(0, 8)}  ${d.name.padEnd(28)}  paired ${new Date(d.createdAt).toLocaleDateString()}  last seen ${seen}`);
    }
    break;
  }

  case "revoke": {
    if (!arg) {
      console.log("usage: overwatch revoke <device-id>   (see `overwatch devices`)");
      process.exit(1);
    }
    const removed = new DeviceRegistry(overwatchHome()).revoke(arg);
    if (!removed) {
      console.log(`No single device matches "${arg}". See \`overwatch devices\`.`);
      process.exit(1);
    }
    console.log(`Revoked "${removed.name}" (${removed.id}).`);
    console.log("Its certificate and token stop working immediately (no restart needed).");
    break;
  }

  case "token": {
    const { config } = loadConfig();
    console.log(config.token);
    break;
  }

  case "linear":
    process.exitCode = await linearCommand(arg ?? "status");
    break;

  case "github":
    process.exitCode = await githubCommand(arg);
    break;

  case "agents":
  case "agent":
    process.exitCode = agents(process.argv.slice(3));
    break;

  case "dirs":
  case "dir":
    process.exitCode = dirs(process.argv.slice(3));
    break;

  case "worktrees":
    process.exitCode = await worktreesCommand(arg);
    break;

  case "push":
    process.exitCode = arg === "setup" ? await pushSetup(process.argv.slice(4)) : await pushCommand(arg ?? "status");
    break;

  case "daemon":
    process.exitCode = await daemon(arg, loadConfig().config);
    break;

  case "doctor":
    process.exitCode = (await doctor()) ? 0 : 1;
    break;

  case "--version":
  case "-v":
    console.log(VERSION);
    break;

  case undefined:
  case "help":
  case "--help":
  case "-h":
    console.log(HELP);
    break;

  default:
    console.log(`Unknown command "${cmd}".\n\n${HELP}`);
    process.exit(1);
}

/**
 * `overwatch linear login` stores a Linear personal API key in the macOS Keychain. You type it
 * into macOS's own \`security\` prompt, so it never passes through this program or its arguments.
 */
async function linearCommand(sub: string): Promise<number> {
  const keychain = (args: string[], interactive = false) =>
    new Promise<number>((resolve) => {
      const p = spawn("security", args, { stdio: interactive ? "inherit" : "ignore" });
      p.on("exit", (code) => resolve(code ?? 1));
      p.on("error", () => resolve(1));
    });
  const whoami = async () => {
    try {
      const d = await new LinearSource().query<{ viewer: { name: string; email: string } }>("query { viewer { name } }");
      return d.viewer.name;
    } catch (e) {
      return `error: ${(e as Error).message}`;
    }
  };
  switch (sub) {
    case "login": {
      if (process.platform !== "darwin") {
        console.log("On this OS, set LINEAR_API_KEY in the bridge's environment instead.");
        return 1;
      }
      const page = "https://linear.app/settings/account/security";
      console.log(`1. Create a personal API key in Linear (Settings → Account → Security & access → Personal API keys):\n   ${page}`);
      spawn("open", [page], { stdio: "ignore" }).on("error", () => {});
      console.log("2. Paste it below (macOS asks twice; it's stored in your Keychain, not in any file).\n");
      const code = await keychain(
        ["add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-l", "Agent Overwatch: Linear API key", "-w"],
        true,
      );
      if (code !== 0) {
        console.log("\nNothing saved.");
        return 1;
      }
      const who = await whoami();
      console.log(
        who.startsWith("error:")
          ? `\nSaved, but Linear didn't accept it (${who.slice(7)}).`
          : `\n✓ Logged in to Linear as ${who}. The watch shows your assigned issues within a minute.`,
      );
      return who.startsWith("error:") ? 1 : 0;
    }
    case "logout": {
      const code = await keychain(["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT]);
      console.log(code === 0 ? "Removed the Linear API key from your Keychain." : "No Linear API key was stored.");
      return 0;
    }
    case "status": {
      if (!readLinearKey()) {
        console.log("Linear: not set up. Run: overwatch linear login");
        return 1;
      }
      const who = await whoami();
      console.log(
        who.startsWith("error:")
          ? `Linear: ${who}`
          : `Linear: logged in as ${who}${process.env.LINEAR_API_KEY ? " (LINEAR_API_KEY)" : " (Keychain)"}`,
      );
      if (!who.startsWith("error:")) {
        const issues = await new LinearSource().issues().catch(() => []);
        for (const i of issues.slice(0, 10)) console.log(`  ${i.identifier.padEnd(10)} ${i.state.padEnd(12)} ${i.title}`);
      }
      return who.startsWith("error:") ? 1 : 0;
    }
    default:
      console.log("usage: overwatch linear [status|login|logout]");
      return 1;
  }
}

async function githubCommand(directoryId?: string): Promise<number> {
  const { config } = loadConfig();
  const gh = new GitHubSource(() => config.directories);
  if (!(await gh.checkAuth())) {
    console.log("GitHub: the GitHub CLI isn't installed or logged in.\n  Install: https://cli.github.com   Then: gh auth login");
    return 1;
  }
  try {
    const prs = await gh.pullRequests(directoryId);
    console.log(`GitHub: ${prs.length} open PR(s)${directoryId ? ` in ${directoryId}` : ""} via gh`);
    for (const p of prs.slice(0, 15))
      console.log(`  ${p.id.padEnd(40)} ${p.draft ? "(draft) " : ""}${p.title}${p.directoryId ? `   → directory ${p.directoryId}` : ""}`);
    if (prs.some((p) => !p.directoryId))
      console.log(
        "\nPRs without a directory start in whichever you pick; `overwatch dirs add` a checkout of the repo to match it automatically.",
      );
    return 0;
  } catch (e) {
    console.log(`GitHub: ${(e as Error).message}`);
    return 1;
  }
}

async function worktreesCommand(sub: string | undefined): Promise<number> {
  const all = await listWorktrees();
  if (!all.length) {
    console.log(`No thread worktrees (${worktreeRoot()}).`);
    return 0;
  }
  if (sub === "clean") {
    let removed = 0;
    for (const wt of all) {
      const r = await removeWorktree(wt);
      if (r.removed) removed++;
      else console.log(`  ${r.kept}`);
    }
    console.log(
      `Removed ${removed} of ${all.length} worktree(s). The rest have work in them; commit, push or merge it, then run this again.`,
    );
    return 0;
  }
  if (sub) {
    console.log("usage: overwatch worktrees [clean]");
    return 1;
  }
  for (const wt of all) {
    const state = wt.dirty || wt.unique ? `${wt.dirty} uncommitted, ${wt.unique} unmerged commit(s)` : "clean";
    console.log(`${wt.branch.padEnd(44)}  ${state}\n    ${wt.path}`);
  }
  console.log(
    "\nThreads remove their worktree when deleted, unless it has work in it. `overwatch worktrees clean` removes the clean ones.",
  );
  return 0;
}

/**
 * `overwatch push setup <AuthKey_KEYID.p8> [--team TEAMID]`: copy the APNs key into the
 * overwatch home (0600) and turn push on. The key ID comes from the file name Apple gives it.
 * The key's contents are never printed.
 */
async function pushSetup(args: string[]): Promise<number> {
  const file = args.find((a) => !a.startsWith("--"));
  const teamFlag = args.indexOf("--team");
  let teamId = teamFlag >= 0 ? args[teamFlag + 1] : loadConfig().config.push?.teamId;
  if (!file) {
    console.log("usage: overwatch push setup <AuthKey_XXXXXXXXXX.p8> [--team TEAMID]");
    console.log("Create the key at https://developer.apple.com/account/resources/authkeys/add (enable Apple Push Notifications service).");
    return 1;
  }
  const src = expandHome(file);
  const keyId = /AuthKey_([A-Z0-9]{10})\.p8$/.exec(src)?.[1];
  if (!existsSync(src)) return (console.log(`Not found: ${file}`), 1);
  if (!keyId) return (console.log("Expected Apple's file name, AuthKey_<KEYID>.p8 (the key ID is in it)."), 1);
  if (!teamId) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    teamId = (await rl.question("Your Apple developer team ID (developer.apple.com → Membership): ")).trim().toUpperCase();
    rl.close();
  }
  if (!/^[A-Z0-9]{10}$/.test(teamId ?? "")) return (console.log("The team ID is 10 letters/digits, e.g. AB12CD34EF."), 1);
  const dest = join(overwatchHome(), `AuthKey_${keyId}.p8`);
  copyFileSync(src, dest);
  chmodSync(dest, 0o600);
  const push = { keyPath: dest, keyId, teamId: teamId! };
  const problems = checkPushConfig(push);
  if (problems.length) return (problems.forEach((p) => console.log(`✗ ${p}`)), 1);
  updateConfigFile((c) => {
    c.push = { ...c.push, ...push };
  });
  console.log(`✓ Push is on (key ${keyId}). Copied the key to ${dest} (only you can read it); you can delete the download.`);
  console.log("Restart the bridge to use it (overwatch daemon restart), then: overwatch push test");
  return 0;
}

async function pushCommand(sub: string): Promise<number> {
  const { config } = loadConfig();
  const registry = new DeviceRegistry(overwatchHome());
  const regs = new PushRegistry(overwatchHome()).list();
  if (!config.push && relayURL(config)) {
    const id = loadRelayIdentity(overwatchHome());
    const viaRelay = regs.filter((r) => r.relayHandle).length;
    console.log(`Push: via the AgentOverwatch relay (${relayURL(config)}), relay ID ${id.bridgeId}`);
    console.log(
      viaRelay
        ? `${viaRelay} watch registration(s) through the relay.`
        : "No watches registered through the relay yet. Open the app on the watch (an up-to-date build).",
    );
    console.log("Your own APNs key takes over if you set one: overwatch push setup <AuthKey_….p8>");
    if (sub !== "test") return 0;
    const relay = new RelayClient(relayURL(config)!, id);
    let sent = 0;
    for (const r of regs.filter((x) => x.relayHandle)) {
      const res = await relay.push(r.relayHandle!, {
        aps: { alert: { title: "AgentOverwatch", body: "Test notification through the relay" } },
        hostID: r.hostId,
      });
      console.log(`  …${r.token.slice(-8)}: ${res.status === 200 ? "sent" : `failed (${res.status} ${res.reason ?? ""})`}`);
      if (res.status === 200) sent++;
    }
    return sent > 0 ? 0 : 1;
  }
  if (!config.push) {
    console.log("Push is off. To turn it on:");
    console.log(
      "  1. Create an APNs key: https://developer.apple.com/account/resources/authkeys/add (enable Apple Push Notifications service), and download it.",
    );
    console.log("  2. overwatch push setup ~/Downloads/AuthKey_XXXXXXXXXX.p8");
    return sub === "status" ? 0 : 1;
  }
  const problems = checkPushConfig(config.push);
  if (problems.length) {
    problems.forEach((p) => console.log(`✗ ${p}`));
    return 1;
  }
  console.log(`Push: on (key ${config.push.keyId}, topic ${config.push.topic ?? "dev.agentoverwatch.watchkitapp"})`);
  console.log(
    regs.length ? `${regs.length} watch registration(s):` : "No watches registered yet. Open the app on the watch once it's paired.",
  );
  const names = new Map(registry.list().map((d) => [d.id, d.name]));
  for (const r of regs)
    console.log(
      `  …${r.token.slice(-8)}  ${r.environment.padEnd(11)}  ${r.deviceId ? (names.get(r.deviceId) ?? "revoked device") : "token-mode host"}`,
    );
  if (sub !== "test") return 0;
  const apns = new ApnsClient(config.push);
  let ok = 0;
  for (const r of regs) {
    const res = await apns.send(r.token, r.environment, {
      aps: { alert: { title: "AgentOverwatch", body: "Test notification from your bridge" }, sound: "default" },
    });
    console.log(`  …${r.token.slice(-8)}: ${res.status === 200 ? "sent" : `failed (${res.status} ${res.reason ?? ""})`}`);
    if (res.status === 200) ok++;
  }
  apns.close();
  return ok === regs.length && regs.length > 0 ? 0 : 1;
}

/**
 * `overwatch pair [code]`: the watch shows a 12-digit code; type it here. The
 * running bridge picks it up and the watch, which keeps asking, finishes on its own.
 */
async function pairCommand(given: string | undefined): Promise<number> {
  const { config } = loadConfig();
  const health = await bridgeHealth(config);
  if (!health) {
    console.log("The bridge isn't running. Start it first: overwatch daemon start (or overwatch start)\n");
    return 1;
  }
  let url = pairingURL(config);
  // The watch needs both public addresses: pairing, and the API it uses from then on. Missing
  // either (often the API, when another app already uses port 443), offer to set up Funnel
  // (not when the watch already gave us a code: it's pairing with an address it was given).
  if ((!url || !publicAPIURL(config)) && !(given && given !== "--type")) {
    if (!(await offerFunnel(config))) return 1;
    url = pairingURL(config);
  } else if (url && !(await bridgeKnowsAPI(config, health.publicURL))) {
    return 1;
  }
  const address = url ? pairingAddress(url) : undefined;
  console.log(`\n  Pair a watch with "${config.hostName}"\n`);

  let code: string | undefined;
  let imageFallback: { close(): void } | undefined;
  if (given && given !== "--type") {
    // Typed flow, code from the watch: overwatch pair 1234 5678 9012
    code = parsePairingCode(given);
    if (!code) return (console.log("That isn't a 12-digit code."), 1);
  } else if (given === "--type") {
    printTypedSteps(address);
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    for (let tries = 0; !code && tries < 3; tries++) {
      code = parsePairingCode(await rl.question("  3. Type the code from the watch: "));
      if (!code) console.log("     That's not 12 digits; try again.");
    }
    rl.close();
    if (!code) return 1;
  } else {
    // QR flow: the code comes from here, and the iPhone app hands it (with the address) to the watch.
    code = Array.from({ length: PAIRING_CODE_DIGITS }, () => randomInt(10)).join("");
    // Kept short so the QR code stays small: the watch learns the host's name while pairing.
    const link = `agentoverwatch://pair?${new URLSearchParams({ h: address ?? "localhost", c: code })}`;
    if (!address) console.log("  Pairing with localhost, which only works in the simulator.\n");
    console.log("  Scan this with your iPhone's camera, then tap to open it in AgentOverwatch:\n");
    console.log(qrTerminal(link, { quiet: 3, ecc: "L" }).replace(/^/gm, "  "));
    console.log(`\n  The iPhone hands it to your watch, which pairs on its own (keep the watch app open).`);
    console.log(`  Won't scan? Press Enter to show it as an image. No iPhone app? \`overwatch pair --type\`.\n`);
    imageFallback = showQrImageOnEnter(link);
  }

  try {
    return await waitForWatch(code);
  } finally {
    imageFallback?.close();
  }
}

/** Waits for a watch to pair with the armed code. */
async function waitForWatch(code: string): Promise<number> {
  const registry = new DeviceRegistry(overwatchHome());
  const before = new Set(registry.list().map((d) => d.id));
  const { expiresAt } = setPairingCode(code);
  console.log("  Waiting for the watch…");
  while (Date.now() < expiresAt.getTime()) {
    await new Promise((r) => setTimeout(r, 1000));
    if (activePairingCode().ok) continue;
    // The bridge uses up the code just before it saves the watch, so look twice.
    if (!registry.added(before)) await new Promise((r) => setTimeout(r, 500));
    const paired = registry.added(before);
    if (paired) {
      console.log(`  ✓ Paired "${paired.name}". It can now reach this bridge from any network.\n`);
      return 0;
    }
    console.log(`  ✗ The watch's code didn't match after ${MAX_PAIRING_ATTEMPTS} tries. Run \`overwatch pair\` again.\n`);
    return 1;
  }
  console.log(`  ✗ Timed out after ${PAIRING_TTL_MS / 60000} minutes. Run \`overwatch pair\` again.\n`);
  return 1;
}

/**
 * Enter opens the QR code as an image (some terminals' line spacing breaks the text one).
 * The file holds the one-time code, so it's readable only by you and deleted when pairing ends.
 */
function showQrImageOnEnter(link: string): { close(): void } {
  const path = join(overwatchHome(), "pairing-qr.svg");
  const rl = createInterface({ input: process.stdin });
  rl.on("line", () => {
    writeFileSync(path, qrSvg(link, { ecc: "L" }), { mode: 0o600 });
    execFile("open", [path], (err) => {
      if (err) console.log(`  Couldn't open it; it's at ${path}`);
    });
  });
  return {
    close() {
      rl.close();
      rmSync(path, { force: true });
    },
  };
}

/**
 * The bridge has no public address, so a real watch can't reach it. Walks through Tailscale Funnel
 * (free, forwards raw TCP so TLS stays end to end), running the commands if the user agrees.
 * Returns whether to go on pairing: with the new address, or with localhost for the simulator.
 */
async function offerFunnel(config: Config): Promise<boolean> {
  const REACHING_DOCS = "https://github.com/jacoblee93/agent-overwatch/blob/main/docs/SETUP.md#reaching-the-bridge";
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (q: string, yesByDefault: boolean) => {
    if (!process.stdin.isTTY) return false;
    try {
      const a = (await rl.question(q)).trim().toLowerCase();
      return a ? a.startsWith("y") : yesByDefault;
    } catch {
      return false; // Ctrl-D
    }
  };
  // Without a public address, pairing still works with the watch simulator on this Mac.
  const localOnly = async () => {
    const go = await ask("  Pair with localhost anyway? It only works in the watch simulator. [y/N] ", false);
    console.log();
    return go;
  };
  try {
    const funnel = funnelURLs(config.secure.port, config.secure.pairPort);
    if (funnel.pair && !publicAPIURL(config, funnel)) {
      console.log(`\n  Funnel forwards pairing (${funnel.pair}), but not the bridge's API (port ${config.secure.port}),`);
      console.log("  so a watch could pair and then never reach the bridge.\n");
    } else {
      console.log("\n  Your watch reaches this Mac over the internet, so the bridge needs a public address.");
      console.log("  The easy way is Tailscale Funnel (free). It passes the encrypted connection along without reading it.\n");
    }

    const bin = findTailscale();
    if (!bin) {
      console.log("  1. Install Tailscale from https://tailscale.com/download and sign in (a free account is enough).");
      console.log("  2. In Tailscale's settings, turn on Launch at login, so a reboot doesn't take your watch offline.");
      console.log("  3. Run `overwatch pair` again. It sets up Funnel for you.\n");
      console.log(`  Not using Tailscale? Anything that forwards raw TCP works: ${REACHING_DOCS}\n`);
      return await localOnly();
    }
    if (!tailscaleRunning(bin)) {
      console.log("  Tailscale is installed, but it isn't running or you aren't signed in.");
      console.log("  Open Tailscale, sign in, then run `overwatch pair` again.\n");
      return await localOnly();
    }

    const status = funnelStatus(bin);
    const plan = pickFunnelPorts(status, config.secure.port, config.secure.pairPort);
    const valid = (n: number) => Number.isInteger(n) && n > 0 && n < 65536;
    if (!plan || !valid(config.secure.port) || !valid(config.secure.pairPort)) {
      console.log("  Funnel only allows public ports 443, 8443 and 10000, and the bridge needs two of them. In use:");
      for (const p of FUNNEL_PORTS) console.log(`    ${p}: ${funnelPortUse(status, p) ?? "free"}`);
      console.log(`\n  Free one (\`tailscale funnel --tcp=<port> off\`), or see ${REACHING_DOCS}\n`);
      return await localOnly();
    }
    const commands = plan.commands;
    const busy = FUNNEL_PORTS.filter((p) => p !== plan.api && p !== plan.pair && funnelPortUse(status, p));
    if (busy.length)
      console.log(
        `  Port ${busy.join(" and ")} is in use (${busy.map((p) => funnelPortUse(status, p)).join(", ")}), so the bridge uses others.`,
      );
    console.log(`  ${commands.length === 1 ? "This forwards the missing port" : "These forward the bridge's two ports"} with Funnel:\n`);
    for (const args of commands) console.log(`    tailscale ${args.join(" ")}`);
    console.log();
    if (!(await ask("  Run them now? [Y/n] ", true))) {
      console.log("\n  Run them yourself, then `overwatch pair` again.\n");
      return await localOnly();
    }
    rl.pause();
    for (const args of commands) {
      console.log(`\n  $ tailscale ${args.join(" ")}`);
      const code = await new Promise<number | null>((resolve) =>
        spawn(bin, args, { stdio: "inherit" })
          .on("exit", resolve)
          .on("error", () => resolve(1)),
      );
      if (code !== 0) {
        console.log("\n  That didn't work. If Tailscale printed a link to turn on Funnel, open it, approve,");
        console.log("  and run `overwatch pair` again.\n");
        return false;
      }
    }
    rl.resume();

    const found = funnelURLs(config.secure.port, config.secure.pairPort, funnelStatus(bin));
    if (!found.api || !found.pair) {
      console.log("\n  Funnel didn't pick up the ports. Check `tailscale funnel status`, then run `overwatch pair` again.\n");
      return false;
    }
    console.log(`\n  ✓ Your bridge is reachable at ${found.api}`);
    console.log("    Keep Tailscale running: in its settings, turn on Launch at login.\n");

    // The bridge reads its public address (and puts it in its certificate) when it starts.
    if (await daemonServes(config)) {
      console.log("  Restarting the bridge so it uses the new address…");
      return (await daemon("restart", config)) === 0;
    }
    console.log("  Now restart the bridge so it uses the new address (Ctrl-C `overwatch start`, then start it");
    console.log("  again), and run `overwatch pair` again.\n");
    return false;
  } finally {
    rl.close();
  }
}

/**
 * The running bridge tells a pairing watch where its API is, and reads that from Funnel when it
 * starts. Started before Funnel forwarded the API port, it doesn't know, and the watch would guess
 * wrong. Restarts the daemon to fix that; returns whether pairing can go on.
 */
async function bridgeKnowsAPI(config: Config, running: string | null | undefined): Promise<boolean> {
  const api = publicAPIURL(config);
  if (!api || running === undefined || api === running) return true;
  console.log(`\n  The bridge started before ${api} forwarded to it, so it doesn't know that address yet.`);
  if (await daemonServes(config)) {
    console.log("  Restarting the bridge so it uses it…");
    return (await daemon("restart", config)) === 0;
  }
  console.log("  Restart the bridge (Ctrl-C `overwatch start`, then start it again), and run `overwatch pair` again.\n");
  return false;
}

/** Whether the launchd daemon is the bridge for this config (and not, say, `overwatch start` in a terminal). */
async function daemonServes(config: Config): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  const { loaded, pid } = await daemonStatus();
  if (!loaded || !pid) return false;
  const listening = await run("lsof", ["-nP", "-t", `-iTCP:${config.listen.port}`, "-sTCP:LISTEN"]);
  return listening.ok && listening.out.split("\n").map(Number).includes(pid);
}

function printTypedSteps(address: string | undefined) {
  console.log(`  1. On the watch: Hosts → Add host, and enter${address ? "" : " this host's pairing address"}:`);
  console.log(address ? `       ${address}` : "       nothing found: set up Tailscale Funnel or secure.publicURL (see `overwatch doctor`)");
  console.log("     In the simulator: localhost");
  console.log("  2. Tap Pair. The watch shows a 12-digit code.\n");
}

/** Where watches pair from outside (see publicPairingURL in config.ts). */
function pairingURL(config: Config): string | undefined {
  return publicPairingURL(config, funnelURLs(config.secure.port, config.secure.pairPort).pair);
}

/** The running bridge's /api/health, or undefined if it isn't answering. */
/** `publicURL` is undefined for a bridge from before 0.1.5, which doesn't say. */
async function bridgeHealth(config: Config): Promise<{ publicURL?: string | null } | undefined> {
  try {
    const r = await fetch(`http://${config.listen.hostname}:${config.listen.port}/api/health`, { signal: AbortSignal.timeout(2000) });
    if (!r.ok) return undefined;
    const body = (await r.json()) as { publicURL?: string | null };
    return { publicURL: body.publicURL };
  } catch {
    return undefined;
  }
}

/** The public mTLS address watches should use: the configured one, else what Funnel forwards to the API port. */
function publicAPIURL(config: Config, funnel = funnelURLs(config.secure.port, config.secure.pairPort)): string | undefined {
  return config.secure.publicURL ?? funnel.api;
}

// ---- doctor ------------------------------------------------------------------

type Status = "ok" | "warn" | "fail";

function report(status: Status, what: string, fix?: string) {
  if (status === "warn" && !fix) {
    console.log(`  - ${what}`);
    return;
  }
  const icon = status === "ok" ? "✓" : status === "warn" ? "!" : "✗";
  if (status === "fail") failures++;
  console.log(`  ${icon} ${what}`);
  if (fix && status !== "ok") for (const line of fix.split("\n")) console.log(`      → ${line}`);
}

function mode(path: string) {
  return statSync(path).mode & 0o777;
}

/** TLS-connect and return the SHA-256 of the certificate the server presents. */
function serverFingerprint(host: string, port: number): Promise<{ fp?: string; error?: string }> {
  return new Promise((resolve) => {
    const sock = connect({ host, port, servername: isIP(host) ? undefined : host, rejectUnauthorized: false, timeout: 4000 });
    sock.once("secureConnect", () => {
      const raw = sock.getPeerCertificate()?.raw;
      resolve(raw?.length ? { fp: createHash("sha256").update(raw).digest("hex") } : { error: "no certificate presented" });
      sock.destroy();
    });
    sock.once("timeout", () => {
      resolve({ error: "timed out" });
      sock.destroy();
    });
    sock.once("error", (e) => resolve({ error: e.message }));
  });
}

async function httpOk(url: string) {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(3000) })).ok;
  } catch {
    return false;
  }
}

function run(cmd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) =>
    execFile(cmd, args, { timeout: 5000 }, (err, stdout, stderr) => resolve({ ok: !err, out: (stdout || stderr).trim() })),
  );
}

async function doctor(): Promise<boolean> {
  console.log("\nAgentOverwatch doctor\n");

  const [maj = 0, min = 0] = process.versions.node.split(".").map(Number);
  report(maj > 22 || (maj === 22 && min >= 18) ? "ok" : "fail", `Node.js ${process.versions.node}`, "Install Node.js 22.18 or newer.");

  let config: Config;
  try {
    config = loadConfig().config;
    report("ok", `Config ${configPath()}`);
    report(mode(configPath()) === 0o600 ? "ok" : "warn", "Config is private (0600)", `chmod 600 ${configPath()}`);
  } catch (e) {
    report("fail", `Config ${configPath()}`, String((e as Error).message));
    return false;
  }
  report(
    config.agents.length ? "ok" : "warn",
    `${config.agents.length} agent(s), ${config.directories.length} director${config.directories.length === 1 ? "y" : "ies"}`,
    "Add agents to the config, and directories with `overwatch dirs add`.",
  );
  if (config.push) {
    const problems = checkPushConfig(config.push);
    report(problems.length ? "fail" : "ok", "Apple push", problems.join("; ") || undefined);
  } else if (relayURL(config)) {
    // No key of your own: push goes through the relay, to watches that registered with it.
    const watches = new PushRegistry(overwatchHome()).list().filter((r) => r.relayHandle).length;
    report(
      watches ? "ok" : "warn",
      watches
        ? `Apple push via the AgentOverwatch relay (${watches} watch${watches === 1 ? "" : "es"})`
        : "Apple push via the AgentOverwatch relay, but no watch has registered yet",
      "Open AgentOverwatch on your watch, so it registers for notifications.",
    );
  } else {
    report(
      "warn",
      "Apple push is off; notifications wait for background refresh (~15 min)",
      "See README → Instant notifications, or set notify.ntfyUrl.",
    );
  }

  const pki = join(overwatchHome(), "pki");
  if (existsSync(join(pki, "ca.key"))) {
    const priv = mode(pki) === 0o700 && mode(join(pki, "ca.key")) === 0o600 && mode(join(pki, "server.key")) === 0o600;
    report(priv ? "ok" : "warn", "Bridge CA and keys are private", `chmod 700 ${pki} && chmod 600 ${pki}/*.key`);
  } else {
    report("warn", "Bridge CA not created yet", "It's created the first time you run: overwatch start");
  }
  const serverCrt = join(pki, "server.crt");
  const ourFp = existsSync(serverCrt)
    ? createHash("sha256")
        .update(new X509Certificate(readFileSync(serverCrt)).raw)
        .digest("hex")
    : undefined;

  const localUp = await httpOk(`http://${config.listen.hostname}:${config.listen.port}/api/health`);
  const d = process.platform === "darwin" ? await daemonStatus() : undefined;
  const how = d?.loaded ? `as a daemon${d.pid ? `, pid ${d.pid}` : ""}` : "in the foreground";
  report(
    localUp ? "ok" : "fail",
    localUp
      ? `Bridge is running ${how} (local API on port ${config.listen.port})`
      : `Bridge is running (local API on port ${config.listen.port})`,
    d?.loaded
      ? "The daemon is loaded but the bridge isn't answering. Check: overwatch daemon logs"
      : "Start it in the background: overwatch daemon start\n(or in the foreground: overwatch start)",
  );
  if (localUp) {
    const host = config.secure.hostname === "0.0.0.0" ? "127.0.0.1" : config.secure.hostname;
    for (const [label, port] of [
      ["mTLS API", config.secure.port],
      ["Pairing", config.secure.pairPort],
    ] as const) {
      const r = await serverFingerprint(host, port);
      report(
        !!r.fp && r.fp === ourFp ? "ok" : "fail",
        `${label} listening on port ${port}`,
        r.error ?? "It's serving an unexpected certificate. Restart the bridge.",
      );
    }
  }

  const devices = new DeviceRegistry(overwatchHome()).list();
  report(devices.length ? "ok" : "warn", `${devices.length} paired device(s)`, "Pair your watch: overwatch pair");

  // Without secure.publicURL, the bridge uses whatever Tailscale Funnel forwards to it; check that.
  const funnel = funnelURLs(config.secure.port, config.secure.pairPort);
  if (!config.secure.publicURL && funnel.api) {
    config.secure.publicURL = funnel.api;
    report("ok", `Public URL from Tailscale Funnel: ${funnel.api}`);
  }

  if (!localUp) {
    report("warn", "Skipped the public URL checks because the bridge isn't running");
  } else if (!config.secure.publicURL) {
    // A watch can't use the bridge without a public API address, even if pairing is public.
    const status = funnelStatus();
    const plan = pickFunnelPorts(status, config.secure.port, config.secure.pairPort);
    const steps = plan?.commands.length
      ? `Run \`overwatch pair\`, which sets up Tailscale Funnel, or yourself:\n${plan.commands.map((c) => `tailscale ${c.join(" ")}`).join("\n")}\noverwatch daemon restart`
      : "Run `overwatch pair`, which sets up Tailscale Funnel.";
    report(
      "fail",
      funnel.pair
        ? `Funnel forwards pairing (${funnel.pair}) but not the bridge's API (port ${config.secure.port}), so watches can pair but not connect`
        : "No public URL, so your watch can't reach the bridge",
      `${steps}\nNot using Tailscale? Set "secure": { "publicURL": "https://<your-public-name>" } in the config.`,
    );
  } else {
    const running = (await bridgeHealth(config))?.publicURL;
    if (running !== undefined && running !== config.secure.publicURL)
      report(
        "fail",
        `The running bridge doesn't know its public URL ${config.secure.publicURL} (it started before that was set up)`,
        "overwatch daemon restart\nThen pair any watch you paired since: overwatch pair",
      );
    const api = new URL(config.secure.publicURL);
    const pair = new URL(publicPairingURL(config, funnel.pair)!);
    const checks = [
      ["Public mTLS URL", api, config.secure.port],
      ["Public pairing URL", pair, config.secure.pairPort],
    ] as const;
    for (const [label, u, localPort] of checks) {
      const p = Number(u.port || 443);
      const r = await serverFingerprint(u.hostname, p);
      const forward = `tailscale funnel --bg --tcp=${p} tcp://localhost:${localPort}`;
      if (r.error)
        report("fail", `${label} https://${u.hostname}:${p} is unreachable (${r.error})`, `Check your ingress, e.g.\n${forward}`);
      else if (r.fp !== ourFp)
        report(
          "fail",
          `${label} https://${u.hostname}:${p} shows a different certificate`,
          `Your ingress is handling TLS itself. Forward raw TCP instead:\n${forward}   (not plain \`tailscale funnel ${p}\`)`,
        );
      else report("ok", `${label} https://${u.hostname}:${p} reaches this bridge`);
    }
  }

  report(
    readLinearKey() ? "ok" : "warn",
    readLinearKey() ? "Linear: logged in" : "Linear isn't set up (optional)",
    "overwatch linear login",
  );
  const ghOk = await new GitHubSource(() => config.directories).checkAuth();
  report(
    ghOk ? "ok" : "warn",
    ghOk ? "GitHub: gh is logged in" : "GitHub isn't set up (optional)",
    "Install the GitHub CLI (https://cli.github.com), then: gh auth login",
  );

  // Funnel settings persist, but only work while Tailscale runs: after a reboot that means "Launch at login".
  if (process.platform === "darwin" && config.secure.publicURL?.includes(".ts.net")) {
    for (const domain of ["io.tailscale.ipn.macsys", "io.tailscale.ipn.macos"]) {
      const pref = await run("defaults", ["read", domain, "TailscaleStartOnLogin"]);
      if (!pref.ok) continue;
      report(
        pref.out.trim() === "1" ? "ok" : "warn",
        "Tailscale launches at login",
        "Without it, Funnel (and your watch's connection) is down after a reboot until you open Tailscale.\nTailscale menu bar icon → Settings → Launch at login.",
      );
      break;
    }
  }

  const ts = await run("tailscale", ["funnel", "status"]);
  if (ts.ok && ts.out) {
    console.log("\n  Tailscale funnel status:");
    for (const line of ts.out.split("\n").slice(0, 12)) console.log(`      ${line}`);
  }

  console.log(failures ? `\n${failures} problem(s) found.\n` : "\nAll good.\n");
  return failures === 0;
}
