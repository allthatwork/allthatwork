import type { Procedure } from "./procedure";

/** The procedures the server's worker runs, by name. The first real one (the package build) comes later. */
export const procedures: Readonly<Record<string, Procedure>> = {};

export type ProcedureRegistry = Readonly<Record<string, Procedure>>;
