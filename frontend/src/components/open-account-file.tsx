"use client";

import { type AccountDeployment, accountFromJson } from "imprest-off-chain";
import { type ChangeEvent, type FormEvent, useState } from "react";

import { AccountPanel } from "./account-panel";

const MAX_FILE_BYTES = 1_000_000;

type Opened = { deployment: AccountDeployment; name: string };

function decode(json: string): AccountDeployment {
  const deployment = accountFromJson(json);
  if (deployment.networkId !== 0) {
    throw new Error("This account file is for mainnet, and this page reads Cardano preprod.");
  }
  return deployment;
}

export function OpenAccountFile() {
  const [opened, setOpened] = useState<Opened>();
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<string>();

  const open = (json: string, name: string) => {
    try {
      setOpened({ deployment: decode(json), name });
      setProblem(undefined);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    }
  };

  const onFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file === undefined) return;
    if (file.size > MAX_FILE_BYTES) {
      setProblem(`${file.name} is larger than any account file. Choose the JSON file that create wrote.`);
      return;
    }
    open(await file.text(), file.name.replace(/\.json$/i, ""));
  };

  const onPaste = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    open(text, "Your account");
  };

  if (opened !== undefined) {
    return (
      <>
        <p className="open-again">
          <button type="button" className="button-quiet" onClick={() => setOpened(undefined)}>
            Open another account file
          </button>
        </p>
        <AccountPanel deployment={opened.deployment} name={opened.name} />
      </>
    );
  }

  return (
    <section className="open">
      <h1 className="page-title">Open an account file</h1>
      <p className="lede">
        An account file is the JSON that <code>create</code> writes: the account&apos;s scripts, seeds
        and reference inputs, and nothing secret. This page reads it in your browser and shows the
        account&apos;s status on preprod.
      </p>
      <div className="open-ways">
        <label className="file-pick">
          <span className="file-pick-label">Choose an account file</span>
          <input type="file" accept="application/json,.json" onChange={(event) => void onFile(event)} />
        </label>
        <form className="paste" onSubmit={onPaste}>
          <label htmlFor="account-json" className="paste-label">
            Or paste its contents
          </label>
          <textarea
            id="account-json"
            rows={10}
            spellCheck={false}
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder='{ "version": 1, "networkId": 0, … }'
          />
          <button type="submit" className="button" disabled={text.trim() === ""}>
            Open account
          </button>
        </form>
      </div>
      {problem === undefined ? null : (
        <p className="problem" role="alert">
          {problem}
        </p>
      )}
    </section>
  );
}
