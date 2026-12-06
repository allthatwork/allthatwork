const HIGH_SURROGATE_FIRST = 0xd800;
const HIGH_SURROGATE_LAST = 0xdbff;

/** Whether a UTF-16 code unit opens a character pair, so a cut right after it would leave a lone surrogate. */
export const isHighSurrogate = (code: number) => code >= HIGH_SURROGATE_FIRST && code <= HIGH_SURROGATE_LAST;

/**
 * The largest `n` from 0 to `max` for which `fits(n)` holds, found by halving. `fits` must hold for every `n` up to
 * some point and for none after it; `fits(0)` is assumed.
 */
export function largestFitting(max: number, fits: (n: number) => boolean) {
	let low = 0;
	let high = max;
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		if (fits(middle)) low = middle;
		else high = middle - 1;
	}
	return low;
}
