import { describe, test } from "node:test";
import { qrMatrix, qrSvg, qrTerminal } from "../src/qr.ts";
import { expect } from "./expect.ts";

const rows = (m: boolean[][]) => m.map((r) => r.map((d) => (d ? "1" : "0")).join(""));

describe("qr", () => {
  // Verified to decode with Apple's CoreImage QR detector (see the commit that added this).
  test("a known code, module for module", () => {
    expect(rows(qrMatrix("hi")).join(",")).toBe(
      "111111100111101111111,100000100110101000001,101110101101101011101,101110101100101011101,101110101001101011101,100000101100101000001,111111101010101111111,000000001011100000000,101111100000101111100,011101010010100100001,001100110101010011110,111010000100000110100,111010100001010010101,000000001001111001001,111111100010101100010,100000101111111001001,101110101000100100100,101110101110100100100,101110101001010011100,100000100110000110100,111111101011010011110",
    );
  });

  test("picks the smallest version that fits, up to version 10", () => {
    const version = (n: number) => (qrMatrix("x".repeat(n)).length - 17) / 4;
    expect([version(2), version(48), version(100), version(150), version(200)]).toEqual([1, 4, 6, 8, 10]);
    let threw = false;
    try {
      qrMatrix("x".repeat(300));
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
  });

  test("level L makes a smaller code for the same text (a typical pairing link fits version 4)", () => {
    const link = "agentoverwatch://pair?h=my-macbook--a1b2c3d4e5.tail0a1b2.ts.net&c=938274615203";
    expect([qrMatrix(link, "M").length, qrMatrix(link, "L").length]).toEqual([37, 33]);
  });

  test("finder patterns in three corners", () => {
    const m = rows(qrMatrix("agentoverwatch://pair?h=example.ts.net&c=123456789012&n=Mac"));
    const n = m.length;
    for (const [x, y] of [
      [0, 0],
      [n - 7, 0],
      [0, n - 7],
    ] as const) {
      expect(m[y]!.slice(x, x + 7)).toBe("1111111");
      expect(m[y + 1]!.slice(x, x + 7)).toBe("1000001");
      expect(m[y + 3]!.slice(x, x + 7)).toBe("1011101");
    }
  });

  test("terminal rendering: background colours, a line per row, two cells per module, 4-module quiet zone", () => {
    const lines = qrTerminal("hi").split("\n");
    expect(lines.length).toBe(21 + 8);
    expect(lines[0]).toBe(`\x1b[107m${"  ".repeat(29)}\x1b[0m`);
    // Row 4 starts the top-left finder: quiet zone, then 7 dark modules.
    expect(lines[4]!.startsWith(`\x1b[107m${"  ".repeat(4)}\x1b[40m${"  ".repeat(7)}`)).toBe(true);
  });

  test("svg: one square per dark module, on white", () => {
    const svg = qrSvg("hi");
    expect(svg).toContain('viewBox="0 0 29 29"');
    expect(svg.split("h1v1h-1z").length - 1).toBe(qrMatrix("hi").flat().filter(Boolean).length);
  });
});
