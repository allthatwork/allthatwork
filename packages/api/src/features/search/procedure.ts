import { defineProcedure } from "../runs/procedure";
import { searchError } from "./errors";

export const ROLE_SEARCH = "role-search";

let available = false;
/** The server that runs the worker says so; elsewhere a search would wait for good. Tests switch it too. */
export const enableRoleSearch = (on = true) => {
	available = on;
};
export const isRoleSearchAvailable = () => available;
export const SEARCH_UNAVAILABLE = "The AI search isn't available on this server.";

/**
 * The AI search: looks for new roles on the watched companies' boards and the web, picks which to read beside the ones
 * waiting in New roles, checks that each is still open, reads its terms and scores the ones that pass the dealbreakers
 * against Knowledge.
 * Each step's code loads when it first runs, as the resume build's does: the services it reaches load the runner.
 */
export const roleSearch = defineProcedure({
	name: ROLE_SEARCH,
	stepError: searchError,
	steps: [
		{ key: "setup", run: async (context) => (await import("./setup")).setup(context) },
		{ key: "find", reads: ["setup"], run: async (context) => (await import("./find")).find(context) },
		{
			key: "shortlist",
			reads: ["setup", "find"],
			run: async (context) => (await import("./shortlist")).shortlist(context),
		},
		{ key: "read", reads: ["shortlist"], run: async (context) => (await import("./read")).read(context) },
		{ key: "terms", reads: ["read"], run: async (context) => (await import("./terms")).terms(context) },
		{ key: "score", reads: ["read", "terms"], run: async (context) => (await import("./score")).score(context) },
		{
			key: "finish",
			reads: ["setup", "find", "shortlist", "read", "terms", "score"],
			run: async (context) => (await import("./finish")).finish(context),
		},
	],
});
