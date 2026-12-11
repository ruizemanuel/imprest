import { deserializeAddress, resolveScriptHash } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { quorumAddress, quorumCredential, quorumRewardAddress, quorumScript } from "./quorum.js";

const [a, b, c] = ["11", "22", "33"].map((byte) => byte.repeat(28)) as [string, string, string];

describe("quorum", () => {
  it("is a native script whose hash is the credential and the reward account", () => {
    const q = { members: [a, b, c], threshold: 2 };
    const { cbor, hash } = quorumScript(q);

    expect(resolveScriptHash(cbor)).toBe(hash);
    expect(quorumCredential(q)).toEqual({ kind: "script", hash });
    expect(deserializeAddress(quorumRewardAddress(q, 0)).scriptHash).toBe(hash);
    expect(quorumRewardAddress(q, 0).startsWith("stake_test1")).toBe(true);
    expect(quorumRewardAddress(q, 1).startsWith("stake1")).toBe(true);
  });

  it("receives at the enterprise address of its script, which stakes with no credential", () => {
    const q = { members: [a, b, c], threshold: 2 };
    expect(deserializeAddress(quorumAddress(q, 0))).toMatchObject({
      scriptHash: quorumScript(q).hash,
      stakeCredentialHash: "",
      stakeScriptCredentialHash: "",
    });
    expect(quorumAddress(q, 0).startsWith("addr_test1w")).toBe(true);
    expect(quorumAddress(q, 1).startsWith("addr1w")).toBe(true);
  });

  it("binds the threshold into the script", () => {
    expect(quorumScript({ members: [a, b, c], threshold: 2 }).hash).not.toBe(
      quorumScript({ members: [a, b, c], threshold: 1 }).hash,
    );
  });

  it("rejects a repeated member, which would let one signature count twice", () => {
    expect(() => quorumScript({ members: [a, a, b], threshold: 2 })).toThrow(/unique/);
  });

  it("rejects a threshold of 0 or above the number of members", () => {
    expect(() => quorumScript({ members: [a, b], threshold: 0 })).toThrow(/threshold/);
    expect(() => quorumScript({ members: [a, b], threshold: 3 })).toThrow(/threshold/);
    expect(() => quorumScript({ members: [a, b], threshold: 1.5 })).toThrow(/threshold/);
  });

  it("rejects a member that is not a payment key hash", () => {
    expect(() => quorumScript({ members: [a, "abc"], threshold: 1 })).toThrow(/key hash/);
    expect(() => quorumScript({ members: [], threshold: 1 })).toThrow(/at least one member/);
  });
});
