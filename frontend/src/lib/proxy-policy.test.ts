import { describe, expect, it } from "vitest";

import { isAllowed, limitText, MAX_POST_BYTES, PROXY_LIMITS, RateLimiter, upstream } from "./proxy-policy";

const WALLET =
  "addr_test1xqxjhkv822k3cw0ufzslzh34rkyhp07n6y5ce55jezvn6xmf384uw6tmwzw9k2k9649kjd5e5rxe6qp7jks3astwu5jsaftsqy";
const SETTINGS = "addr_test1wzk70zh38w2227edy4z0x35dl5trplqal69wwmsfrlyk4qqd8jy0f";
const NFT = "0d2bd98752ad1c39fc48a1f15e351d8970bfd3d1298cd292c8993d1b77616c6c6574";
const MAINNET =
  "addr1qx2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3n0d3vllmyqwsx5wktcd8cc3sq835lu7drv2xwl2wywfgse35a3x";
const REWARD = "stake_test17zrptyus2yu7kux2yp68het5cuutvrkufhy5ps9ymtfhzmc3ks38n";
const MAINNET_REWARD = "stake178phkx6acpnf78fuvxn0mkew3l0fd058hzquvz7w36x4gtcccycj5";
const TX = "3191fca2".repeat(8);
const SCRIPT = "0d2bd98752ad1c39fc48a1f15e351d8970bfd3d1298cd292c8993d1b";
const KEY = "blockfrostExampleKey0123456789";

describe("proxy policy", () => {
  it("allows only the endpoints the frontend uses", () => {
    const table: [method: string, path: string, allowed: boolean][] = [
      ["GET", "blocks/latest", true],
      ["GET", `addresses/${WALLET}/utxos/${NFT}?page=1`, true],
      ["GET", `addresses/${SETTINGS}/utxos?page=2`, true],
      ["POST", "tx/submit", true],
      ["POST", "utils/txs/evaluate/utxos", true],
      ["GET", "epochs/latest/parameters", true],
      ["GET", `accounts/${REWARD}`, true],
      ["GET", `txs/${TX}/utxos`, true],
      ["GET", `scripts/${SCRIPT}`, true],
      ["GET", `scripts/${SCRIPT}/cbor`, true],
      ["GET", `scripts/${SCRIPT}/json`, true],
      ["GET", "pools", false],
      ["GET", `accounts/${REWARD}/rewards`, false],
      ["GET", `accounts/${REWARD}/registrations?page=1&count=100`, false],
      ["GET", `accounts/${MAINNET_REWARD}`, false],
      ["GET", "epochs/latest/parameters?page=1", false],
      ["GET", "epochs/512/parameters", false],
      ["GET", `txs/${TX}`, false],
      ["GET", `txs/${TX.slice(2)}/utxos`, false],
      ["GET", `scripts/${SCRIPT}/redeemers`, false],
      ["GET", `scripts/datum/${SCRIPT}`, false],
      ["POST", "utils/txs/evaluate", false],
      ["GET", "utils/txs/evaluate/utxos", false],
      ["POST", "utils/txs/evaluate/utxos?version=6", false],
      ["GET", "tx/submit", false],
      ["POST", "blocks/latest", false],
      ["DELETE", "blocks/latest", false],
      ["get", "blocks/latest", false],
      ["GET", "blocks/latest/txs", false],
      ["GET", "blocks/latest?page=1", false],
      ["GET", `addresses/${WALLET}/utxos?count=100`, false],
      ["GET", `addresses/${WALLET}/utxos?page=1&page=2`, false],
      ["GET", `addresses/${WALLET}/transactions`, false],
      ["GET", `addresses/${MAINNET}/utxos`, false],
      ["GET", "", false],
    ];
    for (const [method, path, allowed] of table) {
      expect([method, path, isAllowed(method, path)]).toEqual([method, path, allowed]);
    }
  });

  it("refuses a path with .., a full URL or a query on a POST", () => {
    for (const path of [
      "blocks/../pools",
      "../blocks/latest",
      "blocks/%2e%2e/pools",
      "https://example.com/api/v0/blocks/latest",
      "//example.com/blocks/latest",
      "/blocks/latest",
      "blocks//latest",
      "blocks/latest#x",
    ]) {
      expect([path, isAllowed("GET", path)]).toEqual([path, false]);
    }
    expect(isAllowed("POST", "tx/submit?page=1")).toBe(false);
    expect(isAllowed("POST", "tx/submit?")).toBe(false);
    expect(MAX_POST_BYTES).toBe(65_536);
  });

  it("lets a client make 120 reads a minute and refuses the next", () => {
    const limiter = new RateLimiter(PROXY_LIMITS);
    const start = 1_000_000;
    for (let k = 0; k < 120; k++) expect(limiter.take("10.0.0.1", "GET", start + k)).toBeUndefined();
    expect(limiter.take("10.0.0.1", "GET", start + 500)).toBe("visitor");
    expect(limiter.take("10.0.0.2", "GET", start + 500)).toBeUndefined();
    expect(limiter.take("10.0.0.1", "POST", start + 500)).toBeUndefined();
    expect(limiter.take("10.0.0.1", "GET", start + 60_000)).toBeUndefined();
  });

  it("lets a client send 10 transactions a minute, and all clients 1,200 requests", () => {
    const limiter = new RateLimiter(PROXY_LIMITS);
    for (let k = 0; k < 10; k++) expect(limiter.take("a", "POST", k)).toBeUndefined();
    expect(limiter.take("a", "POST", 10)).toBe("visitor");

    const crowd = new RateLimiter({ get: 120, post: 10, global: 1_200 });
    for (let k = 0; k < 1_200; k++) expect(crowd.take(`client-${k % 20}`, "GET", k)).toBeUndefined();
    expect(crowd.take("newcomer", "GET", 1_200)).toBe("global");
    expect(crowd.take("newcomer", "GET", 61_000)).toBeUndefined();
  });

  it("keeps no entry for a client whose request it refuses", () => {
    const crowd = new RateLimiter({ get: 120, post: 10, global: 3 });
    for (let k = 0; k < 3; k++) expect(crowd.take(`10.0.0.${k}`, "GET", k)).toBeUndefined();
    expect(crowd.clients).toBe(3);
    for (let k = 0; k < 500; k++) expect(crowd.take(`forged-${k}`, "GET", 10 + k)).toBe("global");
    expect(crowd.clients).toBe(3);
  });

  it("names the limit a refused request ran into", () => {
    expect(limitText("visitor")).toBe(
      "The chain proxy is over its limit for this visitor (120 reads and 10 submissions a " +
        "minute): try again in a minute",
    );
    expect(limitText("global")).toBe(
      "The chain proxy is over its limit for all visitors together (1,200 requests a minute): " +
        "try again in a minute",
    );
  });

  it("points at Demeter preprod and never at another network", () => {
    for (const network of [undefined, "preprod", "preview", "mainnet"]) {
      const to = upstream({ CARDANO_NETWORK: network, DEMETER_API_KEY: KEY, INDEXER_URL: "" });
      expect(to.base).toBe("https://cardano-preprod.blockfrost-m1.dmtr.host/api/v0");
      expect(to.headers).toEqual({ project_id: KEY });
    }
    expect(upstream({ DEMETER_API_KEY: ` ${KEY}\n` }).headers).toEqual({ project_id: KEY });
    expect(upstream({ INDEXER_URL: "http://localhost:8080/api/v1/", DEMETER_API_KEY: KEY })).toEqual({
      base: "http://localhost:8080/api/v1",
      headers: {},
    });
    expect(() => upstream({ DEMETER_API_KEY: " ", INDEXER_URL: "" })).toThrow(/DEMETER_API_KEY/);
  });
});
