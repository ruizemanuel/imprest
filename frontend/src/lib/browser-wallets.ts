import type { Cip30Api } from "imprest-off-chain";

export type BrowserWallet = {
  id: string;
  name: string;
  icon: string | undefined;
  enable: () => Promise<Cip30Api>;
};

export const NO_WALLET =
  "No wallet found: install a Cardano wallet extension such as Lace or Eternl, set it to " +
  "preprod, and reload the page.";

const REFUSED = -3;
const ACCOUNT_CHANGE = -4;

type Injected = { name?: unknown; icon?: unknown; enable?: unknown };

// Only an inline image is shown, so a wallet's entry cannot make the page load from elsewhere.
const iconOf = (icon: unknown) =>
  typeof icon === "string" && icon.startsWith("data:image/") ? icon : undefined;

export function browserWallets(cardano: unknown): BrowserWallet[] {
  if (typeof cardano !== "object" || cardano === null) return [];
  const seen = new Set<object>();
  const found: BrowserWallet[] = [];
  for (const [id, entry] of Object.entries(cardano)) {
    if (typeof entry !== "object" || entry === null || seen.has(entry)) continue;
    const { name, icon, enable } = entry as Injected;
    if (typeof enable !== "function") continue;
    seen.add(entry);
    found.push({
      id,
      name: typeof name === "string" && name.trim() !== "" ? name.trim() : id,
      icon: iconOf(icon),
      enable: () => enable.call(entry) as Promise<Cip30Api>,
    });
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

function detailOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null) {
    const { info, message } = error as { info?: unknown; message?: unknown };
    if (typeof info === "string" && info !== "") return info;
    if (typeof message === "string" && message !== "") return message;
  }
  return String(error);
}

export function connectionError(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === REFUSED) return "The wallet refused the connection: approve it in the wallet to go on.";
  if (code === ACCOUNT_CHANGE) return "The wallet changed accounts: connect it again.";
  return `The wallet could not connect: ${detailOf(error)}`;
}
