import { bundledBlueprint } from "./blueprint.generated.js";

/**
 * Shape of the CIP-57 blueprint produced by the on-chain `aiken build`. Only
 * the fields this package reads are named.
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; hash: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/**
 * A validator of the bundled blueprint by its full title, e.g.
 * "script_store.script_store.else". Throws if no blueprint was bundled or the
 * title is not in it.
 */
export function findValidator(title: string): { compiledCode: string; hash: string } {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`.",
    );
  }
  const validator = bundledBlueprint.validators.find((v) => v.title === title);
  if (validator === undefined) {
    const known = bundledBlueprint.validators.map((v) => v.title).join(", ");
    throw new Error(`Validator "${title}" not found in blueprint. Available: ${known}`);
  }
  return { compiledCode: validator.compiledCode, hash: validator.hash };
}
