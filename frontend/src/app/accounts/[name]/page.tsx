import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { DeployedAccount } from "@/components/deployed-account";
import { ACCOUNT_NAMES, isDeployedName } from "@/lib/account-names";

type Params = { params: Promise<{ name: string }> };

export const dynamicParams = false;

export function generateStaticParams() {
  return ACCOUNT_NAMES.map((name) => ({ name }));
}

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { name } = await params;
  return { title: `The ${name} account` };
}

export default async function AccountPage({ params }: Params) {
  const { name } = await params;
  if (!isDeployedName(name)) notFound();
  return <DeployedAccount name={name} />;
}
