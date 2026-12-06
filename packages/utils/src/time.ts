const MS_PER_SECOND = 1000;

export const secondsToMs = (seconds: number) => seconds * MS_PER_SECOND;

export const msToSeconds = (ms: number) => ms / MS_PER_SECOND;

/** The UTC calendar day of `date`, as `YYYY-MM-DD`. */
export const isoDay = (date: Date) => date.toISOString().slice(0, "YYYY-MM-DD".length);
