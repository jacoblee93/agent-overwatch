/**
 * `overwatch daemon …` — run the bridge in the background as a macOS
 * LaunchAgent, so it survives closed terminals and starts at login.
 * `overwatch start` stays the foreground mode.
 */
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { type Config, overwatchHome } from "./config.ts";

const LABEL = process.env.OVERWATCH_DAEMON_LABEL ?? "dev.agentoverwatch.bridge";
const MAX_LOG_BYTES = 5 * 1024 * 1024;

export const daemonLogPath = () => join(overwatchHome(), "bridge.log");
const plistPath = () => join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
const domain = () => `gui/${userInfo().uid}`;

function launchctl(args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) =>
    execFile("launchctl", args, (err, stdout, stderr) => {
      const code = !err ? 0 : typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1;
      resolve({ code, out: `${stdout}${stderr}`.trim() });
    }),
  );
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** Single-quote for POSIX shells. */
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

function plist(): string {
  // Run through the user's login + interactive shell so agents get the same
  // environment (API keys, PATH) as a terminal would.
  const shell = process.env.SHELL && existsSync(process.env.SHELL) ? process.env.SHELL : "/bin/zsh";
  const cli = realpathSync(process.argv[1]!);
  const command = `exec ${sq(process.execPath)} ${sq(cli)} start`;
  const env: Record<string, string> = {};
  for (const k of [
    "OVERWATCH_HOME",
    "OVERWATCH_PORT",
    "OVERWATCH_SECURE_PORT",
    "OVERWATCH_PAIR_PORT",
    "OVERWATCH_HOSTNAME",
    "OVERWATCH_SECURE_HOSTNAME",
    "OVERWATCH_LOG_REQUESTS",
  ]) {
    if (process.env[k]) env[k] = process.env[k]!;
  }
  const envXml = Object.keys(env).length
    ? `  <key>EnvironmentVariables</key>\n  <dict>\n${Object.entries(env)
        .map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`)
        .join("\n")}\n  </dict>\n`
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(shell)}</string>
    <string>-lic</string>
    <string>${xml(command)}</string>
  </array>
  <key>WorkingDirectory</key><string>${xml(homedir())}</string>
${envXml}  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${xml(daemonLogPath())}</string>
  <key>StandardErrorPath</key><string>${xml(daemonLogPath())}</string>
</dict>
</plist>
`;
}

export interface DaemonStatus {
  installed: boolean;
  loaded: boolean;
  pid?: number;
  lastExit?: string;
}

export async function daemonStatus(): Promise<DaemonStatus> {
  const installed = existsSync(plistPath());
  const r = await launchctl(["print", `${domain()}/${LABEL}`]);
  if (r.code !== 0) return { installed, loaded: false };
  const pid = /^\s*pid = (\d+)/m.exec(r.out)?.[1];
  const lastExit = /last exit code = ([^\n]+)/.exec(r.out)?.[1]?.trim();
  return { installed, loaded: true, pid: pid ? Number(pid) : undefined, lastExit };
}

async function bridgeAnswers(config: Config) {
  try {
    return (await fetch(`http://${config.listen.hostname}:${config.listen.port}/api/health`, { signal: AbortSignal.timeout(2000) })).ok;
  } catch {
    return false;
  }
}

async function waitForBridge(config: Config, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await bridgeAnswers(config)) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

function rotateLog() {
  const log = daemonLogPath();
  if (existsSync(log) && statSync(log).size > MAX_LOG_BYTES) renameSync(log, `${log}.1`);
  if (!existsSync(log)) writeFileSync(log, "", { mode: 0o600 });
  chmodSync(log, 0o600);
}

export async function daemon(sub: string | undefined, config: Config): Promise<number> {
  if (process.platform !== "darwin") {
    console.log("`overwatch daemon` uses launchd and is macOS-only. Elsewhere, run `overwatch start` under systemd or similar.");
    return 1;
  }
  switch (sub) {
    case "start": {
      const st = await daemonStatus();
      if (st.loaded) {
        console.log(
          `Already running in the background${st.pid ? ` (pid ${st.pid})` : ""}. Use \`overwatch daemon restart\` to restart it.`,
        );
        return 0;
      }
      if (await bridgeAnswers(config)) {
        console.log(`A bridge is already running on port ${config.listen.port}, probably \`overwatch start\` in a terminal.`);
        console.log("Stop it (Ctrl-C) and run `overwatch daemon start` again.");
        return 1;
      }
      mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
      rotateLog();
      writeFileSync(plistPath(), plist(), { mode: 0o644 });
      const r = await launchctl(["bootstrap", domain(), plistPath()]);
      if (r.code !== 0) {
        console.log(`launchctl bootstrap failed: ${r.out}`);
        return 1;
      }
      if (await waitForBridge(config, 15_000)) {
        console.log("Bridge running in the background. It starts at login and restarts if it crashes.");
      } else {
        console.log("Started, but the bridge isn't answering yet. Check: overwatch daemon logs");
      }
      console.log(`  logs:   overwatch daemon logs   (${daemonLogPath()})`);
      console.log("  stop:   overwatch daemon stop");
      return 0;
    }
    case "stop": {
      const st = await daemonStatus();
      if (st.loaded) await launchctl(["bootout", `${domain()}/${LABEL}`]);
      rmSync(plistPath(), { force: true });
      console.log(st.loaded || st.installed ? "Stopped. It won't start at login anymore." : "The bridge isn't running as a daemon.");
      return 0;
    }
    case "restart": {
      const st = await daemonStatus();
      if (!st.loaded) {
        console.log("Not running as a daemon. Start it with: overwatch daemon start");
        return 1;
      }
      rotateLog();
      await launchctl(["kickstart", "-k", `${domain()}/${LABEL}`]);
      console.log(
        (await waitForBridge(config, 15_000))
          ? "Restarted."
          : "Restarted, but the bridge isn't answering yet. Check: overwatch daemon logs",
      );
      return 0;
    }
    case "status": {
      const st = await daemonStatus();
      const up = await bridgeAnswers(config);
      if (st.loaded) console.log(`Daemon: running${st.pid ? ` (pid ${st.pid})` : " (no process right now; launchd will retry)"}`);
      else console.log(`Daemon: not running${up ? " (a bridge is running in the foreground)" : ""}`);
      console.log(`Bridge answering on port ${config.listen.port}: ${up ? "yes" : "no"}`);
      console.log(`Logs: ${daemonLogPath()}`);
      return st.loaded && up ? 0 : 1;
    }
    case "logs": {
      if (!existsSync(daemonLogPath())) {
        console.log("No daemon log yet.");
        return 1;
      }
      const tail = spawn("tail", ["-n", "50", "-f", daemonLogPath()], { stdio: "inherit" });
      await new Promise((r) => tail.on("exit", r));
      return 0;
    }
    default:
      console.log(`usage: overwatch daemon <start|stop|restart|status|logs>

  start     Run the bridge in the background (launchd); starts at login, restarts on crash
  stop      Stop it and remove it from login
  restart   Restart it (e.g. after editing the config)
  status    Is it running, and is the bridge answering?
  logs      Follow the bridge log`);
      return sub ? 1 : 0;
  }
}
