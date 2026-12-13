import { readFileSync } from "node:fs";
import path from "node:path";

import { addWitnesses, core, signedKeyHashes, toMeshUtxo } from "@meshsdk/core";
import {
  type AttackContext,
  ATTACKS,
  type AttackOutcome,
  type Cip30Api,
  OtherTestnetError,
  WrongNetworkError,
} from "imprest-off-chain";
import { describe, expect, it } from "vitest";

import {
  attackContext,
  headingAnchor,
  HOT_KEY_FILE,
  hotKeyOf,
  keyFileWallet,
  placeText,
  specLink,
  verdictOf,
} from "./attack-view";
import { DEPLOYED } from "./deployments";

const SPEC = readFileSync(path.resolve(import.meta.dirname, "../../../spec/imprest.md"), "utf8");
const KEY = `5820${"7a".repeat(32)}`;
const KEY_FILE = JSON.stringify({
  type: "PaymentSigningKeyShelley_ed25519",
  description: "Payment Signing Key",
  cborHex: KEY,
});
const BUDGET = "7deffcb73a0aec0733cd5bdb59929b8245376a1ad72fc288bb9a0d49";
const FUNDED_TX = "4f".repeat(32);
const d = DEPLOYED.open;

const refused = (name: "budget_policy" | "funded_deposit", purpose: string): AttackOutcome => ({
  rejected: true,
  walletUtxo: { txHash: "ab".repeat(32), outputIndex: 0 },
  script: { hash: BUDGET, name, purpose },
  message: "The PlutusV3 script failed",
});

describe("the Break it page's text", () => {
  it("links each attack to a heading of the spec that exists", () => {
    const anchors = [...SPEC.matchAll(/^#{1,6} (.+)$/gm)].map(([, heading]) => headingAnchor(heading!));
    expect(anchors).toContain("72-budget_policy-on-pay");
    for (const section of [...new Set(ATTACKS.map(({ spec }) => spec)), "9.2"]) {
      const { href, text } = specLink(section);
      expect(href).toMatch(/^https:\/\/github\.com\/ruizemanuel\/imprest\/blob\/main\/spec\/imprest\.md#/);
      expect(anchors).toContain(href.split("#")[1]);
      expect(text).toMatch(new RegExp(`^§${section.replace(".", "\\.")} `));
    }
    expect(() => specLink("4.4")).toThrow(/no section 4\.4/);
  });

  it("says whether the expected script refused the attack, and what the reread found", () => {
    expect(verdictOf(refused("budget_policy", "RewardingScript"), "budget_policy")).toEqual({
      tone: "refused",
      text: "Refused by budget_policy as it checked its zero withdrawal.",
    });
    expect(verdictOf(refused("budget_policy", "RewardingScript"), "funded_deposit").tone).toBe(
      "other-script",
    );
    expect(verdictOf({ rejected: false, txHash: "cd".repeat(32) }, "budget_policy").tone).toBe(
      "accepted",
    );
    expect(placeText({ wallet: true, collateral: true })).toBe(
      "Read again from preprod: The account's UTxO that the forgery tried to spend is still " +
        "unspent, and your collateral is still in your wallet.",
    );
  });

  it("reads the published key file and refuses anything else", () => {
    expect(hotKeyOf(KEY_FILE)).toBe(KEY);
    expect(() => hotKeyOf("not json")).toThrow(`${HOT_KEY_FILE} is not JSON`);
    expect(() => hotKeyOf(JSON.stringify({ type: "StakeSigningKeyShelley_ed25519", cborHex: KEY }))).toThrow(
      /not a cardano-cli payment signing key/,
    );
    expect(() => hotKeyOf(JSON.stringify({ type: "PaymentSigningKeyShelley_ed25519", cborHex: "5820ab" }))).toThrow(
      /not 32 bytes/,
    );
  });

  it("checks the visitor's wallet is on preprod before any attack is built", async () => {
    const address = core.Address.fromBech32(d.budgetParams.feeAddress);
    const funded = new core.TransactionUnspentOutput(
      new core.TransactionInput(core.TransactionId(FUNDED_TX), 0n),
      new core.TransactionOutput(address, new core.Value(20_000_000n)),
    ).toCbor();
    const visitor = (networkId: number): Cip30Api => ({
      getNetworkId: async () => networkId,
      getChangeAddress: async () => address.toBytes(),
      getUtxos: async () => [funded],
      signTx: async () => {
        throw new Error("not asked to sign");
      },
    });
    const chain = (known: string[]) =>
      ({
        get: async () => ({ time: 1_800_000_000, slot: 100 }),
        fetchUTxOs: async (txHash: string) => {
          if (known.includes(txHash)) return [toMeshUtxo(funded)];
          throw JSON.stringify({ data: { status_code: 404 }, headers: {}, status: 404 });
        },
      }) as unknown as AttackContext["provider"];

    await expect(attackContext(chain([]), d, visitor(0), KEY)).rejects.toThrow(OtherTestnetError);
    await expect(attackContext(chain([]), d, visitor(0), KEY)).rejects.toThrow(/switch it to preprod/);
    await expect(attackContext(chain([FUNDED_TX]), d, visitor(1), KEY)).rejects.toThrow(WrongNetworkError);

    const ctx = await attackContext(chain([FUNDED_TX]), d, visitor(0), KEY);
    expect(ctx.collateral.input).toEqual({ txHash: FUNDED_TX, outputIndex: 0 });
    expect(ctx).toMatchObject({ network: "preprod", d });
    expect(await ctx.hotKey.getChangeAddress()).toBe(await (await keyFileWallet(KEY)).getChangeAddress());
  });

  it("makes a wallet of the key that lives at its enterprise address and signs with it", async () => {
    const wallet = await keyFileWallet(KEY);
    const address = core.Address.fromString(await wallet.getChangeAddress());
    const props = address?.getProps();
    expect(props?.delegationPart).toBeUndefined();
    const key = String(props?.paymentPart?.hash);
    const tx =
      "84a300d9010281825820" +
      "00".repeat(32) +
      "00018182581d60" +
      key +
      "1a000f4240021a0002a030a0f5f6";
    const signer = wallet as { signTxWitnesses(tx: string): Promise<string> };
    expect(await signedKeyHashes(await addWitnesses(tx, await signer.signTxWitnesses(tx)))).toEqual([key]);
  });
});
