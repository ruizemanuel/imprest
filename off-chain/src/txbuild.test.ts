import { DEFAULT_PROTOCOL_PARAMETERS, output, type Protocol, spend } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { ADDRESSES } from "./testing/fixture.js";
import { minFee, replacingOne } from "./txbuild.js";

const params: Protocol = {
  ...DEFAULT_PROTOCOL_PARAMETERS,
  minFeeA: 44,
  minFeeB: 155_381,
  priceMem: 0.0577,
  priceStep: 0.0000721,
  minFeeRefScriptCostPerByte: 15,
};
const noScripts = { mem: 0n, steps: 0n };

describe("minFee", () => {
  it("charges the linear fee on the size", () => {
    expect(minFee(params, 1_000, noScripts)).toBe(44n * 1_000n + 155_381n);
  });

  it("adds the execution prices, rounded up once over their sum", () => {
    expect(minFee(params, 0, { mem: 1_000_001n, steps: 1_000_000n })).toBe(155_381n + 57_773n);
    expect(minFee(params, 0, { mem: 0n, steps: 10_000_000n })).toBe(155_381n + 721n);
  });

  it("prices reference scripts in 25 KiB tiers, each 1.2 times the last, floored", () => {
    const refFee = (bytes: number) => minFee(params, 0, noScripts, bytes) - 155_381n;
    expect(refFee(0)).toBe(0n);
    expect(refFee(25_600)).toBe(25_600n * 15n);
    expect(refFee(30_000)).toBe(25_600n * 15n + 4_400n * 18n);
    expect(refFee(51_200)).toBe(25_600n * 15n + 25_600n * 18n);
    expect(refFee(51_201)).toBe(25_600n * 15n + 25_600n * 18n + 21n);
    expect(refFee(51_205)).toBe(25_600n * 15n + 25_600n * 18n + 108n);
  });

  it("reads fractional reference script prices exactly", () => {
    const fractional = { ...params, minFeeRefScriptCostPerByte: 12.5 };
    expect(minFee(fractional, 0, noScripts, 3) - 155_381n).toBe(37n);
  });
});

describe("replacing the part a library helper attaches a script to", () => {
  const spending = (outputIndex: number) =>
    spend.pubKey({ utxo: { txHash: "ab".repeat(32), outputIndex } });
  const [first, second] = [spending(0), spending(1)];
  const payment = output({ address: ADDRESSES.vendor, value: { lovelace: 2_000_000n } });

  it("replaces the one part of its kind, in place, inside nested lists", () => {
    expect(replacingOne([[false, first], payment], "spend", second)).toEqual([second, payment]);
  });

  it("refuses a list with no part of the kind or with two", () => {
    expect(() => replacingOne([payment], "spend", second)).toThrow(/one spend part .* found 0/);
    expect(() => replacingOne([first, [payment, second]], "spend", first)).toThrow(
      /one spend part .* found 2/,
    );
  });

  it("refuses a replacement of another kind than the part it replaces", () => {
    // @ts-expect-error The replacement must have the kind it replaces.
    expect(() => replacingOne([first], "spend", payment)).toThrow(
      /spend part can only be replaced by a spend part, not output/,
    );
  });
});
