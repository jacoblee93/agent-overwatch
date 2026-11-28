/** A tiny `expect` on top of node:assert, so tests read the same as before. */
import assert from "node:assert/strict";

export function expect(actual: any) {
  return {
    toBe: (expected: unknown) => assert.strictEqual(actual, expected),
    toEqual: (expected: unknown) => assert.deepStrictEqual(actual, expected),
    toContain: (item: unknown) =>
      assert.ok(actual?.includes?.(item), `expected ${JSON.stringify(actual)} to contain ${JSON.stringify(item)}`),
    toBeGreaterThan: (n: number) => assert.ok(actual > n, `expected ${actual} > ${n}`),
    toBeLessThan: (n: number) => assert.ok(actual < n, `expected ${actual} < ${n}`),
    toBeUndefined: () => assert.strictEqual(actual, undefined),
  };
}
