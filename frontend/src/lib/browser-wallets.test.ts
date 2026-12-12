import { describe, expect, it } from "vitest";

import { browserWallets, connectionError, NO_WALLET } from "./browser-wallets";

const enable = async () => ({});

describe("the wallets a browser offers", () => {
  it("lists each CIP-30 wallet once by name, and says what to do when there is none", () => {
    const lace = { name: "lace", icon: "data:image/svg+xml;base64,PHN2Zy8+", apiVersion: "1.0.0", enable };
    const listed = browserWallets({
      lace,
      nami: lace,
      eternl: { name: "eternl", icon: "https://example.com/eternl.png", enable },
      typhon: { icon: "data:image/png;base64,AA", enable },
      noApi: { name: "noApi" },
      flag: true,
    });
    expect(listed.map(({ id, name, icon }) => [id, name, icon])).toEqual([
      ["eternl", "eternl", undefined],
      ["lace", "lace", "data:image/svg+xml;base64,PHN2Zy8+"],
      ["typhon", "typhon", "data:image/png;base64,AA"],
    ]);
    expect(browserWallets(undefined)).toEqual([]);
    expect(browserWallets("cardano")).toEqual([]);
    expect(NO_WALLET).toBe(
      "No wallet found: install a Cardano wallet extension such as Lace or Eternl, set it to " +
        "preprod, and reload the page.",
    );
  });

  it("explains a refused connection and a wallet that changed accounts", () => {
    expect(connectionError({ code: -3, info: "user declined" })).toBe(
      "The wallet refused the connection: approve it in the wallet to go on.",
    );
    expect(connectionError({ code: -4, info: "account changed" })).toBe(
      "The wallet changed accounts: connect it again.",
    );
    expect(connectionError(new Error("extension crashed"))).toBe(
      "The wallet could not connect: extension crashed",
    );
    expect(connectionError({ code: -2, info: "internal" })).toBe("The wallet could not connect: internal");
  });
});
