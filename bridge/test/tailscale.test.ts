import { describe, test } from "node:test";
import { funnelURLs, pickFunnelPorts } from "../src/tailscale.ts";
import { expect } from "./expect.ts";

describe("pickFunnelPorts", () => {
  test("uses 443 and 8443 when Funnel is unused", () => {
    expect(pickFunnelPorts(undefined, 7879, 7880)).toEqual({ api: 443, pair: 8443 });
    expect(pickFunnelPorts({}, 7879, 7880)).toEqual({ api: 443, pair: 8443 });
  });

  test("keeps ports that already forward to the bridge", () => {
    const status = { TCP: { "10000": { TCPForward: "127.0.0.1:7879" }, "443": { TCPForward: "127.0.0.1:7880" } } };
    expect(pickFunnelPorts(status, 7879, 7880)).toEqual({ api: 10000, pair: 443 });
  });

  test("skips ports used for something else", () => {
    const status = { TCP: { "443": { TCPForward: "127.0.0.1:3000" } } };
    expect(pickFunnelPorts(status, 7879, 7880)).toEqual({ api: 8443, pair: 10000 });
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
