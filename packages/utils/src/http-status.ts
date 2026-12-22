/** The HTTP status codes the fork's server code checks or sends by name. */
export const httpStatus = {
	accepted: 202,
	badRequest: 400,
	notFound: 404,
	serviceUnavailable: 503,
} as const;
