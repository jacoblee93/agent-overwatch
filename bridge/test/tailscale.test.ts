import { describe, test } from "node:test";
import { funnelPortUse, funnelURLs, pickFunnelPorts } from "../src/tailscale.ts";
import { expect } from "./expect.ts";

describe("pickFunnelPorts", () => {
  test("uses 443 and 8443 when Funnel is unused", () => {
    const both = {
      api: 443,
      pair: 8443,
      commands: [
        ["funnel", "--bg", "--tcp=443", "tcp://localhost:7879"],
        ["funnel", "--bg", "--tcp=8443", "tcp://localhost:7880"],
      ],
    };
    expect(pickFunnelPorts(undefined, 7879, 7880)).toEqual(both);
    expect(pickFunnelPorts({}, 7879, 7880)).toEqual(both);
  });

  test("keeps ports that already forward to the bridge", () => {
    const status = { TCP: { "10000": { TCPForward: "127.0.0.1:7879" }, "443": { TCPForward: "127.0.0.1:7880" } } };
    expect(pickFunnelPorts(status, 7879, 7880)).toEqual({ api: 10000, pair: 443, commands: [] });
  });

  test("skips ports used for something else", () => {
    const status = { TCP: { "443": { TCPForward: "127.0.0.1:3000" } } };
    expect(pickFunnelPorts(status, 7879, 7880)?.api).toBe(8443);
    expect(pickFunnelPorts(status, 7879, 7880)?.pair).toBe(10000);
  });

  test("adds only the API when pairing is public and tailscale serve has 443", () => {
    // Funnel already forwards 8443 to pairing; 443 serves another app on the tailnet.
    const status = {
      TCP: { "443": { HTTPS: true }, "8443": { TCPForward: "localhost:7880" } },
      Web: { "mac.tail1.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3773" } } } },
      AllowFunnel: { "mac.tail1.ts.net:8443": true },
    };
    expect(pickFunnelPorts(status, 7879, 7880)).toEqual({
      api: 10000,
      pair: 8443,
      commands: [["funnel", "--bg", "--tcp=10000", "tcp://localhost:7879"]],
    });
    expect(funnelPortUse(status, 443)).toBe("tailscale serve");
    expect(funnelPortUse(status, 8443)).toBe("localhost:7880");
    expect(funnelPortUse(status, 10000)).toBe(undefined);
  });

  test("counts a web handler without a TCP entry as taken", () => {
    const status = { Web: { "mac.tail1.ts.net:443": {} } };
    expect(pickFunnelPorts(status, 7879, 7880)?.api).toBe(8443);
  });

  test("gives up when no allowed port is free", () => {
    const status = {
      TCP: { "443": { TCPForward: "127.0.0.1:1" }, "8443": { TCPForward: "127.0.0.1:2" }, "10000": { TCPForward: "127.0.0.1:3" } },
    };
    expect(pickFunnelPorts(status, 7879, 7880)).toBe(undefined);
  });
});

describe("funnelURLs", () => {
  test("maps Funnel's forwards to the bridge's public URLs", () => {
    const status = {
      TCP: { "443": { TCPForward: "127.0.0.1:7879" }, "8443": { TCPForward: "127.0.0.1:7880" } },
      AllowFunnel: { "mac.tail1.ts.net:443": true, "mac.tail1.ts.net:8443": true },
    };
    expect(funnelURLs(7879, 7880, status)).toEqual({ api: "https://mac.tail1.ts.net", pair: "https://mac.tail1.ts.net:8443" });
  });
});
