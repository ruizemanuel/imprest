import { DEFAULT_PROTOCOL_PARAMETERS, type Protocol } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { minFee } from "./txbuild.js";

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
