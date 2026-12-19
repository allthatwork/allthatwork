import type { ApplicationFilters, ApplicationSort } from "@reactive-resume/schema/applications/filters";
import z from "zod";
import {
	applicationFiltersSchema,
	applicationSortSchema,
	DEFAULT_APPLICATION_FILTERS,
	DEFAULT_APPLICATION_SORT,
	OPEN_STAGES,
} from "@reactive-resume/schema/applications/filters";
import { sameFilters } from "./filter";

// The router reads each search value as JSON when it can, so `fit=85` arrives as a number and `tag=2024` too. The
// params take what comes and the filters schema decides what's valid; anything it rejects falls back to the default.
const scalar = z.union([z.string(), z.number(), z.boolean()]);
const scalarParam = scalar.optional().catch(undefined);
const listParam = z
	.union([scalar, z.array(scalar)])
	.optional()
	.catch(undefined);

export const filterSearchShape = {
	q: scalarParam,
	stage: listParam,
	build: listParam,
	foundBy: listParam,
	lane: listParam,
	laneMode: scalarParam,
	fit: scalarParam,
	tfit: scalarParam,
	rfit: listParam,
	source: listParam,
	resume: scalarParam,
	letter: scalarParam,
	attention: listParam,
	added: scalarParam,
	updated: scalarParam,
	tag: listParam,
	notTag: listParam,
	tagMode: scalarParam,
	sort: scalarParam,
	dir: scalarParam,
	closed: z.boolean().optional().catch(undefined),
	followUp: z.boolean().optional().catch(undefined),
	needsYou: z.boolean().optional().catch(undefined),
};

const LEGACY_ATTENTION = {
	followUp: ["no-reply", "follow-up"],
	needsYou: ["no-reply", "follow-up", "interview"],
} as const;

export const filterSearchSchema = z.object(filterSearchShape);
export type FilterSearch = z.output<typeof filterSearchSchema>;
type Scalar = z.output<typeof scalar>;

export const FILTER_SEARCH_KEYS = Object.keys(filterSearchShape) as (keyof FilterSearch)[];

export const REMEMBERED_SEARCH_KEYS = FILTER_SEARCH_KEYS.filter((key) => key !== "sort" && key !== "dir");

const ARRAY_KEYS = new Set(["stage", "build", "foundBy", "lane", "rfit", "source", "attention", "tag", "notTag"]);
const NUMBER_KEYS = new Set(["fit", "tfit", "added", "updated"]);

export const hasFilterParams = (search: Partial<Record<string, unknown>>) =>
	REMEMBERED_SEARCH_KEYS.some((key) => search[key] !== undefined);

const asList = (value: Scalar | Scalar[] | undefined) =>
	value === undefined ? undefined : (Array.isArray(value) ? value : [value]).map(String);

export function filtersFromSearch(search: FilterSearch): { filters: ApplicationFilters; sort: ApplicationSort } {
	const shape = applicationFiltersSchema.shape;
	const filters = { ...DEFAULT_APPLICATION_FILTERS, stage: [...DEFAULT_APPLICATION_FILTERS.stage] };
	for (const key of Object.keys(shape) as (keyof ApplicationFilters)[]) {
		const raw = search[key];
		if (raw === undefined) continue;
		const value = ARRAY_KEYS.has(key) ? asList(raw) : String(raw as Scalar);
		const parsed = shape[key].safeParse(value);
		if (parsed.success) Object.assign(filters, { [key]: parsed.data });
	}
	if (search.closed && !filters.stage.includes("closed")) {
		filters.stage = search.stage === undefined ? [...OPEN_STAGES, "closed"] : [...filters.stage, "closed"];
	}
	for (const key of ["followUp", "needsYou"] as const) {
		if (!search[key]) continue;
		const missing = LEGACY_ATTENTION[key].filter((kind) => !filters.attention.includes(kind));
		filters.attention = [...filters.attention, ...missing];
	}

	return { filters, sort: sortFromSearch(search) ?? DEFAULT_APPLICATION_SORT };
}

export function sortFromSearch(search: Pick<FilterSearch, "sort" | "dir">): ApplicationSort | null {
	if (search.sort === undefined && search.dir === undefined) return null;
	const sort = applicationSortSchema.safeParse({
		sort: search.sort === undefined ? undefined : String(search.sort),
		dir: search.dir === undefined ? undefined : String(search.dir),
	});
	return sort.success ? sort.data : null;
}

export function searchFromFilters(filters: ApplicationFilters, sort: ApplicationSort): FilterSearch {
	const search: Record<string, Scalar | Scalar[] | undefined> = {};
	for (const key of FILTER_SEARCH_KEYS) search[key] = undefined;
	const defaults = DEFAULT_APPLICATION_FILTERS;

	for (const key of Object.keys(defaults) as (keyof ApplicationFilters)[]) {
		const value = filters[key];
		const single = { ...defaults, [key]: value } as ApplicationFilters;
		if (sameFilters(single, defaults)) continue;
		if (Array.isArray(value)) search[key] = value.length === 1 ? value[0] : [...value];
		else if (key === "q") search[key] = value.trim();
		else search[key] = NUMBER_KEYS.has(key) && /^\d+$/.test(value) ? Number(value) : value;
	}
	if (sort.sort !== DEFAULT_APPLICATION_SORT.sort) search.sort = sort.sort;
	if (sort.dir !== DEFAULT_APPLICATION_SORT.dir) search.dir = sort.dir;
	return search as FilterSearch;
}
