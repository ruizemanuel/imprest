"use client";

import { resolveTxHash } from "@meshsdk/core";
import {
  type AccountDeployment,
  accountPolicies,
  describeError,
  envelopeToJson,
  type ResolvedInput,
  resolveInputs,
  signAsMember,
  SpendsOwnFundsError,
  submitSigned,
  type TxEnvelope,
} from "imprest-off-chain";
import { useEffect, useMemo, useRef, useState } from "react";

import { browserProvider, sending } from "@/lib/chain";
import { clockText, timeText } from "@/lib/format";
import {
  type EnvelopeView,
  envelopeFileName,
  ownSpendConfirm,
  ownSpendNote,
  passState,
  readEnvelope,
  readsEvery,
} from "@/lib/quorum-view";
import { ACCOUNT_CHANGED, afterSend, isAccountChange, sendFailure } from "@/lib/send-outcome";
import { useWallet } from "@/lib/wallet";

import { Hash } from "./bits";
import { useNow } from "./use-account";
import { Landed, Unsure, WalletConnect } from "./wallet-connect";

type Step =
  | { kind: "idle"; problem?: string }
  | { kind: "signing" }
  | { kind: "own-funds"; note: string; confirm: string }
  | { kind: "sending" }
  | { kind: "unsure"; txHash: string; message: string }
  | { kind: "landed"; txHash: string; applyAfter?: number };

async function inputsOf(
  cache: Map<string, readonly ResolvedInput[]>,
  chain: Parameters<typeof resolveInputs>[0],
  tx: string,
): Promise<readonly ResolvedInput[]> {
  const txHash = resolveTxHash(tx);
  const known = cache.get(txHash);
  if (known !== undefined && readsEvery(tx, known)) return known;
  const read = await resolveInputs(chain, tx).catch(() => undefined);
  if (read === undefined) return known ?? [];
  cache.set(txHash, read);
  return read;
}

function download(view: EnvelopeView) {
  const url = URL.createObjectURL(new Blob([envelopeToJson(view.envelope)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = envelopeFileName(view);
  link.click();
  URL.revokeObjectURL(url);
}

export function SignAndPass({
  d,
  queue,
  setQueue,
  onLanded,
}: {
  d: AccountDeployment;
  queue: TxEnvelope[];
  setQueue: (queue: TxEnvelope[]) => void;
  onLanded: () => void;
}) {
  const { connected, disconnect } = useWallet();
  const now = useNow();
  const visitor = useMemo(() => ({ provider: browserProvider() }), []);
  const chain = connected?.chain ?? visitor;
  const [pasted, setPasted] = useState("");
  const [view, setView] = useState<EnvelopeView | undefined>(undefined);
  const [readProblem, setReadProblem] = useState<string | undefined>(undefined);
  const [step, setStep] = useState<Step>({ kind: "idle" });
  const inputsRead = useRef(new Map<string, readonly ResolvedInput[]>());
  const current = queue[0];

  useEffect(() => {
    let stale = false;
    if (current === undefined) {
      setView(undefined);
      return;
    }
    const reading = inputsOf(inputsRead.current, visitor, current.tx);
    reading.then((inputs) => readEnvelope(envelopeToJson(current), d, inputs)).then(
      (read) => {
        if (stale) return;
        setView(read);
        setReadProblem(undefined);
      },
      (error: unknown) => {
        if (stale) return;
        setView(undefined);
        setReadProblem(describeError(error));
      },
    );
    return () => {
      stale = true;
    };
  }, [current, d, visitor]);

  const load = async (text: string) => {
    setStep({ kind: "idle" });
    try {
      const read = await readEnvelope(text, d);
      setQueue([read.envelope]);
      setReadProblem(undefined);
      setPasted("");
    } catch (error) {
      setReadProblem(describeError(error));
    }
  };

  const sign = async (spendOwn = false) => {
    if (connected === undefined || current === undefined) return;
    setStep({ kind: "signing" });
    try {
      const resolved = await inputsOf(inputsRead.current, visitor, current.tx);
      const { tx } = await signAsMember(connected.api, current.tx, d.quorum, {
        spendOwn,
        resolved,
        policies: accountPolicies(d),
      });
      setQueue([{ ...current, tx }, ...queue.slice(1)]);
      setStep({ kind: "idle" });
    } catch (error) {
      if (error instanceof SpendsOwnFundsError) {
        setStep({ kind: "own-funds", note: ownSpendNote(error), confirm: ownSpendConfirm(error) });
      } else if (isAccountChange(error)) {
        disconnect(ACCOUNT_CHANGED);
        setStep({ kind: "idle" });
      } else setStep({ kind: "idle", problem: describeError(error) });
    }
  };

  const submit = async () => {
    if (current === undefined || view === undefined) return;
    setStep({ kind: "sending" });
    try {
      const txHash = await sending(chain, () => submitSigned(chain, current.tx, { network: "preprod" }));
      setStep({ kind: "landed", txHash, ...(view.applyAfter === undefined ? {} : { applyAfter: view.applyAfter }) });
      setQueue(queue.slice(1));
      onLanded();
    } catch (error) {
      const failure = sendFailure(error, { passed: true });
      if (afterSend(failure) === "unsure") {
        setStep({ kind: "unsure", txHash: view.txHash, message: failure.message });
      } else setStep({ kind: "idle", problem: failure.message });
    }
  };

  const state = view === undefined || now === undefined ? undefined : passState(view, connected?.key, now);
  const busy = step.kind === "signing" || step.kind === "sending" || step.kind === "own-funds";

  return (
    <section className="wallet-form" aria-labelledby="pass-title">
      <h2 id="pass-title" className="section-title">
        Sign and pass
      </h2>
      <p className="lede-small">
        A proposal travels between the quorum&apos;s members as a small file: the transaction and the signatures
        it holds so far, nothing secret. Each member opens it here, checks what it does, signs it with their
        wallet and passes it on. Once it holds enough signatures, anyone sends it.
      </p>

      {step.kind === "landed" ? (
        <>
          <Landed txHash={step.txHash} what="The transaction" />
          {step.applyAfter === undefined ? null : (
            <p>
              The change applies from {timeText(step.applyAfter)}: apply it then from the Quorum tab.
            </p>
          )}
        </>
      ) : null}
      {step.kind === "unsure" ? (
        <Unsure
          txHash={step.txHash}
          message={step.message}
          provider={chain.provider}
          {...(view?.validUntil === undefined ? {} : { validUntil: view.validUntil })}
          onFound={(txHash) => {
            setStep({ kind: "landed", txHash });
            setQueue(queue.slice(1));
            onLanded();
          }}
          onClosed={() => setStep({ kind: "idle" })}
          onRefresh={onLanded}
        />
      ) : null}

      {current === undefined ? (
        <div className="envelope-open">
          <label className="paste-label" htmlFor="envelope-text">
            Paste a transaction file another member passed you
          </label>
          <textarea
            id="envelope-text"
            className="input envelope-text"
            rows={5}
            spellCheck={false}
            value={pasted}
            onChange={(event) => setPasted(event.target.value)}
          />
          <p className="actions">
            <button type="button" className="button" disabled={pasted.trim() === ""} onClick={() => void load(pasted)}>
              Read it
            </button>
            <label className="file-pick">
              <span className="file-pick-label">Or open the file</span>{" "}
              <input
                type="file"
                accept="application/json,.json"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file !== undefined) void file.text().then(load);
                  event.target.value = "";
                }}
              />
            </label>
          </p>
          {readProblem === undefined ? null : (
            <p className="problem" role="alert">
              {readProblem}
            </p>
          )}
        </div>
      ) : view === undefined ? (
        readProblem === undefined ? (
          <p className="reading" role="status">
            Reading the transaction…
          </p>
        ) : (
          <p className="problem" role="alert">
            {readProblem}
          </p>
        )
      ) : (
        <section className="plan" aria-labelledby="envelope-title">
          <h3 id="envelope-title" className="plan-title">
            {view.headline}
          </h3>
          <pre className="tx-summary">{view.details.join("\n")}</pre>
          <dl className="plan-lines">
            <dt>Signatures</dt>
            <dd>
              <p>
                <span className="figure">{view.signed.length}</span> of the {view.threshold} it needs
                {view.enough ? ", so it can be sent." : `: ${view.threshold - view.signed.length} more to go.`}
              </p>
              <ul className="keys">
                {d.quorum.members.map((member) => (
                  <li key={member}>
                    <Hash value={member} /> {view.signed.includes(member) ? "signed" : "not yet"}
                    {connected?.key === member ? " (this wallet)" : ""}
                  </li>
                ))}
              </ul>
            </dd>
            <dt>Window</dt>
            <dd>
              {view.validUntil === undefined ? (
                <p>It has no deadline.</p>
              ) : state?.expired ? (
                <p className="problem" role="alert">
                  Its window closed at {clockText(view.validUntil)}, so it can no longer land: build the proposal
                  again from the Quorum tab and pass the new one around.
                </p>
              ) : (
                <p>
                  It can land until {clockText(view.validUntil)}
                  {state?.left === undefined ? "" : <>, for another <span className="reset-clock">{state.left}</span></>}.
                </p>
              )}
              {view.applyAfter === undefined || state?.expired ? null : (
                <p className="quiet">Once it lands, the change applies from {timeText(view.applyAfter)}.</p>
              )}
            </dd>
          </dl>
          <WalletConnect asks="To sign, connect the browser wallet of a quorum member who has not signed yet." />
          {state?.signNote === undefined || state.expired ? null : <p className="quiet">{state.signNote}</p>}
          {state?.submitNote === undefined ? null : <p className="quiet">{state.submitNote}</p>}
          {step.kind === "idle" && step.problem !== undefined ? (
            <p className="problem" role="alert">
              {step.problem}
            </p>
          ) : null}
          {step.kind === "own-funds" ? (
            <div role="alert">
              <p className="warning">{step.note}</p>
              <p className="actions">
                <button type="button" className="button" onClick={() => void sign(true)}>
                  {step.confirm}
                </button>
                <button type="button" className="button-quiet" onClick={() => setStep({ kind: "idle" })}>
                  Do not sign
                </button>
              </p>
            </div>
          ) : null}
          <p className="actions">
            <button type="button" className="button" disabled={busy || state?.canSign !== true} onClick={() => void sign()}>
              {step.kind === "signing" ? "Approve it in your wallet…" : "Sign"}
            </button>
            <button
              type="button"
              className="button"
              disabled={busy || state?.canSubmit !== true || step.kind === "unsure"}
              onClick={() => void submit()}
            >
              {step.kind === "sending" ? "Sending, then waiting for a block…" : "Submit"}
            </button>
            <button type="button" className="button-quiet" onClick={() => download(view)}>
              Download it to pass on
            </button>
            <button
              type="button"
              className="button-quiet"
              disabled={busy}
              onClick={() => {
                setQueue([]);
                setStep({ kind: "idle" });
              }}
            >
              Put it away
            </button>
          </p>
          {queue.length > 1 ? (
            <p className="quiet">
              Another transaction follows this one: it spends what this one creates, so it comes up here once this
              one has landed.
            </p>
          ) : null}
        </section>
      )}
    </section>
  );
}
