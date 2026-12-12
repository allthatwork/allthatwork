// @vitest-environment happy-dom

import type { Arrival, ReturnPlace } from "./return-place";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { landingRow, orderAround, placeFor, RETURN_PLACE_PREFIX, savePlace } from "./return-place";

const place = (patch: Partial<ReturnPlace> = {}): ReturnPlace => ({
	account: "alice",
	view: "list",
	search: "[]",
	selectedId: "b",
	detail: false,
	anchor: { id: "b", top: 320 },
	order: ["a", "b", "c"],
	collapsed: [],
	...patch,
});

const arrival = (patch: Partial<Arrival> = {}): Arrival => ({
	account: "alice",
	historyKey: "fresh",
	applicationId: undefined,
	create: false,
	explicit: false,
	...patch,
});

beforeEach(() => sessionStorage.clear());

describe("placeFor", () => {
	it("Back to an older entry brings back that entry's place, not the last list", () => {
		savePlace(sessionStorage, "k1", place({ selectedId: "a" }));
		savePlace(sessionStorage, "k2", place({ selectedId: "c" }));
		expect(placeFor(sessionStorage, arrival({ historyKey: "k1" }))?.selectedId).toBe("a");
		expect(placeFor(sessionStorage, arrival({ historyKey: "k2" }))?.selectedId).toBe("c");
		expect(placeFor(sessionStorage, arrival())?.selectedId).toBe("c");
	});

	it("Back wins even when the entry's own address has a view and filters", () => {
		savePlace(sessionStorage, "k1", place({ selectedId: "a" }));
		expect(placeFor(sessionStorage, arrival({ historyKey: "k1", explicit: true }))?.selectedId).toBe("a");
	});

	it("a link to a different job, Add, a view or filters wins over the last list", () => {
		savePlace(sessionStorage, "k1", place());
		expect(placeFor(sessionStorage, arrival({ applicationId: "z" }))).toBeNull();
		expect(placeFor(sessionStorage, arrival({ create: true }))).toBeNull();
		expect(placeFor(sessionStorage, arrival({ explicit: true }))).toBeNull();
		expect(placeFor(sessionStorage, arrival({ applicationId: "b" }))?.selectedId).toBe("b");
	});

	it("another account and a fresh tab never get the place", () => {
		savePlace(sessionStorage, "k1", place());
		expect(placeFor(sessionStorage, arrival({ account: "bob" }))).toBeNull();
		expect(placeFor(sessionStorage, arrival({ account: undefined }))).toBeNull();
		const freshTab = new Map<string, string>();
		const storage = { getItem: (key: string) => freshTab.get(key) ?? null } as Storage;
		expect(placeFor(storage, arrival())).toBeNull();
	});

	it("ignores malformed records", () => {
		sessionStorage.setItem(`${RETURN_PLACE_PREFIX}last`, "{not json");
		expect(placeFor(sessionStorage, arrival())).toBeNull();
		sessionStorage.setItem(`${RETURN_PLACE_PREFIX}last`, JSON.stringify({ ...place(), view: "split", order: "a" }));
		expect(placeFor(sessionStorage, arrival())).toBeNull();
		sessionStorage.setItem(`${RETURN_PLACE_PREFIX}last`, JSON.stringify({ ...place(), anchor: { id: "b" } }));
		expect(placeFor(sessionStorage, arrival())).toBeNull();
	});

	it("keeps the 20 latest history entries", () => {
		for (let index = 0; index < 25; index++) savePlace(sessionStorage, `old${index}`, place());
		expect(placeFor(sessionStorage, arrival({ historyKey: "old0", explicit: true }))).toBeNull();
		expect(placeFor(sessionStorage, arrival({ historyKey: "old24", explicit: true }))).not.toBeNull();
		expect(JSON.parse(sessionStorage.getItem(`${RETURN_PLACE_PREFIX}entries`) ?? "[]")).toHaveLength(20);
	});
});

describe("landingRow", () => {
	it("finds the row under review by id after the list changed order", () => {
		expect(landingRow(place(), ["c", "b", "a"])).toBe("b");
	});

	it("lands on the next surviving neighbour, then the previous one, then the first match", () => {
		const order = ["a", "b", "c", "d"];
		expect(landingRow({ selectedId: "b", order }, ["a", "d"])).toBe("d");
		expect(landingRow({ selectedId: "d", order }, ["a", "x"])).toBe("a");
		expect(landingRow({ selectedId: "b", order }, ["x", "y"])).toBe("x");
		expect(landingRow({ selectedId: "b", order }, [])).toBeNull();
	});
});

it("orderAround keeps 25 ids either side", () => {
	const ids = Array.from({ length: 100 }, (_, index) => String(index));
	expect(orderAround(ids, "50")).toEqual(ids.slice(25, 76));
	expect(orderAround(ids, null)).toHaveLength(51);
});
