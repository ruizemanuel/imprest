import { findValidator, hasBundledBlueprint } from "./blueprint.js";
import { loadEnv } from "./node.js";
import { scriptStoreAddress } from "./scripts.js";

// Runnable entry point for `just dev` / `npm start`. The blueprint is bundled
// from ../blueprint/plutus.json before this runs (the npm "pre" hooks call
// scripts/bundle-blueprint.mjs).
//
//   npm start       # status: blueprint + env

async function printStatus(): Promise<void> {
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

  const env = loadEnv();
  if (!env.ok) {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    return;
  }
  console.log(`Script store address: ${scriptStoreAddress(env.env.networkId)}`);
}

async function main(): Promise<void> {
  const [command] = process.argv.slice(2);

  switch (command) {
    case undefined:
    case "status":
      await printStatus();
      break;
    default:
      throw new Error(`Unknown command "${command}". Use: status`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
