import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import type { Metadata } from "next";

import { BreakIt, type PublishedKey } from "@/components/break-it";
import { HOT_KEY_FILE, hotKeyOf } from "@/lib/attack-view";

export const metadata: Metadata = { title: "Break it" };

// Read when the page is built, so publishing the key takes a commit of the file and a new build.
function publishedKey(): PublishedKey | undefined {
  const file = path.resolve(process.cwd(), "..", "deployments", "preprod", HOT_KEY_FILE);
  if (!existsSync(file)) return undefined;
  const text = readFileSync(file, "utf8");
  return { cborHex: hotKeyOf(text), file: text };
}

export default function BreakItPage() {
  return <BreakIt hotKey={publishedKey()} />;
}
