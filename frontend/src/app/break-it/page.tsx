import type { Metadata } from "next";

import { BreakIt } from "@/components/break-it";
import { publishedKey } from "@/lib/published-key";

export const metadata: Metadata = { title: "Break it" };

export default function BreakItPage() {
  return <BreakIt hotKey={publishedKey(process.cwd())} />;
}
