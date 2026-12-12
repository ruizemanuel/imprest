import { inspect } from "node:util";

import type { AccountDeployment } from "./account.js";
import { findValidator, hasBundledBlueprint } from "./blueprint.js";
import { chainTime } from "./chain.js";
import { redactSecrets } from "./http.js";
import {
  createProvider,
  DEPLOYMENT_FILE,
  loadDeployment,
  loadEnv,
  type ReadEnv,
  resolveNetwork,
} from "./node.js";
import { scriptStoreAddress } from "./scripts.js";
import { formatStatus, readAccount } from "./status.js";

async function printAccount(env: ReadEnv, deployment: AccountDeployment): Promise<void> {
  if (deployment.networkId !== env.networkId) {
    throw new Error(
      `The account is on network ${deployment.networkId}, but CARDANO_NETWORK ${env.network} ` +
        `is on network ${env.networkId}`,
    );
  }
  const provider = createProvider(env.provider);
  const network = await resolveNetwork(env, provider);
  const now = await chainTime(provider);
  const status = await readAccount({ provider, network }, deployment, now);
  console.log("");
  console.log(formatStatus(status, deployment, now));
}

async function printStatus(path: string): Promise<void> {
  const deployment = loadDeployment(path);

  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log(
      "Build the on-chain component first:  just -f ../on-chain/Justfile build",
    );
    return;
  }

  console.log("Bundled on-chain blueprint:");
  console.log(`  script_store: ${findValidator("script_store.script_store.else").hash}`);
  console.log("");

  const env = loadEnv({ signing: false });
  if (!env.ok) {
    console.log("To read the chain, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
  } else {
    console.log(`Script store address: ${scriptStoreAddress(env.env.networkId)}`);
  }

  if (deployment === null) {
    console.log(`No account file found at ${path}: pass the path of one to read its account.`);
  } else if (env.ok) {
    await printAccount(env.env, deployment);
  } else {
    console.log(`Reading the account in ${path} needs the same settings.`);
  }
}

async function main(): Promise<void> {
  const [command, file = DEPLOYMENT_FILE] = process.argv.slice(2);

  switch (command) {
    case undefined:
    case "status":
      await printStatus(file);
      break;
    default:
      throw new Error(`Unknown command "${command}". Use: status [account.json]`);
  }
}

main().catch((err) => {
  const text = err instanceof Error ? err.message : typeof err === "string" ? err : inspect(err);
  console.error(redactSecrets(text, [process.env.DEMETER_API_KEY ?? ""]));
  process.exit(1);
});
