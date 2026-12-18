import type { Procedure } from "./procedure";
import { resumePackage } from "../build/procedure";

/** The procedures the server's worker runs, by name. */
export const procedures: Readonly<Record<string, Procedure>> = { [resumePackage.name]: resumePackage };

export type ProcedureRegistry = Readonly<Record<string, Procedure>>;
