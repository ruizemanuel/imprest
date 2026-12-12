"use client";

import Link from "next/link";

import { ABOUT, type DeployedName } from "@/lib/account-names";
import { DEPLOYED } from "@/lib/deployments";
import { resetText } from "@/lib/format";

import { AccountPanel } from "./account-panel";
import { Amounts, BudgetMeter, ReadFailure, ReadNote } from "./bits";
import { useAccount, useNow } from "./use-account";

export function DeployedAccount({ name }: { name: DeployedName }) {
  return <AccountPanel deployment={DEPLOYED[name]} name={name} about={ABOUT[name]} />;
}

export function AccountSummary({ name }: { name: DeployedName }) {
  const { view, readAt, error } = useAccount(DEPLOYED[name]);
  const now = useNow();
  const href = `/accounts/${name}`;
  return (
    <article className="summary">
      <h2 className="summary-name">
        <Link href={href}>{name}</Link>
      </h2>
      <p className="summary-about">{ABOUT[name]}</p>
      {view !== undefined ? (
        <>
          {error === undefined ? null : <ReadNote readAt={readAt} error={error} />}
          {view.frozen ? <p className="summary-frozen">Frozen by the quorum</p> : null}
          <h3 className="summary-label">Left this period</h3>
          <ul className="meters">
            {view.budgets.map((budget) => (
              <BudgetMeter key={budget.unit} budget={budget} compact />
            ))}
          </ul>
          {now === undefined ? null : (
            <p className="summary-reset">{resetText(view.periodEnd, now)}</p>
          )}
          <h3 className="summary-label">Balance</h3>
          <Amounts amounts={view.balance} none="Empty." />
        </>
      ) : error !== undefined ? (
        <ReadFailure error={error} />
      ) : (
        <p className="reading" role="status">
          Reading from preprod…
        </p>
      )}
      <p className="summary-more">
        <Link href={href}>Full status of {name}</Link>
      </p>
    </article>
  );
}
