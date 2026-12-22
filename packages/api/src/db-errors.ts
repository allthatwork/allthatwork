/**
 * A PostgreSQL unique violation, as pg raises it or as Drizzle wraps it. With `index`, only one of that unique index.
 */
export const isUniqueViolation = (error: unknown, index?: string): boolean => {
	if (!error || typeof error !== "object") return false;
	if ("code" in error && error.code === "23505")
		return index === undefined || ("constraint" in error && error.constraint === index);
	return "cause" in error && isUniqueViolation(error.cause, index);
};
