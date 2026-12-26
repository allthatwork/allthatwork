import type { Account, Client } from "./fixture";

/** Gives an input its IDs: `id("resume")` is the caller's own, or Alice's when the test tries that one. */
export type Ids = {
	(name: string): string;
	/** The caller's own ID, with Alice's beside it when the test tries this one. */
	list(name: string): string[];
};
export type Caller = {
	account: Account;
	client: Client;
	/** Bob's own client, where a public call takes a link of his to Alice's address. */
	bob: Client;
};
/** Makes the input of one call. */
export type Make = (id: Ids, caller: Caller) => unknown;

export type OwnedOptions = {
	/** The code that refuses Alice's ID where it isn't NOT_FOUND or FORBIDDEN: for every ID, or by an ID's name. */
	refuses?: string | Record<string, string>;
	/**
	 * IDs that don't fail the call, by name, and why that is right: the answer still holds nothing of Alice's, her rows
	 * stay as they were and no row of Bob's names hers. The long form allows a row of his to keep the ID he sent; `reads`
	 * are the calls that would follow it.
	 */
	ignores?: Record<string, string | { why: string; reads?: (client: Client) => Promise<unknown>[] }>;
	/** Request headers that hold an ID. */
	headers?: (id: Ids, caller: Caller) => Record<string, string> | Promise<Record<string, string>>;
	/** The code a call with only the caller's own IDs ends with, where the test can't make one succeed, and why. */
	control?: [code: string, why: string];
	/** What the AI stand-in answers. */
	ai?: string | object;
	/** The code a call without an account ends with, where it isn't UNAUTHORIZED. */
	nobody?: string;
};
export type Open = {
	input?: Make;
	/** Why the answer may hold Alice's data: she shared it. The answer must then hold some. */
	shares?: string;
	/** Tables a visitor's call writes to for the owner, such as counted views. */
	counts?: string[];
	/** Where a visitor's call keeps a file for the owner, such as the rendered PDF. */
	keepsFiles?: string;
	/** The code the call ends with. */
	code?: string;
	/** The code it ends with for a caller who isn't signed in, where that differs. */
	nobody?: string;
	/** Text the answer must hold, where its code doesn't tell a refusal apart. */
	answers?: string;
};
export type Entry =
	| { kind: "owned"; inputs: Make[]; options: OwnedOptions; notIds: Record<string, string> }
	| {
			kind: "own";
			inputs: Make[];
			options: Pick<OwnedOptions, "control" | "ai" | "nobody">;
			notIds: Record<string, string>;
	  }
	| { kind: "public"; why: string; calls: Open[]; notIds: Record<string, string> };

const many = (input: Make | Make[]) => (Array.isArray(input) ? input : [input]);

/** Takes the ID of something an account owns. Each ID the input asks for is tried with Alice's, one at a time. */
export const owned = (
	input: Make | Make[],
	options: OwnedOptions & { notIds?: Record<string, string> } = {},
): Entry => ({
	kind: "owned",
	inputs: many(input),
	options,
	notIds: options.notIds ?? {},
});

/** Works on the caller's own data only. */
export const own = (
	input: Make | Make[] = () => ({}),
	options: Pick<OwnedOptions, "control" | "ai" | "nobody"> & { notIds?: Record<string, string> } = {},
): Entry => ({ kind: "own", inputs: many(input), options, notIds: options.notIds ?? {} });

/** Answers without an account, and why. Its calls get Alice's IDs and run as nobody and as Bob. */
export const open = (why: string, calls: Open | Open[], notIds: Record<string, string> = {}): Entry => ({
	kind: "public",
	why,
	calls: Array.isArray(calls) ? calls : [calls],
	notIds,
});
