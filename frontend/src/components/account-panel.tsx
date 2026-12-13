"use client";

import type { AccountDeployment, TxEnvelope } from "imprest-off-chain";
import { type KeyboardEvent, useEffect, useState } from "react";

import { durationText, explorer, resetParts, timeText } from "@/lib/format";
import type { PendingView, PolicyView, SignersView, StatusView } from "@/lib/status-view";

import { Amounts, AssetName, BudgetMeter, Hash, ReadFailure, ReadNote } from "./bits";
import { DepositForm } from "./deposit-form";
import { PayForm } from "./pay-form";
import { QuorumActions } from "./quorum-actions";
import { SignAndPass } from "./sign-and-pass";
import { useAccount, useNow } from "./use-account";

function Signers({ signers }: { signers: SignersView }) {
  if (signers.frozen) return <p>No key can sign a payment.</p>;
  return (
    <>
      <ul className="keys">
        {signers.members.map((member) => (
          <li key={member}>
            <Hash value={member} />
          </li>
        ))}
      </ul>
      {signers.members.length > 1 ? (
        <p className="quiet">
          {signers.threshold} of {signers.members.length} must sign a payment.
        </p>
      ) : null}
    </>
  );
}

function Allowance({ view, now }: { view: StatusView; now: number | undefined }) {
  const reset = now === undefined ? undefined : resetParts(view.periodEnd, now);
  return (
    <section className="allowance" aria-labelledby="allowance-title">
      <div className="allowance-head">
        <h2 id="allowance-title" className="section-title">
          Left to spend this period
        </h2>
        <p className="reset">
          {reset === undefined ? null : reset.clock === undefined ? (
            reset.lead
          ) : (
            <>
              {reset.lead} <span className="reset-clock">{reset.clock}</span>
            </>
          )}
          <span className="reset-when">
            on {timeText(view.periodEnd)}, after a period of {durationText(view.interval)}
          </span>
        </p>
      </div>
      {view.frozen ? (
        <div className="stamp" role="status">
          <span className="stamp-word">Frozen</span>
          <span className="stamp-note">The quorum froze the hot key: nothing can be paid until it sets a new one.</span>
        </div>
      ) : null}
      {view.budgets.length === 0 ? (
        <p className="quiet">This account has no budgets, so its hot key cannot pay anything.</p>
      ) : (
        <ul className="meters">
          {view.budgets.map((budget) => (
            <BudgetMeter key={budget.unit} budget={budget} />
          ))}
        </ul>
      )}
    </section>
  );
}

function PolicyLists({ policy }: { policy: PolicyView }) {
  const { payroll } = policy;
  return (
    <dl className="rules">
      <dt>Payees</dt>
      <dd>
        {policy.payees.length === 0 ? (
          <p className="quiet">None: the hot key pays no vendor.</p>
        ) : (
          <ul className="keys">
            {policy.payees.map((payee) => (
              <li key={payee}>
                <Hash value={payee} href={explorer.address(payee)} keep={14} />
              </li>
            ))}
          </ul>
        )}
      </dd>
      <dt>Payroll</dt>
      <dd>
        {policy.employees.length === 0 ? (
          <p className="quiet">No employees.</p>
        ) : (
          <>
            <ul className="keys">
              {policy.employees.map((employee) => {
                const [kind, hash = ""] = employee.split(" ");
                return (
                  <li key={employee}>
                    {kind === "script" ? "script " : ""}
                    <Hash value={hash} />
                  </li>
                );
              })}
            </ul>
            <p className="quiet">
              Paid as linear vestings of {durationText(payroll.minDuration)} to{" "}
              {durationText(payroll.maxDuration)}, which start within{" "}
              {durationText(payroll.startMargin)} of the payment. The quorum can take back what
              is unclaimed at most {durationText(payroll.recoveryGrace)} after a vesting ends.
            </p>
          </>
        )}
      </dd>
      <dt>Funders</dt>
      <dd>
        {policy.funders.length === 0 ? (
          <p className="quiet">None: only the quorum adds funds.</p>
        ) : (
          <ul className="keys">
            {policy.funders.map((funder) => (
              <li key={funder}>
                <Hash value={funder} />
              </li>
            ))}
          </ul>
        )}
      </dd>
      <dt>Network fee cap</dt>
      <dd>
        <p>
          <span className="figure">{policy.maxTxFee}</span> ADA per payment
        </p>
      </dd>
    </dl>
  );
}

function Pending({ change }: { change: PendingView }) {
  const when = <p className="pending-when">Applies after {timeText(change.applyAfter)}</p>;
  if (change.kind === "account") {
    return (
      <li className="pending-item">
        <h3 className="pending-title">{change.signers.frozen ? "Freeze the hot key" : "New hot key"}</h3>
        {when}
        {change.signers.frozen ? null : <Signers signers={change.signers} />}
      </li>
    );
  }
  return (
    <li className="pending-item">
      <h3 className="pending-title">New policy</h3>
      {when}
      <p className="pending-budgets">
        Budgets per period:{" "}
        {change.policy.budgets.length === 0
          ? "none"
          : change.policy.budgets.map((budget, k) => (
              <span key={budget.unit}>
                {k > 0 ? ", " : ""}
                <span className="figure">{budget.quantity}</span> <AssetName amount={budget} />
              </span>
            ))}
      </p>
      <PolicyLists policy={change.policy} />
    </li>
  );
}

function AccountBody({ view, d, now }: { view: StatusView; d: AccountDeployment; now: number | undefined }) {
  const percent = `${view.feeBps / 100}%`;
  return (
    <>
      <Allowance view={view} now={now} />
      <div className="figures">
        <section className="figure-block" aria-labelledby="balance-title">
          <h2 id="balance-title" className="section-title">
            Balance
          </h2>
          <Amounts amounts={view.balance} none="Empty." />
        </section>
        <section className="figure-block" aria-labelledby="fee-title">
          <h2 id="fee-title" className="section-title">
            Fee owed to the operator
          </h2>
          <Amounts amounts={view.feeOwed} none="Nothing yet." />
          <p className="quiet">
            {percent} of every payment, paid to the operator inside a payment once it reaches a
            threshold.
          </p>
        </section>
        <section className="figure-block" aria-labelledby="signers-title">
          <h2 id="signers-title" className="section-title">
            Hot key
          </h2>
          <Signers signers={view.signers} />
          <p className="quiet">
            A quorum of {view.quorum.threshold} of {view.quorum.members.length} keys sets the rules and
            can freeze it.
          </p>
        </section>
      </div>
      <section className="pending" aria-labelledby="pending-title">
        <h2 id="pending-title" className="section-title">
          Pending changes
        </h2>
        {view.pending.length === 0 ? (
          <p className="quiet">No change from the quorum is waiting to apply.</p>
        ) : (
          <ul className="pending-list">
            {view.pending.map((change) => (
              <Pending key={change.kind} change={change} />
            ))}
          </ul>
        )}
      </section>
      <section className="who" aria-labelledby="who-title">
        <h2 id="who-title" className="section-title">
          Who it can pay
        </h2>
        <PolicyLists policy={view.policy} />
      </section>
      <footer className="account-foot">
        <p>
          Wallet UTxO{" "}
          <Hash
            value={`${view.walletUtxo.txHash}#${view.walletUtxo.outputIndex}`}
            href={explorer.transaction(view.walletUtxo.txHash)}
          />
          .{" "}
          <a href={explorer.address(d.wallet.address)} target="_blank" rel="noreferrer">
            The wallet on Cardanoscan
          </a>
          .
        </p>
        <p className="quiet">
          Funds sent straight to the wallet&apos;s address are locked for good. Only a funder&apos;s
          deposit transaction adds to the account.
        </p>
      </footer>
    </>
  );
}

const TABS = [
  { id: "status", label: "Status" },
  { id: "pay", label: "Pay" },
  { id: "deposit", label: "Deposit" },
  { id: "quorum", label: "Quorum" },
  { id: "sign", label: "Sign and pass" },
] as const;

type Tab = (typeof TABS)[number]["id"];

const tabOf = (hash: string): Tab => TABS.find(({ id }) => `#${id}` === hash)?.id ?? "status";

function useTab(): [Tab, (tab: Tab) => void] {
  const [tab, setTab] = useState<Tab>("status");
  useEffect(() => {
    const follow = () => setTab(tabOf(location.hash));
    follow();
    window.addEventListener("hashchange", follow);
    return () => window.removeEventListener("hashchange", follow);
  }, []);
  const choose = (next: Tab) => {
    history.replaceState(null, "", next === "status" ? location.pathname + location.search : `#${next}`);
    setTab(next);
  };
  return [tab, choose];
}

function Tabs({ tab, choose }: { tab: Tab; choose: (tab: Tab) => void }) {
  const onKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    const at = TABS.findIndex(({ id }) => id === tab);
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const next = TABS[(at + step + TABS.length) % TABS.length]!.id;
    choose(next);
    document.getElementById(`tab-${next}`)?.focus();
  };
  return (
    <div className="tabs" role="tablist" aria-label="What to do with the account">
      {TABS.map(({ id, label }) => (
        <button
          key={id}
          id={`tab-${id}`}
          type="button"
          role="tab"
          className="tab"
          aria-selected={tab === id}
          aria-controls={`panel-${id}`}
          tabIndex={tab === id ? 0 : -1}
          onClick={() => choose(id)}
          onKeyDown={onKey}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

export function AccountPanel({
  deployment,
  name,
  about,
}: {
  deployment: AccountDeployment;
  name: string;
  about?: string;
}) {
  const { view, chainNow, readAt, error, refresh } = useAccount(deployment);
  const now = useNow();
  const [tab, choose] = useTab();
  const [passing, setPassing] = useState<TxEnvelope[]>([]);
  return (
    <article className="account">
      <header className="account-head">
        <h1 className="account-name">{name}</h1>
        {about === undefined ? null : <p className="account-about">{about}</p>}
        <ReadNote readAt={readAt} error={error} />
      </header>
      {view !== undefined ? (
        <div className="account-tabs">
          <Tabs tab={tab} choose={choose} />
          {TABS.map(({ id }) => (
            <div
              key={id}
              id={`panel-${id}`}
              className="tab-panel"
              role="tabpanel"
              aria-labelledby={`tab-${id}`}
              hidden={tab !== id}
            >
              {id === "pay" ? (
                <PayForm d={deployment} view={view} onLanded={refresh} />
              ) : id === "deposit" ? (
                <DepositForm d={deployment} view={view} onLanded={refresh} />
              ) : id === "quorum" ? (
                <QuorumActions
                  d={deployment}
                  view={view}
                  chainNow={chainNow}
                  onBuilt={(envelopes) => {
                    setPassing(envelopes);
                    choose("sign");
                  }}
                />
              ) : id === "sign" ? (
                <SignAndPass d={deployment} queue={passing} setQueue={setPassing} onLanded={refresh} />
              ) : (
                <AccountBody view={view} d={deployment} now={now} />
              )}
            </div>
          ))}
        </div>
      ) : error !== undefined ? (
        <ReadFailure error={error} />
      ) : (
        <p className="reading" role="status">
          Reading the account from preprod…
        </p>
      )}
    </article>
  );
}
