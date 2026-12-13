import type { AccountDeployment } from "./account.js";
import { describeError, httpStatus } from "./http.js";
import { budgetPolicyScript, fundedDepositScript, scriptHash } from "./scripts.js";

export type ScriptName = "budget_policy" | "smart wallet" | "funded_deposit" | "unknown";

export type FailedScript = { hash: string; name: ScriptName; purpose: string };
export type Rejection = { rejected: true; script: FailedScript; message: string };

const PHASE_TWO = "ValidationTagMismatch (IsValid True) (FailedUnexpectedly (PlutusFailure";

function textsOf(value: unknown, depth = 0): string[] {
  if (depth > 16 || value === null || value === undefined) return [];
  if (typeof value === "string") {
    if (!/^\s*[[{"]/.test(value)) return [value];
    try {
      return [value, ...textsOf(JSON.parse(value) as unknown, depth + 1)];
    } catch {
      return [value];
    }
  }
  if (value instanceof Error) {
    return [...textsOf(value.message, depth + 1), ...textsOf(value.cause, depth + 1)];
  }
  if (typeof value === "object") {
    return Object.values(value).flatMap((entry: unknown) => textsOf(entry, depth + 1));
  }
  return [];
}

// The ledger writes the failure as a Haskell string literal.
function haskellString(text: string, quote: number): string {
  let out = "";
  for (let i = quote + 1; i < text.length; ) {
    const c = text[i]!;
    if (c === '"') break;
    if (c !== "\\") {
      out += c;
      i += 1;
      continue;
    }
    const next = text[i + 1] ?? "";
    const code = /^\d+/.exec(text.slice(i + 1))?.[0];
    if (code !== undefined) {
      out += String.fromCodePoint(Number(code));
      i += 1 + code.length;
    } else {
      out += next === "n" ? "\n" : next === "t" ? "\t" : next === "r" ? "\r" : next === "&" ? "" : next;
      i += 2;
    }
  }
  return out;
}

function scriptName(hash: string, d: AccountDeployment): ScriptName {
  if (hash === scriptHash(budgetPolicyScript(d.budgetParams))) return "budget_policy";
  if (hash === d.wallet.scriptHash) return "smart wallet";
  if (hash === scriptHash(fundedDepositScript(d.depositParams))) return "funded_deposit";
  return "unknown";
}

export function rejectionOf(error: unknown, d: AccountDeployment): Rejection | null {
  const [ledger] = textsOf(error)
    .filter((text) => text.includes(PHASE_TWO))
    .sort((a, b) => a.length - b.length);
  if (ledger === undefined) return null;
  const quote = ledger.indexOf('PlutusFailure "');
  const message =
    quote < 0
      ? ledger.replace(/\\+"/g, '"')
      : haskellString(ledger, quote + "PlutusFailure ".length);
  // A script that ran out of the units it was given did not reject the transaction.
  if (message.includes("overspending the budget")) return null;
  const hash = /The script hash is:\s*ScriptHash "([0-9a-f]{56})"/.exec(message)?.[1];
  const purpose = /ScriptInfo: (\w+)/.exec(message)?.[1];
  if (hash === undefined || purpose === undefined) return null;
  return { rejected: true, script: { hash, name: scriptName(hash, d), purpose }, message };
}

export class TwinRefusedError extends Error {
  override readonly name = "TwinRefusedError";
}

export class ForgeryRefusedError extends Error {
  override readonly name = "ForgeryRefusedError";
}

// Only a 400, or an evaluation answered with a failure, is the node's own verdict: after a
// timeout, any other status or an evaluation without a failure, the node never judged it.
export function tryFailure(error: unknown, stage: "twin" | "forgery"): Error {
  const detail = describeError(error).slice(0, 600);
  const judged =
    httpStatus(error) === 400 ||
    (stage === "twin" && textsOf(error).some((text) => text.includes("EvaluationFailure")));
  if (!judged) {
    const what =
      stage === "twin"
        ? "The node gave no verdict on the honest twin of this attack, so the attack was not sent and this try"
        : "The node gave no verdict on the forged transaction, so this try";
    return new Error(`${what} shows nothing: ${detail}`, { cause: error });
  }
  if (stage === "twin") {
    return new TwinRefusedError(
      `The node refused the honest twin of this attack, so trying the attack would prove nothing: ${detail}`,
      { cause: error },
    );
  }
  return new ForgeryRefusedError(
    "The node refused the forged transaction before any script rejected it, so this try shows nothing " +
      `about the validators; the account may have changed since it was read: ${detail}`,
    { cause: error },
  );
}
