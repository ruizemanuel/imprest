"use client";

import { type AccountDeployment, type PolicyConfig, policyConfigToText } from "imprest-off-chain";
import { useMemo, useRef, useState } from "react";

import {
  draftOf,
  type EmployeeEntry,
  type ListEntry,
  type PolicyDraft,
  reviewDraft,
  TIME_UNITS,
  type TimeField,
} from "@/lib/quorum-view";
import type { StatusView } from "@/lib/status-view";

function TimeInput({
  id,
  label,
  field,
  onChange,
}: {
  id: string;
  label: string;
  field: TimeField;
  onChange: (field: TimeField) => void;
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
          value={field.text}
          onChange={(event) => onChange({ ...field, text: event.target.value })}
        />
        <select
          className="input"
          aria-label={`${label}, unit`}
          value={field.unit}
          onChange={(event) => onChange({ ...field, unit: event.target.value as TimeField["unit"] })}
        >
          {TIME_UNITS.map((unit) => (
            <option key={unit} value={unit}>
              {unit}
            </option>
          ))}
        </select>
      </span>
    </div>
  );
}

function TextList({
  title,
  noun,
  hint,
  entries,
  wide,
  onChange,
  nextId,
}: {
  title: string;
  noun: string;
  hint: string;
  entries: ListEntry[];
  wide: boolean;
  onChange: (entries: ListEntry[]) => void;
  nextId: () => number;
}) {
  return (
    <fieldset className="policy-list">
      <legend className="pay-row-title">{title}</legend>
      <p className="quiet">{hint}</p>
      {entries.length === 0 ? <p className="quiet">None.</p> : null}
      <ol className="policy-entries">
        {entries.map((entry, k) => (
          <li key={entry.id} className="policy-entry">
            <input
              className={wide ? "input input-wide" : "input input-hash"}
              aria-label={`${noun} ${k + 1}`}
              autoComplete="off"
              spellCheck={false}
              value={entry.value}
              onChange={(event) =>
                onChange(entries.map((each) => (each.id === entry.id ? { ...each, value: event.target.value } : each)))
              }
            />
            <button
              type="button"
              className="button-quiet"
              onClick={() => onChange(entries.filter((each) => each.id !== entry.id))}
            >
              Remove
            </button>
          </li>
        ))}
      </ol>
      <button type="button" className="button-quiet" onClick={() => onChange([...entries, { id: nextId(), value: "" }])}>
        Add {noun.toLowerCase()}
      </button>
    </fieldset>
  );
}

function EmployeeList({
  entries,
  onChange,
  nextId,
}: {
  entries: EmployeeEntry[];
  onChange: (entries: EmployeeEntry[]) => void;
  nextId: () => number;
}) {
  const set = (id: number, change: Partial<EmployeeEntry>) =>
    onChange(entries.map((each) => (each.id === id ? { ...each, ...change } : each)));
  return (
    <fieldset className="policy-list">
      <legend className="pay-row-title">Payroll employees</legend>
      <p className="quiet">The key hash each employee claims with, or a script&apos;s hash.</p>
      {entries.length === 0 ? <p className="quiet">None.</p> : null}
      <ol className="policy-entries">
        {entries.map((entry, k) => (
          <li key={entry.id} className="policy-entry">
            <select
              className="input"
              aria-label={`Employee ${k + 1}, kind`}
              value={entry.kind}
              onChange={(event) => set(entry.id, { kind: event.target.value as EmployeeEntry["kind"] })}
            >
              <option value="key">key</option>
              <option value="script">script</option>
            </select>
            <input
              className="input input-hash"
              aria-label={`Employee ${k + 1}`}
              autoComplete="off"
              spellCheck={false}
              value={entry.hash}
              onChange={(event) => set(entry.id, { hash: event.target.value })}
            />
            <button
              type="button"
              className="button-quiet"
              onClick={() => onChange(entries.filter((each) => each.id !== entry.id))}
            >
              Remove
            </button>
          </li>
        ))}
      </ol>
      <button
        type="button"
        className="button-quiet"
        onClick={() => onChange([...entries, { id: nextId(), kind: "key", hash: "" }])}
      >
        Add employee
      </button>
    </fieldset>
  );
}

export function PolicyForm({
  d,
  view,
  busy,
  disabled,
  onPropose,
}: {
  d: AccountDeployment;
  view: StatusView;
  busy: boolean;
  disabled: boolean;
  onPropose: (config: PolicyConfig) => void;
}) {
  const [draft, setDraft] = useState<PolicyDraft>(() => draftOf(view.config));
  const ids = useRef(10_000);
  const nextId = () => ids.current++;
  const review = useMemo(
    () => reviewDraft(draft, { hotKeys: view.signers.members, feeAddress: d.budgetParams.feeAddress }),
    [draft, view.signers.members, d.budgetParams.feeAddress],
  );
  const unchanged =
    review.config !== undefined && policyConfigToText(review.config) === policyConfigToText(view.config);
  const set = (change: Partial<PolicyDraft>) => setDraft((last) => ({ ...last, ...change }));

  return (
    <form
      className="policy-form"
      aria-labelledby="policy-form-title"
      onSubmit={(event) => {
        event.preventDefault();
        if (review.config !== undefined && review.problems.length === 0) onPropose(review.config);
      }}
    >
      <h3 id="policy-form-title" className="plan-title">
        Propose a new policy
      </h3>
      <p className="quiet">
        It starts from the policy in force. Each change is checked here against what the policy_settings validator
        accepts, so a proposal it would refuse is never built.
      </p>
      <fieldset className="policy-list">
        <legend className="pay-row-title">Budgets per period</legend>
        <p className="quiet">
          ADA, or a token&apos;s unit: its policy ID followed by its asset name, in hex. ADA is written in ADA, a
          token in whole units.
        </p>
        <ol className="policy-entries">
          {draft.budgets.map((entry, k) => (
            <li key={entry.id} className="policy-entry">
              <input
                className="input input-hash"
                aria-label={`Budget ${k + 1}, asset`}
                autoComplete="off"
                spellCheck={false}
                value={entry.unit}
                onChange={(event) =>
                  set({
                    budgets: draft.budgets.map((each) =>
                      each.id === entry.id ? { ...each, unit: event.target.value } : each,
                    ),
                  })
                }
              />
              <input
                className="input input-short"
                aria-label={`Budget ${k + 1}, cap`}
                inputMode="decimal"
                autoComplete="off"
                value={entry.amount}
                onChange={(event) =>
                  set({
                    budgets: draft.budgets.map((each) =>
                      each.id === entry.id ? { ...each, amount: event.target.value } : each,
                    ),
                  })
                }
              />
              <button
                type="button"
                className="button-quiet"
                onClick={() => set({ budgets: draft.budgets.filter((each) => each.id !== entry.id) })}
              >
                Remove
              </button>
            </li>
          ))}
        </ol>
        <button
          type="button"
          className="button-quiet"
          onClick={() => set({ budgets: [...draft.budgets, { id: nextId(), unit: "", amount: "" }] })}
        >
          Add a budget
        </button>
      </fieldset>
      <div className="field">
        <label className="field-label" htmlFor="policy-max-fee">
          Most a payment&apos;s network fee may be, in ADA
        </label>
        <input
          id="policy-max-fee"
          className="input input-short"
          inputMode="decimal"
          autoComplete="off"
          value={draft.maxTxFee}
          onChange={(event) => set({ maxTxFee: event.target.value })}
        />
      </div>
      <TextList
        title="Payees"
        noun="Payee"
        hint="The addresses the hot key may pay, each paid to a key."
        entries={draft.payees}
        wide
        onChange={(payees) => set({ payees })}
        nextId={nextId}
      />
      <EmployeeList entries={draft.employees} onChange={(employees) => set({ employees })} nextId={nextId} />
      <div className="durations">
        <TimeInput
          id="policy-min-duration"
          label="Shortest vesting"
          field={draft.minDuration}
          onChange={(minDuration) => set({ minDuration })}
        />
        <TimeInput
          id="policy-max-duration"
          label="Longest vesting"
          field={draft.maxDuration}
          onChange={(maxDuration) => set({ maxDuration })}
        />
        <TimeInput
          id="policy-start-margin"
          label="A vesting starts within"
          field={draft.startMargin}
          onChange={(startMargin) => set({ startMargin })}
        />
        <TimeInput
          id="policy-recovery-grace"
          label="The quorum takes back what is unclaimed, at most this long after a vesting ends"
          field={draft.recoveryGrace}
          onChange={(recoveryGrace) => set({ recoveryGrace })}
        />
      </div>
      <TextList
        title="Funders"
        noun="Funder"
        hint="The key hashes whose deposits the account accepts."
        entries={draft.funders}
        wide={false}
        onChange={(funders) => set({ funders })}
        nextId={nextId}
      />
      <div className="policy-review" aria-live="polite">
        {review.problems.length > 0 ? (
          <>
            <p className="problem">This policy cannot be proposed:</p>
            <ul className="problems">
              {review.problems.map((problem) => (
                <li key={problem}>{problem}</li>
              ))}
            </ul>
          </>
        ) : unchanged ? (
          <p className="quiet">This is the policy in force: change something to propose it.</p>
        ) : (
          <p className="checked">The validator would accept this policy, and it fits within the network&apos;s limits.</p>
        )}
        {review.warnings.length > 0 ? (
          <>
            <p className="warning">
              {review.problems.length === 0 ? "It would accept it, but look again:" : "Look again, too:"}
            </p>
            <ul className="warnings">
              {review.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          </>
        ) : null}
      </div>
      <p className="actions">
        <button
          type="submit"
          className="button"
          disabled={disabled || busy || unchanged || review.config === undefined || review.problems.length > 0}
        >
          {busy ? "Building the proposal…" : "Propose this policy"}
        </button>
        <button type="button" className="button-quiet" onClick={() => setDraft(draftOf(view.config))}>
          Start again from the policy in force
        </button>
      </p>
    </form>
  );
}
