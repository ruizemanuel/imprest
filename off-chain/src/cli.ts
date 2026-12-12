import { inspect } from "node:util";

import type { AccountDeployment } from "./account.js";
import { findValidator, hasBundledBlueprint } from "./blueprint.js";
import { chainTime } from "./chain.js";
import { COMMANDS, redacted, runCommand } from "./commands.js";
import { describeError } from "./http.js";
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

const USAGE = [
  "Usage: npm start -- <command> [options]",
  "",
  `  ${"status [account.json]".padEnd(24)}Reads an account from the chain.`,
  ...COMMANDS.map(([name, summary]) => `  ${name.padEnd(24)}${summary}`),
  "",
  "Run a command with --help for what it does and its options.",
].join("\n");

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);

  switch (command) {
    case undefined:
    case "status":
      await printStatus(args[0] ?? DEPLOYMENT_FILE);
      break;
    case "help":
    case "--help":
    case "-h":
      console.log(USAGE);
      break;
    default:
      if (!(await runCommand(command, args))) {
        throw new Error(`Unknown command "${command}".\n\n${USAGE}`);
      }
  }
}

main().catch((err) => {
  const text = err instanceof Error || typeof err === "string" ? describeError(err) : inspect(err);
  const code = (err as { code?: unknown })?.code;
  const hint =
    typeof code === "string" && code.startsWith("ERR_PARSE_ARGS")
      ? "\nRun the command with --help for its options."
      : /^HTTP 40[13]\b/.test(text)
        ? "\nThe provider refused the request: check DEMETER_API_KEY."
        : "";
  console.error(redacted(text + hint));
  process.exit(1);
});
