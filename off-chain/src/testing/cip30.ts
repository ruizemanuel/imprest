import type { MeshWallet } from "@meshsdk/core";

import type { Cip30Api } from "../cip30.js";

export function cip30Of(wallet: MeshWallet, networkId: 0 | 1 = 0): Cip30Api {
  return {
    getNetworkId: async () => networkId,
    getChangeAddress: () => wallet.getChangeAddressHex(),
    getUtxos: () => wallet.getUtxosHex(),
    signTx: (tx, partialSign = false) => wallet.signTx(tx, partialSign, false),
  };
}
