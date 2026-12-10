import { bundledBlueprint } from "./blueprint.generated.js";

export type Blueprint = {
  validators: { title: string; compiledCode: string; hash: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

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
