import "./globals.css";

import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";

import { WalletProvider } from "@/lib/wallet";

export const metadata: Metadata = {
  title: { default: "Imprest", template: "%s | Imprest" },
  description: "Team accounts on Cardano with a budget per asset and per period.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <a className="skip" href="#main">
          Skip to the content
        </a>
        <header className="site-head">
          <Link href="/" className="wordmark">
            Imprest
          </Link>
          <span className="network" title="Cardano preprod testnet: test ADA only">
            preprod
          </span>
          <nav className="site-nav" aria-label="Main">
            <Link href="/">Accounts</Link>
            <Link href="/open">Open an account file</Link>
            <Link href="/break-it">Break it</Link>
          </nav>
        </header>
        <main id="main" className="site-main">
          <WalletProvider>{children}</WalletProvider>
        </main>
        <footer className="site-foot">
          <p>
            Runs on the Cardano preprod testnet, where ADA has no value. The validators are not
            audited.{" "}
            <a href="https://github.com/ruizemanuel/imprest" target="_blank" rel="noreferrer">
              Source code
            </a>
          </p>
        </footer>
      </body>
    </html>
  );
}
