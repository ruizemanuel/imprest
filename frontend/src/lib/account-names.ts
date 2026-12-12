export const ACCOUNT_NAMES = ["demo", "open"] as const;

export type DeployedName = (typeof ACCOUNT_NAMES)[number];

export const ABOUT: Readonly<Record<DeployedName, string>> = {
  demo: "The account for trying every feature. Its hot key is private.",
  open: "Small budgets, made so that its hot key can be published for anyone to try.",
};

export const isDeployedName = (name: string): name is DeployedName =>
  (ACCOUNT_NAMES as readonly string[]).includes(name);
