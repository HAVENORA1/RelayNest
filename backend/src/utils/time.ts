const MIN_COOLDOWN_SEC = 5;
const MAX_COOLDOWN_SEC = 86_400;

export function nowMs(): number {
  return Date.now();
}

export function utcDateString(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function minuteWindowStart(ms: number): number {
  return Math.floor(ms / 60_000) * 60_000;
}

export function dayWindowStart(ms: number): number {
  return Math.floor(ms / 86_400_000) * 86_400_000;
}

export function secondsUntilWindowEnd(now: number, windowStart: number, windowSizeMs: number): number {
  return Math.max(1, Math.ceil((windowStart + windowSizeMs - now) / 1000));
}

export function clampCooldownSeconds(seconds: number): number {
  if (!Number.isFinite(seconds)) return MIN_COOLDOWN_SEC;
  return Math.min(MAX_COOLDOWN_SEC, Math.max(MIN_COOLDOWN_SEC, Math.ceil(seconds)));
}

/** Parse Retry-After header (delta-seconds or HTTP-date), clamped to [5 s, 24 h]. */
export function parseRetryAfterSeconds(headerValue: string | null, now = Date.now()): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;

  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    if (Number.isFinite(secs)) {
      return clampCooldownSeconds(secs);
    }
  }

  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    const diffSecs = (parsedDate - now) / 1000;
    return clampCooldownSeconds(diffSecs);
  }

  return undefined;
}
