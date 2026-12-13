"use client";

import {
  type AccountDeployment,
  applyAccountConfig,
  applyPolicy,
  buildCancel,
  buildClose,
  describeTx,
  freezeConfig,
  type PolicyConfig,
  proposeAccountConfig,
  proposePolicy,
  quorumAddress,
  type TxEnvelope,
  vestingUtxos,
} from "imprest-off-chain";
import { useState } from "react";

import { throughProxy, type WalletChain } from "@/lib/chain";
import { timeText } from "@/lib/format";
import { applyView, cancellableVestings, type VestingView } from "@/lib/quorum-view";
import { ACCOUNT_CHANGED, isAccountChange } from "@/lib/send-outcome";
import type { StatusView } from "@/lib/status-view";
import { useWallet } from "@/lib/wallet";

import { Amounts, Hash } from "./bits";
import { PolicyForm } from "./policy-form";
import { useNow } from "./use-account";
import { actionText, WalletConnect } from "./wallet-connect";

type Built = { unsignedTx: string; applyAfter?: number } | string | string[];

const KEY_HASH = /^[0-9a-f]{56}$/;

function envelopesOf(built: Built, d: AccountDeployment): TxEnvelope[] {
  const txs = typeof built === "string" ? [built] : Array.isArray(built) ? built : [built.unsignedTx];
  const applyAfter = typeof built === "object" && !Array.isArray(built) ? built.applyAfter : undefined;
  return txs.map((tx) => ({
    version: 1,
    network: "preprod",
    account: d.wallet.address,
    action: describeTx(tx, d, "preprod").action,
    tx,
    ...(applyAfter === undefined ? {} : { applyAfter }),
  }));
}

export function QuorumActions({
  d,
  view,
  chainNow,
  onBuilt,
}: {
  d: AccountDeployment;
  view: StatusView;
  chainNow: number | undefined;
  onBuilt: (envelopes: TxEnvelope[]) => void;
}) {
  const { connected, disconnect } = useWallet();
  const now = useNow();
  const [busy, setBusy] = useState<string | undefined>(undefined);
  const [problem, setProblem] = useState<{ at: string; text: string } | undefined>(undefined);
  const [hotKey, setHotKey] = useState("");
  const [vestings, setVestings] = useState<VestingView[] | undefined>(undefined);
  const [closing, setClosing] = useState(false);

  const member = connected !== undefined && d.quorum.members.includes(connected.key);
  const notMember =
    connected !== undefined && !member
      ? `This wallet's key ${connected.key} is not one of the quorum's members. A member builds a proposal and ` +
        "signs it first, as its wallet pays the network fee: connect a member's wallet."
      : undefined;
  const ready = member && busy === undefined;

  const build = async (at: string, run: (chain: WalletChain) => Promise<Built>) => {
    if (connected === undefined || !member) return;
    setBusy(at);
    setProblem(undefined);
    try {
      const built = await throughProxy(connected.chain.provider, () => run(connected.chain));
      onBuilt(envelopesOf(built, d));
    } catch (error) {
      if (isAccountChange(error)) disconnect(ACCOUNT_CHANGED);
      else setProblem({ at, text: actionText(error) });
    } finally {
      setBusy(undefined);
    }
  };

  const findVestings = async () => {
    if (connected === undefined || chainNow === undefined) return;
    setBusy("vestings");
    setProblem(undefined);
    try {
      const utxos = await throughProxy(connected.chain.provider, () => vestingUtxos(connected.chain.ctx, 0));
      setVestings(cancellableVestings(utxos, d, view.config.payroll.employees, chainNow));
    } catch (error) {
      setProblem({ at: "vestings", text: actionText(error) });
    } finally {
      setBusy(undefined);
    }
  };

  const problemAt = (at: string) =>
    problem?.at === at ? (
      <p className="problem" role="alert">
        {problem.text}
      </p>
    ) : null;

  const keyProblem =
    hotKey.trim() === "" || KEY_HASH.test(hotKey.trim())
      ? undefined
      : "A hot key is a key hash: 56 hex characters.";
  const proposeKey = () =>
    build("hot key", (chain) =>
      proposeAccountConfig(chain.ctx, d, { members: [hotKey.trim()], threshold: 1 }),
    );
  const quorumAt = quorumAddress(d.quorum, 0);

  return (
    <section className="wallet-form quorum" aria-labelledby="quorum-title">
      <h2 id="quorum-title" className="section-title">
        The quorum&apos;s operations
      </h2>
      <p className="lede-small">
        A member builds a proposal here, and its wallet pays the network fee and puts up the collateral. The
        proposal then goes to the Sign and pass tab, where each member signs it in turn, from this page or from
        a file passed along, until {d.quorum.threshold} of the {d.quorum.members.length} have signed and anyone
        sends it.
      </p>
      <WalletConnect asks="Connect the browser wallet of one of the quorum's members." />
      {notMember === undefined ? null : (
        <p className="problem" role="alert">
          {notMember}
        </p>
      )}

      <section className="quorum-block" aria-labelledby="hot-key-title">
        <h3 id="hot-key-title" className="plan-title">
          The hot key
        </h3>
        {view.frozen ? (
          <p className="quiet">The hot key is frozen: no key can pay until the quorum sets a new one.</p>
        ) : (
          <>
            <p className="quiet">
              Freezing it stops every payment once the quorum applies it. Nothing else changes, and a new hot key
              unfreezes the account.
            </p>
            <p className="actions">
              <button
                type="button"
                className="button"
                disabled={!ready}
                onClick={() => void build("freeze", (chain) => proposeAccountConfig(chain.ctx, d, freezeConfig()))}
              >
                {busy === "freeze" ? "Building the proposal…" : "Propose freezing the hot key"}
              </button>
            </p>
            {problemAt("freeze")}
          </>
        )}
        <div className="field">
          <label className="field-label" htmlFor="new-hot-key">
            {view.frozen ? "Unfreeze it with a new hot key" : "Rotate it to a new hot key"}
          </label>
          <span className="key-entry">
            <input
              id="new-hot-key"
              className="input input-hash"
              autoComplete="off"
              spellCheck={false}
              placeholder="Key hash, 56 hex characters"
              value={hotKey}
              onChange={(event) => setHotKey(event.target.value)}
            />
            <button
              type="button"
              className="button-quiet"
              disabled={connected === undefined}
              onClick={() => connected !== undefined && setHotKey(connected.key)}
            >
              Use this wallet&apos;s key
            </button>
          </span>
        </div>
        {keyProblem === undefined ? null : <p className="problem">{keyProblem}</p>}
        <p className="actions">
          <button
            type="button"
            className="button"
            disabled={!ready || hotKey.trim() === "" || keyProblem !== undefined}
            onClick={() => void proposeKey()}
          >
            {busy === "hot key"
              ? "Building the proposal…"
              : view.frozen
                ? "Propose unfreezing with this key"
                : "Propose this hot key"}
          </button>
        </p>
        {problemAt("hot key")}
      </section>

      <section className="quorum-block" aria-labelledby="apply-title">
        <h3 id="apply-title" className="plan-title">
          Apply a change
        </h3>
        {view.pending.length === 0 ? (
          <p className="quiet">No change is waiting to apply.</p>
        ) : (
          <ul className="pending-list">
            {view.pending.map((change) => {
              const state = now === undefined ? { ready: false } : applyView(change.applyAfter, now);
              const what =
                change.kind === "policy"
                  ? "the new policy"
                  : change.signers.frozen
                    ? "the freeze"
                    : "the new hot key";
              const at = `apply ${change.kind}`;
              return (
                <li key={change.kind} className="pending-item">
                  <p>
                    Apply {what}, which the quorum can do from {timeText(change.applyAfter)}.
                  </p>
                  {state.ready ? null : state.wait === undefined ? null : (
                    <p className="quiet">
                      In <span className="reset-clock">{state.wait}</span>.
                    </p>
                  )}
                  <p className="actions">
                    <button
                      type="button"
                      className="button"
                      disabled={!ready || !state.ready}
                      onClick={() =>
                        void build(at, (chain) =>
                          change.kind === "policy" ? applyPolicy(chain.ctx, d) : applyAccountConfig(chain.ctx, d),
                        )
                      }
                    >
                      {busy === at ? "Building the apply…" : `Apply ${what}`}
                    </button>
                  </p>
                  {problemAt(at)}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="quorum-block" aria-labelledby="policy-title">
        <PolicyForm
          d={d}
          view={view}
          busy={busy === "policy"}
          disabled={!ready}
          onPropose={(config: PolicyConfig) => void build("policy", (chain) => proposePolicy(chain.ctx, d, config))}
        />
        {problemAt("policy")}
      </section>

      <section className="quorum-block" aria-labelledby="cancel-title">
        <h3 id="cancel-title" className="plan-title">
          Take back an unclaimed payroll vesting
        </h3>
        <p className="quiet">
          Once a vesting&apos;s recovery time has passed, the quorum can take what is left of it to its own address.
          This looks for the vestings of the policy&apos;s employees that this quorum locked.
        </p>
        <p className="actions">
          <button type="button" className="button-quiet" disabled={connected === undefined || busy !== undefined} onClick={() => void findVestings()}>
            {busy === "vestings" ? "Looking for vestings…" : "Look for vestings to take back"}
          </button>
        </p>
        {problemAt("vestings")}
        {vestings === undefined ? null : vestings.length === 0 ? (
          <p className="quiet">None: no vesting of the listed employees is past its recovery time.</p>
        ) : (
          <ul className="pending-list">
            {vestings.map((vesting) => (
              <li key={vesting.ref} className="pending-item">
                <p>
                  For <Hash value={vesting.beneficiary.replace(/^script /, "")} />, recoverable since{" "}
                  {timeText(vesting.recoveryTime)}:
                </p>
                <Amounts amounts={vesting.amounts} none="Nothing." />
                <p className="actions">
                  <button
                    type="button"
                    className="button"
                    disabled={!ready}
                    onClick={() => void build(`cancel ${vesting.ref}`, (chain) => buildCancel(chain.ctx, d, vesting.utxo))}
                  >
                    {busy === `cancel ${vesting.ref}` ? "Building…" : "Take it back for the quorum"}
                  </button>
                </p>
                {problemAt(`cancel ${vesting.ref}`)}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="quorum-block" aria-labelledby="close-title">
        <h3 id="close-title" className="plan-title">
          Close the account
        </h3>
        <p className="quiet">
          Closing burns the wallet&apos;s token and both Settings, and takes back the reference scripts. It takes
          two transactions: the second takes back the scripts and can be sent once the first has landed.
        </p>
        <label className="confirm">
          <input type="checkbox" checked={closing} onChange={(event) => setClosing(event.target.checked)} /> Everything
          the account holds goes to the quorum&apos;s address, <Hash value={quorumAt} keep={12} />, and the account
          stops for good.
        </label>
        <p className="actions">
          <button
            type="button"
            className="button button-danger"
            disabled={!ready || !closing}
            onClick={() => void build("close", (chain) => buildClose(chain.ctx, d))}
          >
            {busy === "close" ? "Building the closing transactions…" : "Close the account"}
          </button>
        </p>
        {problemAt("close")}
      </section>

      <section className="quorum-block" aria-labelledby="cli-title">
        <h3 id="cli-title" className="plan-title">
          Swapping the instance and migrating
        </h3>
        <p className="quiet">
          Moving to a new budget_policy instance and moving to a new quorum are done from the command line, with{" "}
          <code>publish-instance</code>, <code>swap</code> and <code>migrate</code>. Each writes a new account file,
          which this page reads from the repository and cannot write. Migrating also launches a new account that
          the new quorum&apos;s members sign, which takes more than one wallet at once.
        </p>
      </section>
    </section>
  );
}
