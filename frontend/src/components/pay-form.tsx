"use client";

import {
  type AccountDeployment,
  type AssetAmount,
  freezeConfig,
  hotKeyProblem,
  type PreparedPay,
  preparePay,
  sendFromWallet,
} from "imprest-off-chain";
import { resolveTxHash } from "@meshsdk/core";
import { useEffect, useRef, useState } from "react";

import { sending, throughProxy, type WalletChain } from "@/lib/chain";
import { clockText, timeText } from "@/lib/format";
import { type DurationUnit, ordersOf, type PlanView, planView, type Row, splitDuration } from "@/lib/pay-view";
import { assetName, quantityText, type StatusView } from "@/lib/status-view";
import { afterSend, latestOnly, sendFailure } from "@/lib/send-outcome";
import { useWallet } from "@/lib/wallet";

import { Amounts, BudgetMeter, Hash } from "./bits";
import { useNow } from "./use-account";
import { actionText, Landed, Unsure, WalletConnect } from "./wallet-connect";

type Step =
  | { kind: "editing"; problem?: string }
  | { kind: "building" }
  | { kind: "ready"; prepared: PreparedPay; plan: PlanView; chain: WalletChain; problem?: string }
  | { kind: "signing"; prepared: PreparedPay; plan: PlanView; chain: WalletChain }
  | { kind: "sending" }
  | { kind: "unsure"; txHash: string; message: string; chain: WalletChain; validUntil: number }
  | { kind: "landed"; txHash: string };

const UNITS: DurationUnit[] = ["minutes", "hours", "days"];
const ADA = { policyId: "", assetName: "" };

function firstRow(view: StatusView, id: number): Row {
  return { id, kind: "payee", address: view.policy.payees[0] ?? "", amounts: {} };
}

function payrollRow(view: StatusView, id: number): Row {
  const { payroll, employees } = view.policy;
  const duration = splitDuration(payroll.minDuration, "up");
  const grace = splitDuration(payroll.recoveryGrace, "down");
  return {
    id,
    kind: "payroll",
    employee: employees[0] ?? "",
    amounts: {},
    duration: duration.text,
    durationUnit: duration.unit,
    grace: grace.text,
    graceUnit: grace.unit,
  };
}

function AmountFields({
  row,
  view,
  onChange,
}: {
  row: Row;
  view: StatusView;
  onChange: (unit: string, text: string) => void;
}) {
  return (
    <div className="amount-fields">
      {view.budgets.map((budget) => {
        const id = `pay-${row.id}-${budget.unit}`;
        return (
          <label key={budget.unit} className="field" htmlFor={id}>
            <span className="field-label">{budget.asset}</span>
            <input
              id={id}
              className="input"
              inputMode={budget.policyId === "" ? "decimal" : "numeric"}
              autoComplete="off"
              placeholder="0"
              value={row.amounts[budget.unit] ?? ""}
              onChange={(event) => onChange(budget.unit, event.target.value)}
            />
          </label>
        );
      })}
    </div>
  );
}

function DurationField({
  id,
  label,
  text,
  unit,
  onChange,
}: {
  id: string;
  label: string;
  text: string;
  unit: DurationUnit;
  onChange: (text: string, unit: DurationUnit) => void;
}) {
  return (
    <div className="field">
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      <span className="duration">
        <input
          id={id}
          className="input input-short"
          inputMode="numeric"
          autoComplete="off"
          value={text}
          onChange={(event) => onChange(event.target.value, unit)}
        />
        <select
          className="input"
          aria-label={`${label}, unit`}
          value={unit}
          onChange={(event) => onChange(text, event.target.value as DurationUnit)}
        >
          {UNITS.map((each) => (
            <option key={each} value={each}>
              {each}
            </option>
          ))}
        </select>
      </span>
    </div>
  );
}

function RowFields({
  row,
  k,
  view,
  onChange,
  onRemove,
}: {
  row: Row;
  k: number;
  view: StatusView;
  onChange: (row: Row) => void;
  onRemove: (() => void) | undefined;
}) {
  const setAmount = (unit: string, text: string) => onChange({ ...row, amounts: { ...row.amounts, [unit]: text } });
  return (
    <fieldset className="pay-row">
      <legend className="pay-row-title">
        Payment {k + 1}
        {onRemove === undefined ? null : (
          <button type="button" className="button-quiet pay-row-remove" onClick={onRemove}>
            Remove
          </button>
        )}
      </legend>
      <div className="kind-choice" role="radiogroup" aria-label={`Payment ${k + 1}: whom it pays`}>
        <label>
          <input
            type="radio"
            name={`kind-${row.id}`}
            checked={row.kind === "payee"}
            onChange={() => onChange({ ...firstRow(view, row.id), amounts: row.amounts })}
          />{" "}
          A payee
        </label>
        <label>
          <input
            type="radio"
            name={`kind-${row.id}`}
            checked={row.kind === "payroll"}
            disabled={view.policy.employees.length === 0}
            onChange={() => onChange({ ...payrollRow(view, row.id), amounts: row.amounts })}
          />{" "}
          Payroll, as a vesting
        </label>
      </div>
      {row.kind === "payee" ? (
        view.policy.payees.length === 0 ? (
          <p className="quiet">The policy lists no payees.</p>
        ) : (
          <div className="field">
            <label className="field-label" htmlFor={`payee-${row.id}`}>
              Payee
            </label>
            <select
              id={`payee-${row.id}`}
              className="input input-wide"
              value={row.address}
              onChange={(event) => onChange({ ...row, address: event.target.value })}
            >
              {view.policy.payees.map((payee) => (
                <option key={payee} value={payee}>
                  {payee}
                </option>
              ))}
            </select>
          </div>
        )
      ) : (
        <>
          <div className="field">
            <label className="field-label" htmlFor={`employee-${row.id}`}>
              Employee
            </label>
            <select
              id={`employee-${row.id}`}
              className="input input-wide"
              value={row.employee}
              onChange={(event) => onChange({ ...row, employee: event.target.value })}
            >
              {view.policy.employees.map((employee) => (
                <option key={employee} value={employee}>
                  {employee}
                </option>
              ))}
            </select>
          </div>
          <div className="durations">
            <DurationField
              id={`duration-${row.id}`}
              label="Vests over"
              text={row.duration}
              unit={row.durationUnit}
              onChange={(duration, durationUnit) => onChange({ ...row, duration, durationUnit })}
            />
            <DurationField
              id={`grace-${row.id}`}
              label="The quorum can take back what is unclaimed after a further"
              text={row.grace}
              unit={row.graceUnit}
              onChange={(grace, graceUnit) => onChange({ ...row, grace, graceUnit })}
            />
          </div>
          <p className="quiet">
            It starts about a minute after the payment, by the chain&apos;s clock. A vesting must include some ADA.
          </p>
        </>
      )}
      <AmountFields row={row} view={view} onChange={setAmount} />
    </fieldset>
  );
}

const bundleText = (assets: AssetAmount[]) =>
  assets.map(({ asset, amount }) => `${quantityText(asset, amount)} ${assetName(asset)}`).join(", ");

function Plan({ prepared, plan }: { prepared: PreparedPay; plan: PlanView }) {
  const collateral = prepared.collateral.output.amount.find(({ unit }) => unit === "lovelace")?.quantity ?? "0";
  return (
    <dl className="plan-lines">
      <dt>Pays</dt>
      <dd>
        <ol className="plan-payments">
          {prepared.payments.map((payment, k) => (
            <li key={k}>
              {payment.kind === "vendor" ? (
                <>
                  {bundleText(payment.assets)} to <Hash value={payment.address} keep={12} />
                </>
              ) : (
                <>
                  {bundleText(payment.assets)} as a vesting for <Hash value={payment.datum.beneficiary.hash} />, from{" "}
                  {timeText(payment.datum.startTime)} to {timeText(payment.datum.endTime)}; the quorum can take back
                  what is unclaimed from {timeText(payment.datum.recoveryTime)}
                </>
              )}
            </li>
          ))}
        </ol>
        {prepared.payments.length > 1 ? (
          <>
            <p className="quiet">In all:</p>
            <Amounts amounts={plan.paid} none="Nothing." />
          </>
        ) : null}
      </dd>
      <dt>Operator fee, {plan.feePercent}</dt>
      <dd>
        <Amounts amounts={plan.operatorFee} none="None." />
        <p className="quiet">Counted against the cap now, and owed to the operator until a payment settles it.</p>
      </dd>
      <dt>Settled to the operator</dt>
      <dd>
        <Amounts amounts={plan.settlement} none="Nothing in this payment." />
      </dd>
      <dt>Network fee</dt>
      <dd>
        <p>
          <span className="figure">{plan.networkFee}</span> ADA, paid by the account and counted against its ADA cap
        </p>
      </dd>
      <dt>Left of the cap this period</dt>
      <dd>
        <Amounts amounts={plan.remaining} none="No budgets." />
      </dd>
      <dt>Collateral</dt>
      <dd>
        <p>
          <span className="figure">{quantityText(ADA, BigInt(collateral))}</span> ADA from your wallet, put up in case a
          script fails, and not spent when they pass
        </p>
      </dd>
    </dl>
  );
}

export function PayForm({
  d,
  view,
  onLanded,
}: {
  d: AccountDeployment;
  view: StatusView;
  onLanded: () => void;
}) {
  const { connected, disconnect } = useWallet();
  const nextId = useRef(2);
  const [rows, setRows] = useState<Row[]>(() => [firstRow(view, 1)]);
  const [step, setStep] = useState<Step>({ kind: "editing" });
  const [reviews] = useState(latestOnly);
  const now = useNow();

  useEffect(() => {
    reviews.cancel();
    setStep((last) => (["signing", "sending", "unsure"].includes(last.kind) ? last : { kind: "editing" }));
  }, [connected, reviews]);

  const signers = view.frozen
    ? freezeConfig()
    : { members: view.signers.members, threshold: view.signers.threshold };
  const keyProblem = connected === undefined ? undefined : hotKeyProblem(signers, connected.key);
  const units = view.budgets.map(({ unit }) => unit);
  const busy = step.kind === "building";

  const review = async () => {
    if (connected === undefined) return;
    let orders;
    try {
      orders = ordersOf(rows, units);
    } catch (error) {
      setStep({ kind: "editing", problem: actionText(error) });
      return;
    }
    setStep({ kind: "building" });
    const { chain } = connected;
    const current = reviews.begin();
    try {
      const prepared = await throughProxy(chain.provider, () => preparePay(chain.ctx, d, connected.api, orders));
      if (current()) setStep({ kind: "ready", prepared, plan: planView(prepared, d.budgetParams.feeBps), chain });
    } catch (error) {
      if (current()) setStep({ kind: "editing", problem: actionText(error) });
    }
  };

  const send = async (prepared: PreparedPay, plan: PlanView, chain: WalletChain) => {
    if (connected === undefined) return;
    setStep({ kind: "signing", prepared, plan, chain });
    try {
      const txHash = await sending(chain, () =>
        sendFromWallet(chain.ctx, connected.api, prepared.unsignedTx, {
          signer: prepared.key,
          onSigned: () => setStep({ kind: "sending" }),
        }),
      );
      setStep({ kind: "landed", txHash });
      onLanded();
    } catch (error) {
      const failure = sendFailure(error);
      const next = afterSend(failure);
      if (next === "disconnect") {
        setStep({ kind: "editing" });
        disconnect(failure.message);
      } else if (next === "unsure") {
        const txHash = resolveTxHash(prepared.unsignedTx);
        setStep({ kind: "unsure", txHash, message: failure.message, chain, validUntil: plan.validUntil });
      } else if (next === "review") setStep({ kind: "editing", problem: failure.message });
      else setStep({ kind: "ready", prepared, plan, chain, problem: failure.message });
    }
  };

  const update = (row: Row) => setRows((all) => all.map((each) => (each.id === row.id ? row : each)));

  return (
    <section className="wallet-form" aria-labelledby="pay-title">
      <h2 id="pay-title" className="section-title">
        Pay from the account with its hot key
      </h2>
      <ul className="meters">
        {view.budgets.map((budget) => (
          <BudgetMeter key={budget.unit} budget={budget} compact />
        ))}
      </ul>
      <WalletConnect asks="Connect the browser wallet that holds the account's hot key. Its collateral comes from that wallet too." />
      {keyProblem === undefined ? null : (
        <p className="problem" role="alert">
          {keyProblem}
        </p>
      )}
      {step.kind === "landed" ? (
        <>
          <Landed txHash={step.txHash} what="The payment" />
          <p>
            <button
              type="button"
              className="button"
              onClick={() => {
                setRows([firstRow(view, nextId.current++)]);
                setStep({ kind: "editing" });
              }}
            >
              Make another payment
            </button>
          </p>
        </>
      ) : step.kind === "sending" ? (
        <p className="reading" role="status">
          Signed and sent. Waiting for preprod to show it in a block, which takes about 20 seconds…
        </p>
      ) : step.kind === "unsure" ? (
        <Unsure
          txHash={step.txHash}
          message={step.message}
          provider={step.chain.provider}
          validUntil={step.validUntil}
          onFound={(txHash) => {
            setStep({ kind: "landed", txHash });
            onLanded();
          }}
          onClosed={() => setStep({ kind: "editing" })}
          onRefresh={onLanded}
        />
      ) : step.kind === "ready" || step.kind === "signing" ? (
        <section className="plan" aria-labelledby="plan-title">
          <h3 id="plan-title" className="plan-title">
            Check the payment before you sign it
          </h3>
          <Plan prepared={step.prepared} plan={step.plan} />
          {now !== undefined && now >= step.plan.validUntil ? (
            <p className="problem" role="alert">
              This payment could only land until {clockText(step.plan.validUntil)}: review it again.
            </p>
          ) : (
            <p className="quiet">Sign it before {clockText(step.plan.validUntil)}, or it cannot land.</p>
          )}
          {step.kind === "ready" && step.problem !== undefined ? (
            <p className="problem" role="alert">
              {step.problem}
            </p>
          ) : null}
          <p className="actions">
            <button
              type="button"
              className="button"
              disabled={step.kind === "signing" || (now !== undefined && now >= step.plan.validUntil)}
              onClick={() => void send(step.prepared, step.plan, step.chain)}
            >
              {step.kind === "signing" ? "Approve it in your wallet…" : "Sign and send"}
            </button>
            <button
              type="button"
              className="button-quiet"
              disabled={step.kind === "signing"}
              onClick={() => setStep({ kind: "editing" })}
            >
              Change the payment
            </button>
          </p>
        </section>
      ) : (
        <form
          className="pay-rows"
          onSubmit={(event) => {
            event.preventDefault();
            void review();
          }}
        >
          {rows.map((row, k) => (
            <RowFields
              key={row.id}
              row={row}
              k={k}
              view={view}
              onChange={update}
              onRemove={rows.length === 1 ? undefined : () => setRows((all) => all.filter((each) => each.id !== row.id))}
            />
          ))}
          <p className="actions">
            <button
              type="button"
              className="button-quiet"
              disabled={busy}
              onClick={() => setRows((all) => [...all, firstRow(view, nextId.current++)])}
            >
              Add a payment
            </button>
          </p>
          {step.kind === "editing" && step.problem !== undefined ? (
            <p className="problem" role="alert">
              {step.problem}
            </p>
          ) : null}
          <p className="actions">
            <button
              type="submit"
              className="button"
              disabled={busy || connected === undefined || keyProblem !== undefined}
            >
              {step.kind === "building" ? "Building the payment…" : "Review the payment"}
            </button>
          </p>
        </form>
      )}
    </section>
  );
}
