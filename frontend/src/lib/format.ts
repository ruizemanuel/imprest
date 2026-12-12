const EXPLORER = "https://preprod.cardanoscan.io";

export const explorer = {
  address: (address: string) => `${EXPLORER}/address/${address}`,
  transaction: (txHash: string) => `${EXPLORER}/transaction/${txHash}`,
  policy: (policyId: string) => `${EXPLORER}/tokenPolicy/${policyId}`,
};

export function shortHash(text: string, keep = 8): string {
  return text.length <= keep * 2 + 1 ? text : `${text.slice(0, keep)}…${text.slice(-keep)}`;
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

const two = (n: number) => String(n).padStart(2, "0");

export function countdownText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const clock = `${two(Math.floor((seconds % 3_600) / 60))} min ${two(seconds % 60)} s`;
  if (days > 0) return `${days} d ${hours} h ${clock}`;
  return hours > 0 ? `${hours} h ${clock}` : clock;
}

export const REFRESH_MS = 20_000;
export const NEW_PERIOD = "A new period has started; the next read shows it.";

export function resetParts(periodEnd: number, now: number): { lead: string; clock?: string } {
  const left = periodEnd - now;
  return left > 0 ? { lead: "Resets in", clock: countdownText(left) } : { lead: NEW_PERIOD };
}

export function resetText(periodEnd: number, now: number): string {
  const { lead, clock } = resetParts(periodEnd, now);
  return clock === undefined ? lead : `${lead} ${clock}`;
}

export function readIsDue(lastRead: number | undefined, now: number): boolean {
  return lastRead === undefined || now - lastRead >= REFRESH_MS;
}

export function timeText(time: number, timeZone?: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
    timeZone,
  }).format(time);
}

export function clockText(time: number, timeZone?: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeStyle: "medium", timeZone }).format(time);
}
