import type { Metadata } from "next";

import { OpenAccountFile } from "@/components/open-account-file";

export const metadata: Metadata = { title: "Open an account file" };

export default function OpenPage() {
  return <OpenAccountFile />;
}
