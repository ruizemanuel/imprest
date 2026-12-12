import { describe, expect, it } from "vitest";

import { parseAmount, parseDuration, parseOutRef, parsePayee } from "./commands.js";
import { ADA, ADDRESSES, USDM } from "./testing/fixture.js";

const USDM_UNIT = USDM.policyId + USDM.assetName;
const TX_HASH = "ab".repeat(32);

describe("the values the CLI reads from its arguments", () => {
  it("reads an amount of ADA, of lovelace or of a token by its unit", () => {
    expect(parseAmount("ada=1.5")).toEqual({ asset: ADA, amount: 1_500_000n });
    expect(parseAmount("ada=500")).toEqual({ asset: ADA, amount: 500_000_000n });
    expect(parseAmount("ada=0.000001")).toEqual({ asset: ADA, amount: 1n });
    expect(parseAmount("lovelace=42")).toEqual({ asset: ADA, amount: 42n });
    expect(parseAmount(`${USDM_UNIT}=7`)).toEqual({ asset: USDM, amount: 7n });
    expect(parseAmount(`${USDM.policyId}=7`)).toEqual({
      asset: { policyId: USDM.policyId, assetName: "" },
      amount: 7n,
    });
    for (const refused of [
      "ada=1.0000001",
      "ada=-1",
      "ada=",
      "ada",
      "lovelace=1.5",
      "usdm=5",
      `${USDM_UNIT}0=1`,
      `${USDM_UNIT}=1.5`,
    ]) {
      expect(() => parseAmount(refused)).toThrow(`"${refused}" is not an amount`);
    }
  });

  it("reads a duration with its unit", () => {
    expect(parseDuration("500ms")).toBe(500);
    expect(parseDuration("90s")).toBe(90_000);
    expect(parseDuration("10m")).toBe(600_000);
    expect(parseDuration("2h")).toBe(7_200_000);
    expect(parseDuration("31d")).toBe(2_678_400_000);
    for (const refused of ["10", "1.5h", "m", "-1s", "10w", "99999999999999999d"]) {
      expect(() => parseDuration(refused)).toThrow(`"${refused}" is not a duration`);
    }
  });

  it("reads an output reference, and a payee with the amounts it is paid", () => {
    expect(parseOutRef(`${TX_HASH}#3`)).toEqual({ txHash: TX_HASH, outputIndex: 3 });
    for (const refused of ["ab#1", TX_HASH, `${TX_HASH}#x`, `${TX_HASH}#-1`]) {
      expect(() => parseOutRef(refused)).toThrow(`"${refused}" is not an output reference`);
    }
    expect(parsePayee(`  ${ADDRESSES.vendor}  ada=5 lovelace=1 `)).toEqual({
      address: ADDRESSES.vendor,
      assets: [
        { asset: ADA, amount: 5_000_000n },
        { asset: ADA, amount: 1n },
      ],
    });
    expect(() => parsePayee(ADDRESSES.vendor)).toThrow(
      `"${ADDRESSES.vendor}" names no amount: give it as "<address> <amount>..."`,
    );
    expect(() => parsePayee("nowhere ada=1")).toThrow(`"nowhere" is not a bech32 address`);
  });
});
