/**
 * Lane marks: the icon and colour that stand for an application's targeting lane (its primary lane, the kind of role
 * the resume aims at). Appearance only: the mark comes from the primary lane's name, never from the board lane or the
 * stage, so it stays the same when an application moves.
 */

export const LANE_SHAPES = ["layers", "nodes", "hierarchy", "target", "peaks", "bookmark"] as const;
export type LaneShape = (typeof LANE_SHAPES)[number];

export const LANE_SWATCHES = ["blue", "purple", "teal", "orange", "rose", "slate"] as const;
export type LaneSwatch = (typeof LANE_SWATCHES)[number];

export type LaneMarkChoice = { shape: LaneShape; swatch: LaneSwatch };

export type LaneMark =
	| { kind: "lane"; name: string; key: string; shape: LaneShape; swatch: LaneSwatch; custom: boolean }
	| { kind: "none" };

/** The longest lane name a profile holds; longer keys can't be a lane's and aren't stored. */
const LANE_KEY_MAX = 100;
/** The most choices kept on a device. A profile holds 20 lanes, so this leaves room for renamed and older ones. */
export const LANE_MARKS_MAX = 100;

/** How a lane name matches for its mark: trimmed and case-insensitive, like the Lane filter. */
// Not the browser's locale: in Turkish, "AI agents" would lower to a dotless ı and miss its default.
export const laneKey = (name: string) => name.trim().toLowerCase();

const DEFAULTS: ReadonlyMap<string, LaneMarkChoice> = new Map([
	["platform + reliability", { shape: "layers", swatch: "blue" }],
	["platform / reliability", { shape: "layers", swatch: "blue" }],
	["ai agents", { shape: "nodes", swatch: "purple" }],
	["solutions architecture", { shape: "hierarchy", swatch: "teal" }],
]);

/** FNV-1a over the key's UTF-16 code units: the same name always lands on the same mark, whatever the profile order. */
function hash(key: string) {
	let value = 0x811c9dc5;
	for (let index = 0; index < key.length; index++) {
		value ^= key.charCodeAt(index);
		value = Math.imul(value, 0x01000193) >>> 0;
	}
	return value;
}

const NAMED_CHOICES = [...DEFAULTS.values()];

// Every shape and swatch pair except the named lanes' own, so another lane never starts out looking like AI agents.
const HASHED_CHOICES: readonly LaneMarkChoice[] = LANE_SWATCHES.flatMap((swatch) =>
	LANE_SHAPES.map((shape) => ({ shape, swatch })),
).filter((choice) => !NAMED_CHOICES.some((named) => named.shape === choice.shape && named.swatch === choice.swatch));

/** The mark a lane has before anyone picks one: a known lane's own, else one chosen by its normalized name. */
export function defaultLaneChoice(name: string): LaneMarkChoice {
	const key = laneKey(name);
	const known = DEFAULTS.get(key);
	if (known) return known;
	return HASHED_CHOICES[hash(key) % HASHED_CHOICES.length] ?? { shape: "target", swatch: "slate" };
}

export type LaneMarkMap = Readonly<Record<string, LaneMarkChoice>>;

const sameChoice = (a: LaneMarkChoice, b: LaneMarkChoice) => a.shape === b.shape && a.swatch === b.swatch;

/** An application's mark from its primary lane: the device's choice for that lane, else its default. */
export function resolveLaneMark(primary: string | null | undefined, choices: LaneMarkMap = {}): LaneMark {
	const name = primary?.trim() ?? "";
	if (!name) return { kind: "none" };
	const key = laneKey(name);
	const chosen = Object.hasOwn(choices, key) ? choices[key] : undefined;
	return { kind: "lane", name, key, ...(chosen ?? defaultLaneChoice(name)), custom: chosen !== undefined };
}

/** The secondary lane to mention beside the primary one: only when it names a different lane. */
export function distinctSecondaryLane(primary: string | null | undefined, secondary: string | null | undefined) {
	const other = secondary?.trim() ?? "";
	if (!other) return null;
	return laneKey(other) === laneKey(primary ?? "") ? null : other;
}

const isShape = (value: unknown): value is LaneShape => (LANE_SHAPES as readonly unknown[]).includes(value);
const isSwatch = (value: unknown): value is LaneSwatch => (LANE_SWATCHES as readonly unknown[]).includes(value);

const LANE_MARKS_VERSION = 1;

/**
 * Reads what a device stored. Anything unreadable is an empty map (every lane at its default); an entry with an
 * unknown icon or colour, a key that isn't a normalized lane name, or past the limit is dropped on its own.
 */
export function parseLaneMarks(raw: string | null): LaneMarkMap {
	if (!raw) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return {};
	}
	if (typeof parsed !== "object" || parsed === null) return {};
	const { v, marks } = parsed as { v?: unknown; marks?: unknown };
	if (v !== LANE_MARKS_VERSION || typeof marks !== "object" || marks === null || Array.isArray(marks)) return {};
	// Collected as entries, not assigned: `result[key] = ...` with a lane named __proto__ would set the prototype and
	// lose the choice. Object.fromEntries keeps every lane name as an own key.
	const entries: [string, LaneMarkChoice][] = [];
	for (const [key, value] of Object.entries(marks)) {
		if (entries.length >= LANE_MARKS_MAX) break;
		if (!key || key.length > LANE_KEY_MAX || key !== laneKey(key)) continue;
		if (typeof value !== "object" || value === null) continue;
		const { shape, swatch } = value as { shape?: unknown; swatch?: unknown };
		if (isShape(shape) && isSwatch(swatch)) entries.push([key, { shape, swatch }]);
	}
	return Object.fromEntries(entries);
}

export const serializeLaneMarks = (marks: LaneMarkMap) => JSON.stringify({ v: LANE_MARKS_VERSION, marks });

/**
 * The map after a lane's choice is committed. Choosing the lane's default removes its entry, so only real choices are
 * stored; a new lane past the limit is refused (null) rather than pushing out an older one.
 */
export function withLaneChoice(marks: LaneMarkMap, name: string, choice: LaneMarkChoice): LaneMarkMap | null {
	const key = laneKey(name);
	if (!key || key.length > LANE_KEY_MAX) return null;
	const rest = Object.fromEntries(Object.entries(marks).filter(([other]) => other !== key));
	if (sameChoice(choice, defaultLaneChoice(name))) return rest;
	if (!Object.hasOwn(marks, key) && Object.keys(rest).length >= LANE_MARKS_MAX) return null;
	return { ...rest, [key]: { shape: choice.shape, swatch: choice.swatch } };
}
