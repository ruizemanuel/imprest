import { describe, expect, it } from "vitest";

import { DEPLOYED } from "./deployments";

describe("DEPLOYED", () => {
  it("reads the demo and open accounts of preprod from the repository's account files", () => {
    expect(Object.keys(DEPLOYED)).toEqual(["demo", "open"]);
    expect(DEPLOYED.demo.networkId).toBe(0);
    expect(DEPLOYED.demo.wallet.address).toBe(
      "addr_test1xqxjhkv822k3cw0ufzslzh34rkyhp07n6y5ce55jezvn6xmf384uw6tmwzw9k2k9649kjd5e5rxe6qp7jks3astwu5jsaftsqy",
    );
    expect(DEPLOYED.open.hotKey).toBe("50a91f48d4fe225dda4d938a3fc78d1f766b47a89ee8140d45aeb24a");
    expect(Object.isFrozen(DEPLOYED)).toBe(true);
  });
});
