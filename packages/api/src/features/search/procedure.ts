import { defineProcedure } from "../runs/procedure";
import { searchError } from "./errors";

export const ROLE_SEARCH = "role-search";

let available = false;
/** The server that runs the worker says so; elsewhere a search would wait for good. Tests switch it too. */
export const enableRoleSearch = (on = true) => {
	available = on;
};
export const isRoleSearchAvailable = () => available;

/**
 * The AI search over the roles waiting in New roles: picks them, checks that each is still open and reads its terms.
 * Each step's code loads when it first runs, as the resume build's does: the services it reaches load the runner.
 */
export const roleSearch = defineProcedure({
	name: ROLE_SEARCH,
	stepError: searchError,
	steps: [
		{ key: "setup", run: async (context) => (await import("./setup")).setup(context) },
		{ key: "read", reads: ["setup"], run: async (context) => (await import("./read")).read(context) },
		{ key: "terms", reads: ["read"], run: async (context) => (await import("./terms")).terms(context) },
		{ key: "finish", reads: ["read", "terms"], run: async (context) => (await import("./finish")).finish(context) },
	],
});
