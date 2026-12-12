"use client";

import type { Attack, AttackOutcome } from "imprest-off-chain";
import { useState } from "react";

import {
  type PlaceCheck,
  placeText,
  scriptLabel,
  specLink,
  unavailableText,
  verdictOf,
} from "@/lib/attack-view";
import { explorer } from "@/lib/format";

import { Hash } from "./bits";

export type Attempt = { outcome: AttackOutcome; check: PlaceCheck | { problem: string } | undefined };

type Step =
  | { kind: "idle"; problem?: string }
  | { kind: "trying" }
  | { kind: "done"; attempt: Attempt };

export function AttackCard({
  attack,
  available,
  onTry,
  waiting,
  failureText,
}: {
  attack: Attack;
  available: boolean | undefined;
  onTry: (() => Promise<Attempt>) | undefined;
  waiting: string | undefined;
  failureText: (error: unknown) => string;
}) {
  const [step, setStep] = useState<Step>({ kind: "idle" });
  const spec = specLink(attack.spec);
  const titleId = `attack-${attack.id}`;

  const run = async () => {
    if (onTry === undefined) return;
    setStep({ kind: "trying" });
    try {
      setStep({ kind: "done", attempt: await onTry() });
    } catch (error) {
      setStep({ kind: "idle", problem: failureText(error) });
    }
  };

  return (
    <article className="attack" aria-labelledby={titleId}>
      <h3 id={titleId} className="attack-title">
        {attack.title}
      </h3>
      <p>{attack.claim}</p>
      <p className="quiet">
        Refused by <strong>{scriptLabel(attack.rejectedBy)}</strong>, by the rules in{" "}
        <a href={spec.href} target="_blank" rel="noreferrer">
          {spec.text}
        </a>{" "}
        of the spec.
      </p>
      {onTry === undefined ? (
        waiting === undefined ? null : <p className="quiet">{waiting}</p>
      ) : available === false ? (
        <p className="quiet">{unavailableText(attack.id)}</p>
      ) : (
        <p className="actions">
          <button
            type="button"
            className="button"
            disabled={step.kind === "trying" || available === undefined}
            onClick={() => void run()}
          >
            {step.kind === "trying" ? "Trying…" : step.kind === "done" ? "Try it again" : "Try it"}
          </button>
        </p>
      )}
      {step.kind === "idle" && step.problem !== undefined ? (
        <p className="problem" role="alert">
          {step.problem}
        </p>
      ) : null}
      {step.kind === "done" ? <AttemptResult attack={attack} attempt={step.attempt} /> : null}
    </article>
  );
}

function AttemptResult({ attack, attempt }: { attack: Attack; attempt: Attempt }) {
  const { outcome, check } = attempt;
  const verdict = verdictOf(outcome, attack.rejectedBy);
  if (!outcome.rejected) {
    return (
      <div className="problem" role="alert">
        <p>{verdict.text}</p>
        <p>
          Transaction <Hash value={outcome.txHash} href={explorer.transaction(outcome.txHash)} keep={10} />.
        </p>
      </div>
    );
  }
  return (
    <div className={verdict.tone === "refused" ? "refused" : "problem"} role="status">
      <p>
        <strong>{verdict.text}</strong>
      </p>
      <p className="quiet">
        Script hash <Hash value={outcome.script.hash} keep={10} />, purpose {outcome.script.purpose}.
      </p>
      <details className="node-answer">
        <summary>What the node answered</summary>
        <pre className="tx-summary">{outcome.message}</pre>
      </details>
      {check === undefined ? null : "problem" in check ? (
        <p className="problem">The check that nothing moved failed: {check.problem}</p>
      ) : (
        <p>{placeText(check)}</p>
      )}
    </div>
  );
}
