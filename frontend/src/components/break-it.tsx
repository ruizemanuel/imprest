"use client";

import { resolveTxHash } from "@meshsdk/core";
import {
  type AttackContext,
  type AttackId,
  attackAvailable,
  ATTACKS,
  describeError,
  leftInPlace,
  pickCollateral,
  prepareHonestPay,
  runAttack,
  sendHonestPay,
  txValidUntil,
  walletUtxos,
} from "imprest-off-chain";
import Link from "next/link";
import { useEffect, useState } from "react";

import { ABOUT } from "@/lib/account-names";
import { HOT_KEY_DOWNLOAD, keyFileWallet, type PublishedKey, specLink } from "@/lib/attack-view";
import { sending, throughProxy, type WalletChain } from "@/lib/chain";
import { DEPLOYED } from "@/lib/deployments";
import { afterSend, isAccountChange, sendFailure } from "@/lib/send-outcome";
import { type ConnectedWallet, useWallet } from "@/lib/wallet";

import { type Attempt, AttackCard } from "./attack-card";
import { Amounts, BudgetMeter, ReadFailure, ReadNote } from "./bits";
import { useAccount } from "./use-account";
import { actionText, Landed, Unsure, WalletConnect } from "./wallet-connect";

const d = DEPLOYED.open;

async function contextFor(connected: ConnectedWallet, key: PublishedKey): Promise<AttackContext> {
  const { chain, api } = connected;
  return {
    provider: chain.provider,
    network: "preprod",
    d,
    hotKey: await keyFileWallet(key.cborHex),
    visitor: api,
    collateral: pickCollateral(await walletUtxos(api)),
  };
}

export function BreakIt({ hotKey }: { hotKey: PublishedKey | undefined }) {
  const { view, status, chainNow, readAt, error, refresh } = useAccount(d);
  const { connected, disconnect } = useWallet();
  const leak = specLink("9.2");

  const failureText = (failed: unknown) => {
    if (isAccountChange(failed)) disconnect(actionText(failed));
    return actionText(failed);
  };

  const tryAttack = (id: AttackId) =>
    connected === undefined || hotKey === undefined
      ? undefined
      : async (): Promise<Attempt> => {
          const ctx = await contextFor(connected, hotKey);
          const outcome = await sending(connected.chain, () => runAttack(ctx, id));
          if (!outcome.rejected) {
            refresh();
            return { outcome, check: undefined };
          }
          try {
            const check = await throughProxy(connected.chain.provider, () =>
              leftInPlace(ctx.provider, d, ctx.collateral, outcome.walletUtxo),
            );
            return { outcome, check };
          } catch (failed) {
            return { outcome, check: { problem: describeError(failed) } };
          }
        };

  const availability = (id: AttackId) =>
    status === undefined ? undefined : attackAvailable(id, status, d, chainNow);

  return (
    <div className="break-it">
      <section className="intro">
        <h1 className="page-title">Try to break the open account.</h1>
        <p className="lede">
          Whoever holds an account&apos;s hot key can pay from it, and the validators decide what that
          key can do. The <Link href="/accounts/open">open</Link> account is on preprod so that its hot
          key can be handed to anyone: each card below forges a transaction that signs with that key
          and breaks one rule of the account, sends it, and shows which validator refused it and why.
        </p>
      </section>

      <section className="break-account" aria-labelledby="open-title">
        <h2 id="open-title" className="section-title">
          The open account
        </h2>
        <p>
          {ABOUT.open} A leaked hot key can spend at most the account&apos;s budget for each day, and only
          to the payee and the employee its policy lists, and to the fee address for the protocol fee,
          until the quorum freezes it (
          <a href={leak.href} target="_blank" rel="noreferrer">
            {leak.text}
          </a>
          ).
        </p>
        {view !== undefined ? (
          <>
            <ReadNote readAt={readAt} error={error} />
            {view.frozen ? <p className="summary-frozen">Frozen by the quorum: no key can pay from it.</p> : null}
            <h3 className="summary-label">Left today</h3>
            <ul className="meters break-meters">
              {view.budgets.map((budget) => (
                <BudgetMeter key={budget.unit} budget={budget} compact />
              ))}
            </ul>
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
      </section>

      {hotKey === undefined ? (
        <section className="break-key" aria-labelledby="key-title">
          <h2 id="key-title" className="section-title">
            The hot key is not published yet
          </h2>
          <p>
            Until it is, this page cannot sign with it, so it offers no attempts. Each card says what its
            attack tries and which validator refuses it; the project&apos;s end-to-end tests send every one
            of them to a local devnet and check the refusal.
          </p>
        </section>
      ) : (
        <PublishedKeySection hotKey={hotKey} />
      )}

      <section aria-labelledby="attacks-title">
        <h2 id="attacks-title" className="section-title">
          The attacks
        </h2>
        <div className="attacks">
          {ATTACKS.map((attack) => (
            <AttackCard
              key={attack.id}
              attack={attack}
              available={availability(attack.id)}
              onTry={tryAttack(attack.id)}
              waiting={hotKey === undefined ? undefined : "Connect a wallet above to try it."}
              failureText={failureText}
            />
          ))}
        </div>
      </section>

      {hotKey === undefined ? null : <HonestPay hotKey={hotKey} onLanded={refresh} />}
    </div>
  );
}

function PublishedKeySection({ hotKey }: { hotKey: PublishedKey }) {
  return (
    <section className="break-key" aria-labelledby="key-title">
      <h2 id="key-title" className="section-title">
        The published hot key
      </h2>
      <p>
        This is the account&apos;s hot key, in the file format of cardano-cli. The page signs every attempt
        with it; you can also take it and forge transactions of your own. The quorum can freeze it or
        replace it.
      </p>
      <p className="actions">
        <a
          className="button"
          href={`data:application/json;charset=utf-8,${encodeURIComponent(hotKey.file)}`}
          download={HOT_KEY_DOWNLOAD}
        >
          Download {HOT_KEY_DOWNLOAD}
        </a>
      </p>
      <div className="warning-box">
        <p>
          <strong>Each attempt puts up collateral from your wallet</strong>: its smallest UTxO of ADA
          alone holding 5 ADA or more, and your wallet signs for it. The node checks the scripts before
          it takes a transaction, and refuses one whose script fails without taking anything, so the
          collateral stays where it is; the page reads it again after each attempt to show that. This is
          preprod, where ADA has no value.
        </p>
      </div>
      <WalletConnect asks="Connect a browser wallet set to preprod. It puts up the collateral and signs for it; the hot key signs the rest." />
    </section>
  );
}

type PayStep =
  | { kind: "idle"; problem?: string }
  | { kind: "sending" }
  | { kind: "unsure"; txHash: string; message: string; chain: WalletChain; validUntil?: number }
  | { kind: "landed"; txHash: string };

function HonestPay({ hotKey, onLanded }: { hotKey: PublishedKey; onLanded: () => void }) {
  const { connected, disconnect } = useWallet();
  const [step, setStep] = useState<PayStep>({ kind: "idle" });

  useEffect(() => {
    setStep((last) => (last.kind === "sending" || last.kind === "unsure" ? last : { kind: "idle" }));
  }, [connected]);

  const pay = async () => {
    if (connected === undefined) return;
    const { chain } = connected;
    setStep({ kind: "sending" });
    let prepared: { unsignedTx: string };
    let ctx: AttackContext;
    try {
      ctx = await contextFor(connected, hotKey);
      prepared = await throughProxy(chain.provider, () => prepareHonestPay(ctx));
    } catch (error) {
      if (isAccountChange(error)) disconnect(actionText(error));
      setStep({ kind: "idle", problem: actionText(error) });
      return;
    }
    try {
      const txHash = await sending(chain, () => sendHonestPay(ctx, prepared.unsignedTx));
      setStep({ kind: "landed", txHash });
      onLanded();
    } catch (error) {
      const failure = sendFailure(error);
      if (afterSend(failure) === "disconnect") disconnect(failure.message);
      if (afterSend(failure) === "unsure") {
        const txHash = resolveTxHash(prepared.unsignedTx);
        const validUntil = txValidUntil(prepared.unsignedTx, "preprod");
        setStep({ kind: "unsure", txHash, message: failure.message, chain, ...(validUntil === undefined ? {} : { validUntil }) });
      } else setStep({ kind: "idle", problem: failure.message });
    }
  };

  return (
    <section className="attack honest" aria-labelledby="honest-title">
      <h2 id="honest-title" className="attack-title">
        Pay honestly
      </h2>
      <p>
        Sends 1 ADA from the account to its listed payee, signed by the same hot key. The validators let
        this one through, and it counts against today&apos;s budget.
      </p>
      {step.kind === "landed" ? (
        <Landed txHash={step.txHash} what="The payment" />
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
          onClosed={() => setStep({ kind: "idle" })}
          onRefresh={onLanded}
        />
      ) : (
        <p className="actions">
          <button
            type="button"
            className="button"
            disabled={connected === undefined || step.kind === "sending"}
            onClick={() => void pay()}
          >
            {step.kind === "sending" ? "Sending…" : "Pay 1 ADA to the payee"}
          </button>
          {connected === undefined ? <span className="quiet">Connect a wallet above first.</span> : null}
        </p>
      )}
      {step.kind === "idle" && step.problem !== undefined ? (
        <p className="problem" role="alert">
          {step.problem}
        </p>
      ) : null}
    </section>
  );
}
