import Link from "next/link";

import { AccountSummary } from "@/components/deployed-account";
import { ACCOUNT_NAMES } from "@/lib/account-names";

export default function Home() {
  return (
    <>
      <section className="intro">
        <h1 className="page-title">A team account on Cardano with a budget per asset and per period.</h1>
        <p className="lede">
          A hot key pays the team&apos;s listed payees and employees with one signature, up to a budget
          for each asset that resets every period. A quorum of the team&apos;s keys sets those rules,
          can freeze the hot key, and can close the account and take everything. The validators
          enforce all of it.
        </p>
      </section>
      <section className="accounts" aria-label="Accounts on preprod">
        {ACCOUNT_NAMES.map((name) => (
          <AccountSummary key={name} name={name} />
        ))}
      </section>
      <p className="open-link">
        Have an account of your own on preprod? <Link href="/open">Open its account file</Link> to see
        its status.
      </p>
    </>
  );
}
