import type { AccountReadError } from "@/lib/chain";
import { clockText, explorer, shortHash } from "@/lib/format";
import type { AmountView, BudgetView } from "@/lib/status-view";

export function Hash({ value, href, keep = 8 }: { value: string; href?: string; keep?: number }) {
  const text = <span className="hash" title={value}>{shortHash(value, keep)}</span>;
  if (href === undefined) return text;
  return (
    <a className="hash-link" href={href} target="_blank" rel="noreferrer" aria-label={`${value} on Cardanoscan`}>
      {text}
    </a>
  );
}

export function AssetName({ amount }: { amount: Pick<AmountView, "asset" | "policyId"> }) {
  if (amount.policyId === "") return <>{amount.asset}</>;
  return (
    <a
      className="asset-link"
      href={explorer.policy(amount.policyId)}
      target="_blank"
      rel="noreferrer"
      title={`Policy ID ${amount.policyId}`}
    >
      {amount.asset}
    </a>
  );
}

export function Quantity({ text, className = "figure" }: { text: string; className?: string }) {
  const [whole, fraction] = text.split(".");
  return (
    <span className={className}>
      {whole}
      {fraction === undefined ? null : <span className="fraction">.{fraction}</span>}
    </span>
  );
}

export function Amounts({ amounts, none }: { amounts: AmountView[]; none: string }) {
  if (amounts.length === 0) return <p className="quiet">{none}</p>;
  return (
    <ul className="amounts">
      {amounts.map((amount) => (
        <li key={amount.unit}>
          <Quantity text={amount.quantity} /> <AssetName amount={amount} />
        </li>
      ))}
    </ul>
  );
}

export function BudgetMeter({ budget, compact = false }: { budget: BudgetView; compact?: boolean }) {
  const left = Math.round((1 - budget.usedShare) * 1000) / 10;
  return (
    <li className={compact ? "meter meter-compact" : "meter"}>
      <p className="meter-figures">
        <Quantity text={budget.remaining} className="meter-left" />{" "}
        <span className="meter-asset">
          <AssetName amount={budget} />
        </span>
        <span className="meter-cap">
          left of {budget.cap}, {budget.spent} spent
        </span>
      </p>
      <div
        className="meter-track"
        role="meter"
        aria-label={`${budget.asset} left this period`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={left}
        aria-valuetext={`${budget.remaining} of ${budget.cap} ${budget.asset} left`}
      >
        <div className="meter-fill" style={{ width: `${left}%` }} />
      </div>
    </li>
  );
}

export function ReadNote({ readAt, error }: { readAt: number | undefined; error: AccountReadError | undefined }) {
  if (readAt === undefined) return null;
  if (error !== undefined) {
    return (
      <p className="read-note read-failed" role="alert">
        The last read failed: {error.message.replace(/\.$/, "")}. Showing the state read at{" "}
        {clockText(readAt)}.
      </p>
    );
  }
  return <p className="read-note">Read from preprod at {clockText(readAt)}, again every 20 seconds.</p>;
}

export function ReadFailure({ error }: { error: AccountReadError }) {
  const title = error.kind === "gone" ? "This account is not on preprod" : "The account could not be read";
  return (
    <div className="failure" role="alert">
      <h2 className="failure-title">{title}</h2>
      <p>{error.message}</p>
      {error.kind === "proxy" ? <p className="quiet">The page tries again every 20 seconds.</p> : null}
    </div>
  );
}
