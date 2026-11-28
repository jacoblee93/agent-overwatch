import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { agentKind, updateConfigFile } from "../src/config.ts";
import { expect } from "./expect.ts";

describe("config directories", () => {
  const home = mkdtempSync(join(tmpdir(), "ow-config-"));
  const prev = process.env.OVERWATCH_HOME;
  process.env.OVERWATCH_HOME = home;
  after(() => {
    if (prev === undefined) delete process.env.OVERWATCH_HOME;
    else process.env.OVERWATCH_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  });
  const file = join(home, "config.json");

  test("updateConfigFile edits the file as written", () => {
    writeFileSync(file, JSON.stringify({ token: "t".repeat(32), directories: [{ id: "home", name: "Home", path: home }] }));
    updateConfigFile((c) => c.directories.push({ id: "proj", name: "proj", path: tmpdir() }));
    const raw = JSON.parse(readFileSync(file, "utf8"));
    expect(raw.directories.map((d: { id: string }) => d.id)).toEqual(["home", "proj"]);
    expect(raw.listen).toBeUndefined(); // defaults aren't written back
  });

  test("refuses edits that make the config invalid", () => {
    const before = readFileSync(file, "utf8");
    assert.throws(() => updateConfigFile((c) => c.directories.push({ id: "bad", name: "x", path: "relative/path" })));
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  test("agentKind recognizes agents by command", () => {
    const k = (command: string, ...args: string[]) => agentKind({ id: "x", name: "x", command, args });
    expect(k("npx", "-y", "@agentclientprotocol/claude-agent-acp")).toBe("claude");
    expect(k("dcode", "--acp")).toBe("deepagents");
    expect(k("ssh", "box", "dcode", "--acp")).toBe("deepagents");
    expect(k("/usr/local/bin/node", "/x/dist/mock-agent.js")).toBe("mock");
    expect(k("codex-acp")).toBe("codex");
    expect(k("my-agent")).toBe("other");
  });
});

describe("tailscale funnel", async () => {
  const { funnelURLs } = await import("../src/tailscale.ts");
  test("finds the public URLs Funnel forwards to the bridge's ports", () => {
    const status = {
      TCP: { "443": { TCPForward: "localhost:7879" }, "8443": { TCPForward: "localhost:7880" }, "10000": { TCPForward: "localhost:3000" } },
      AllowFunnel: { "mac.tail.ts.net:443": true, "mac.tail.ts.net:8443": true, "mac.tail.ts.net:10000": true },
    };
    expect(funnelURLs(7879, 7880, status)).toEqual({ api: "https://mac.tail.ts.net", pair: "https://mac.tail.ts.net:8443" });
    expect(funnelURLs(7879, 7880, { ...status, AllowFunnel: {} })).toEqual({});
    expect(funnelURLs(7879, 7880, {})).toEqual({});
  });

  test("any Funnel ports work: the QR code carries the pairing port unless it's 8443", async () => {
    const { pairingAddress } = await import("../src/pairing.ts");
    const { publicPairingURL } = await import("../src/config.ts");
    const base = { secure: { hostname: "127.0.0.1", port: 7879, pairPort: 7880 } } as any;
    // The API on 10000 (443 taken), pairing on the usual 8443.
    const moved = funnelURLs(7879, 7880, {
      TCP: { "10000": { TCPForward: "localhost:7879" }, "8443": { TCPForward: "localhost:7880" } },
      AllowFunnel: { "mac.tail.ts.net:10000": true, "mac.tail.ts.net:8443": true },
    });
    expect(moved).toEqual({ api: "https://mac.tail.ts.net:10000", pair: "https://mac.tail.ts.net:8443" });
    expect(pairingAddress(publicPairingURL(base, moved.pair)!)).toBe("mac.tail.ts.net");
    // Swapped: pairing on 443, which a URL leaves implicit but the watch needs spelled out.
    const swapped = funnelURLs(7879, 7880, {
      TCP: { "8443": { TCPForward: "localhost:7879" }, "443": { TCPForward: "localhost:7880" } },
      AllowFunnel: { "mac.tail.ts.net:8443": true, "mac.tail.ts.net:443": true },
    });
    expect(pairingAddress(publicPairingURL(base, swapped.pair)!)).toBe("mac.tail.ts.net:443");
    expect(pairingAddress("https://mac.tail.ts.net:10000")).toBe("mac.tail.ts.net:10000");
    // Funnel's answer wins over a guess from secure.publicURL.
    const withURL = { secure: { ...base.secure, publicURL: "https://mac.tail.ts.net" } } as any;
    expect(publicPairingURL(withURL, "https://mac.tail.ts.net:10000")).toBe("https://mac.tail.ts.net:10000");
    expect(publicPairingURL(withURL)).toBe("https://mac.tail.ts.net:8443");
    expect(publicPairingURL({ secure: { ...base.secure, publicURL: "https://1.2.3.4:7879" } } as any)).toBe("https://1.2.3.4:7880");
    expect(publicPairingURL(base)).toBeUndefined();
  });
});
