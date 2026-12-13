"use client";

import {
  type AccountDeployment,
  type AssetAmount,
  DEPOSIT_WINDOW_MS,
  type PreparedDeposit,
  prepareDeposit,
  sendFromWallet,
} from "imprest-off-chain";
import { resolveTxHash } from "@meshsdk/core";
import { useEffect, useState } from "react";

import { sending, throughProxy, type WalletChain } from "@/lib/chain";
import { clockText } from "@/lib/format";
import { assetOf, bundleOf } from "@/lib/pay-view";
import { type AmountView, amountView, quantityText, type StatusView } from "@/lib/status-view";
import { afterSend, latestOnly, sendFailure, windowClosed } from "@/lib/send-outcome";
import { useWallet } from "@/lib/wallet";

import { Amounts } from "./bits";
import { useNow } from "./use-account";
import { actionText, Landed, Unsure, WalletConnect } from "./wallet-connect";

type Step =
  | { kind: "editing"; problem?: string }
  | { kind: "building" }
  | { kind: "ready"; prepared: PreparedDeposit; adds: AmountView[]; chain: WalletChain; problem?: string }
  | { kind: "signing"; prepared: PreparedDeposit; adds: AmountView[]; chain: WalletChain }
  | { kind: "sending" }
  | { kind: "unsure"; txHash: string; message: string; chain: WalletChain; validUntil?: number }
  | { kind: "landed"; txHash: string };

const ADA = { policyId: "", assetName: "" };

// funded_deposit never checks ADA, so ADA can be deposited with or without a budget for it.
function depositable(view: StatusView): { unit: string; asset: string }[] {
  const tokens = view.budgets.filter(({ unit }) => unit !== "lovelace");
  return [{ unit: "lovelace", asset: "ADA" }, ...tokens.map(({ unit, asset }) => ({ unit, asset }))];
}

export function DepositForm({
  d,
  view,
  onLanded,
}: {
  d: AccountDeployment;
  view: StatusView;
  onLanded: () => void;
}) {
  const { connected, disconnect } = useWallet();
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [step, setStep] = useState<Step>({ kind: "editing" });
  const [reviews] = useState(latestOnly);
  const now = useNow();

  useEffect(() => {
    reviews.cancel();
    setStep((last) => (["signing", "sending", "unsure"].includes(last.kind) ? last : { kind: "editing" }));
  }, [connected, reviews]);

  const fields = depositable(view);
  const notFunder =
    connected !== undefined && !view.policy.funders.includes(connected.key)
      ? `This wallet's key ${connected.key} is not one of the policy's funders, so the account ` +
        "would refuse its deposit: connect a funder's wallet."
      : undefined;

  const review = async () => {
    if (connected === undefined) return;
    let assets: AssetAmount[];
    try {
      assets = bundleOf(fields.map(({ unit }) => ({ asset: assetOf(unit), text: amounts[unit] ?? "" })));
    } catch (error) {
      setStep({ kind: "editing", problem: actionText(error) });
      return;
    }
    if (assets.length === 0) {
      setStep({ kind: "editing", problem: "Fill in at least one amount." });
      return;
    }
    setStep({ kind: "building" });
    const { chain } = connected;
    const current = reviews.begin();
    try {
      const prepared = await throughProxy(chain.provider, () =>
        prepareDeposit(chain.ctx, d, connected.api, assets, { validForMs: DEPOSIT_WINDOW_MS }),
      );
      if (current()) setStep({ kind: "ready", prepared, adds: assets.map(amountView), chain });
    } catch (error) {
      if (current()) setStep({ kind: "editing", problem: actionText(error) });
    }
  };

  const send = async (prepared: PreparedDeposit, adds: AmountView[], chain: WalletChain) => {
    if (connected === undefined) return;
    setStep({ kind: "signing", prepared, adds, chain });
    try {
      const txHash = await sending(chain, () =>
        sendFromWallet(chain.ctx, connected.api, prepared.unsignedTx, {
          signer: prepared.key,
          spent: prepared.utxos,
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
        const { validUntil } = prepared;
        setStep({ kind: "unsure", txHash, message: failure.message, chain, ...(validUntil === undefined ? {} : { validUntil }) });
      } else if (next === "review") setStep({ kind: "editing", problem: failure.message });
      else setStep({ kind: "ready", prepared, adds, chain, problem: failure.message });
    }
  };

  return (
    <section className="wallet-form" aria-labelledby="deposit-title">
      <h2 id="deposit-title" className="section-title">
        Deposit into the account
      </h2>
      <p className="lede-small">
        A funder adds ADA or a budgeted token into the account with a deposit transaction, which the
        account&apos;s scripts check. Never send anything to the account by hand: only a deposit made
        here or from the command line adds to it, and anything else sent its way is locked for good.
      </p>
      <WalletConnect asks="Connect the browser wallet of one of the policy's funders. The deposit, its network fee and its collateral come from that wallet." />
      {notFunder === undefined ? null : (
        <p className="problem" role="alert">
          {notFunder}
        </p>
      )}
      {step.kind === "landed" ? (
        <>
          <Landed txHash={step.txHash} what="The deposit" />
          <p>
            <button
              type="button"
              className="button"
              onClick={() => {
                setAmounts({});
                setStep({ kind: "editing" });
              }}
            >
              Make another deposit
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
          {...(step.validUntil === undefined ? {} : { validUntil: step.validUntil })}
          onFound={(txHash) => {
            setStep({ kind: "landed", txHash });
            onLanded();
          }}
          onClosed={() => setStep({ kind: "editing" })}
          onRefresh={onLanded}
        />
      ) : step.kind === "ready" || step.kind === "signing" ? (
        <section className="plan" aria-labelledby="deposit-plan-title">
          <h3 id="deposit-plan-title" className="plan-title">
            Check the deposit before you sign it
          </h3>
          <dl className="plan-lines">
            <dt>Adds to the account</dt>
            <dd>
              <Amounts amounts={step.adds} none="Nothing." />
            </dd>
            <dt>Network fee</dt>
            <dd>
              <p>
                <span className="figure">{quantityText(ADA, step.prepared.fee)}</span> ADA, paid by your wallet
              </p>
            </dd>
            <dt>Collateral</dt>
            <dd>
              <p>
                {step.prepared.collateral === undefined ? (
                  "Some of your wallet's ADA"
                ) : (
                  <>
                    <span className="figure">{quantityText(ADA, step.prepared.collateral)}</span> ADA from your wallet
                  </>
                )}
                , put up in case a script fails, and not spent when they pass
              </p>
            </dd>
            {step.prepared.validUntil === undefined ? null : (
              <>
                <dt>Window</dt>
                <dd>
                  <p>Sign it before {clockText(step.prepared.validUntil)}, or it cannot land.</p>
                </dd>
              </>
            )}
          </dl>
          {step.prepared.validUntil !== undefined && windowClosed(step.prepared.validUntil, now) ? (
            <p className="problem" role="alert">
              This deposit could only land until {clockText(step.prepared.validUntil)}: review it again.
            </p>
          ) : null}
          {step.kind === "ready" && step.problem !== undefined ? (
            <p className="problem" role="alert">
              {step.problem}
            </p>
          ) : null}
          <p className="actions">
            <button
              type="button"
              className="button"
              disabled={step.kind === "signing" || windowClosed(step.prepared.validUntil, now)}
              onClick={() => void send(step.prepared, step.adds, step.chain)}
            >
              {step.kind === "signing" ? "Approve it in your wallet…" : "Sign and send"}
            </button>
            <button
              type="button"
              className="button-quiet"
              disabled={step.kind === "signing"}
              onClick={() => setStep({ kind: "editing" })}
            >
              Change the deposit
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
          <div className="amount-fields">
            {fields.map(({ unit, asset }) => (
              <label key={unit} className="field" htmlFor={`deposit-${unit}`}>
                <span className="field-label">{asset}</span>
                <input
                  id={`deposit-${unit}`}
                  className="input"
                  inputMode={unit === "lovelace" ? "decimal" : "numeric"}
                  autoComplete="off"
                  placeholder="0"
                  value={amounts[unit] ?? ""}
                  onChange={(event) => setAmounts((all) => ({ ...all, [unit]: event.target.value }))}
                />
              </label>
            ))}
          </div>
          {step.kind === "editing" && step.problem !== undefined ? (
            <p className="problem" role="alert">
              {step.problem}
            </p>
          ) : null}
          <p className="actions">
            <button
              type="submit"
              className="button"
              disabled={step.kind === "building" || connected === undefined || notFunder !== undefined}
            >
              {step.kind === "building" ? "Building the deposit…" : "Review the deposit"}
            </button>
          </p>
        </form>
      )}
    </section>
  );
}
