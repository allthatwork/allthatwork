export const ID_KINDS = [
	"resume",
	"company",
	"contact",
	"letter",
	"application",
	"lane",
	"fact",
	"story",
	"artifact",
	"schedule",
	"thread",
	"resumeVersion",
	"letterVersion",
] as const;
export type IdKind = (typeof ID_KINDS)[number];

export type IdMaps = { [K in IdKind]?: Record<string, string> | undefined };

export function flattenIds(ids: IdMaps): Map<string, string> {
	const flat = new Map<string, string>();
	for (const kind of ID_KINDS) for (const [from, to] of Object.entries(ids[kind] ?? {})) flat.set(from, to);
	return flat;
}

const PREFIXED = /^([a-z]+):(.+)$/;

export function remapIds<T>(value: T, ids: ReadonlyMap<string, string>): T {
	if (typeof value === "string") {
		const direct = ids.get(value);
		if (direct) return direct as T;
		const prefixed = PREFIXED.exec(value);
		const mapped = prefixed?.[2] ? ids.get(prefixed[2]) : undefined;
		return (mapped ? `${prefixed?.[1]}:${mapped}` : value) as T;
	}
	if (Array.isArray(value)) return value.map((item: unknown) => remapIds(item, ids)) as T;
	if (value && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, remapIds(item, ids)] as const)) as T;
	}
	return value;
}

export function mapIdList(list: readonly string[], ids: ReadonlyMap<string, string>): string[] {
	return list.flatMap((id) => {
		const mapped = ids.get(id);
		return mapped ? [mapped] : [];
	});
}
