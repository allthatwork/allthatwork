/** A PostgreSQL unique violation, as pg raises it or as Drizzle wraps it. */
export const isUniqueViolation = (error: unknown): boolean => {
	if (!error || typeof error !== "object") return false;
	if ("code" in error && error.code === "23505") return true;
	return "cause" in error && isUniqueViolation(error.cause);
};
