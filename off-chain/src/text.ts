const LOVELACE_PER_ADA = 1_000_000n;

export function adaText(lovelace: bigint): string {
  const sign = lovelace < 0n ? "-" : "";
  const abs = lovelace < 0n ? -lovelace : lovelace;
  const fraction = (abs % LOVELACE_PER_ADA).toString().padStart(6, "0").replace(/0+$/, "");
  return `${sign}${abs / LOVELACE_PER_ADA}${fraction === "" ? "" : `.${fraction}`}`;
}

const UNITS: [ms: number, one: string, many: string][] = [
  [86_400_000, "day", "days"],
  [3_600_000, "hour", "hours"],
  [60_000, "minute", "minutes"],
  [1_000, "second", "seconds"],
];

export function durationText(ms: number): string {
  for (const [size, one, many] of UNITS) {
    if (ms >= size && ms % size === 0) return `${ms / size} ${ms === size ? one : many}`;
  }
  return `${ms} ms`;
}
