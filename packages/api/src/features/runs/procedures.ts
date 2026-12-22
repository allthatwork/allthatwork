import type { Procedure } from "./procedure";
import { resumePackage } from "../build/procedure";
import { interviewPrep } from "../interview-prep/procedure";
import { roleSearch } from "../search/procedure";

/** The procedures the server's worker runs, by name. */
export const procedures: Readonly<Record<string, Procedure>> = {
	[resumePackage.name]: resumePackage,
	[interviewPrep.name]: interviewPrep,
	[roleSearch.name]: roleSearch,
};

export type ProcedureRegistry = Readonly<Record<string, Procedure>>;
