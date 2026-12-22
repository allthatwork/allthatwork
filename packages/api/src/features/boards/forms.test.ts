import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as fc from "fast-check";
import { BoardError, getJson } from "./ats";
import { applicationFormRef, type FormField, parseAshbyForm, parseGreenhouseForm, readApplicationForm } from "./forms";
import { FORM_FIELDS_MAX, FORM_OPTIONS_MAX, MAX_BOARD_BYTES } from "./limits";

/** Made up, in the shape the real APIs answer. */
const fixture = (name: string) =>
	JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8")) as Record<string, unknown>;

const JOB = "0c1d2e3f-4a5b-4c6d-8e7f-901234567890";
const GREENHOUSE_LINK = "https://job-boards.greenhouse.io/harborlabs/jobs/4001001";
const ASHBY_LINK = `https://jobs.ashbyhq.com/Lantern%20Bay%20Co/${JOB}`;
const signal = AbortSignal.timeout(30_000);

const answer = (body: unknown, init?: ResponseInit) => {
	const fetch = vi.fn<typeof globalThis.fetch>(
		async () => new Response(typeof body === "string" ? body : JSON.stringify(body), init),
	);
	vi.stubGlobal("fetch", fetch);
	return fetch;
};
const field = (label: string, type: FormField["type"], section: FormField["section"], required: boolean) => ({
	label,
	type,
	section,
	required,
	options: [] as string[],
});
const labels = (fields: FormField[]) => fields.map(({ label }) => label);
const thrownBy = (read: () => unknown) => {
	try {
		read();
	} catch (error) {
		return error;
	}
	return null;
};

afterEach(() => vi.unstubAllGlobals());

describe("applicationFormRef", () => {
	const greenhouse = { ats: "greenhouse", region: "us", board: "acme", jobId: "123" };
	const ashby = { ats: "ashby", region: "us", board: "acme", jobId: JOB };

	it.each([
		["https://boards.greenhouse.io/acme/jobs/123", greenhouse],
		["https://job-boards.greenhouse.io/acme/jobs/123?gh_src=abc#app", greenhouse],
		["https://job-boards.greenhouse.io/acme/jobs/123/", greenhouse],
		["https://boards.eu.greenhouse.io/acme/jobs/123", { ...greenhouse, region: "eu" }],
		["https://job-boards.eu.greenhouse.io/acme/jobs/123", { ...greenhouse, region: "eu" }],
		["https://boards.greenhouse.io/embed/job_app?for=acme&token=123", greenhouse],
		["https://job-boards.greenhouse.io/embed/job_app?token=123&for=acme", greenhouse],
		["https://boards.eu.greenhouse.io/embed/job_app?for=acme&token=123", { ...greenhouse, region: "eu" }],
		["https://job-boards.eu.greenhouse.io/embed/job_app?for=acme&token=123", { ...greenhouse, region: "eu" }],
		[`https://jobs.ashbyhq.com/acme/${JOB}`, ashby],
		[`https://jobs.ashbyhq.com/acme/${JOB}/application?utm_source=x`, ashby],
		[`https://jobs.ashbyhq.com/Lantern%20Bay%20Co/${JOB}`, { ...ashby, board: "Lantern Bay Co" }],
		[`https://jobs.ashbyhq.com/Lantern%20Bay%20Co/${JOB}/application`, { ...ashby, board: "Lantern Bay Co" }],
	])("reads %s", (url, ref) => {
		expect(applicationFormRef(url)).toEqual(ref);
	});

	it.each([
		`https://jobs.lever.co/acme/${JOB}`,
		"https://acme.example/careers",
		"https://acme.example/jobs?gh_jid=123",
		"https://job-boards.greenhouse.io/acme",
		"https://job-boards.greenhouse.io/acme/jobs/staff-engineer",
		"https://job-boards.greenhouse.io/embed/job_app?for=acme",
		"https://job-boards.greenhouse.io/embed/job_app?token=123",
		"https://jobs.ashbyhq.com/acme",
		"https://jobs.ashbyhq.com/acme/not-a-job-id",
		`https://jobs.ashbyhq.com/%20/${JOB}`,
		`https://jobs.ashbyhq.com/%E0%A4%A/${JOB}`,
		`https://jobs.ashbyhq.com/acme/${JOB}/other`,
		`https://jobs.ashbyhq.com.evil.example/acme/${JOB}`,
		"https://greenhouse.io.evil.example/acme/jobs/123",
		`ftp://jobs.ashbyhq.com/acme/${JOB}`,
		"not a link",
	])("gives null for %s", (url) => {
		expect(applicationFormRef(url)).toBeNull();
	});
});

describe("a Greenhouse form", () => {
	it("gives the questions, then location, then the compliance and demographic questions as eeo", () => {
		expect(parseGreenhouseForm(fixture("greenhouse-form"))).toEqual([
			field("First Name", "short", "application", true),
			field("Resume/CV", "file", "application", true),
			field("Cover Letter", "file", "application", false),
			field("Why do you want to work at Harbor Labs?", "long", "application", true),
			{ ...field("Do you need visa sponsorship?", "one", "application", true), options: ["Yes", "No"] },
			{
				...field("Which harbors have you worked in?", "many", "application", false),
				options: ["North", "South", "Neither"],
			},
			field("Location (City)", "short", "location", true),
			{
				...field("VeteranStatus", "one", "eeo", false),
				options: ["I don't wish to answer", "I am not a protected veteran"],
			},
			{ ...field("Race", "one", "eeo", false), options: ["Decline To Self Identify", "Two or More Races"] },
			{ ...field("Gender", "one", "eeo", false), options: ["Decline To Self Identify", "Female", "Male"] },
			{
				...field("How do you describe your age group?", "one", "eeo", false),
				options: ["Under 40", "40 or over", "I don't wish to answer"],
			},
			{
				...field("Which communities do you belong to?", "many", "eeo", false),
				options: ["Veterans", "Caregivers", "I don't wish to answer"],
			},
		]);
	});

	it("reads questions grouped in sections, as an object or a list, and demographic blocks in a list", () => {
		const form = fixture("greenhouse-form-sections");
		const fields = parseGreenhouseForm(form);
		expect(fields).toEqual([
			field("First Name", "short", "application", true),
			field("Portfolio file", "file", "application", false),
			field("What is your notice period?", "short", "application", true),
			{ ...field("What is your gender?", "one", "eeo", false), options: ["Woman", "Man", "I don't wish to answer"] },
		]);
		const { question_sections } = form.questions as { question_sections: unknown[] };
		expect(parseGreenhouseForm({ ...form, questions: question_sections })).toEqual(fields);
	});

	it("reads demographic questions listed without a block around them", () => {
		const form = fixture("greenhouse-form");
		const { questions } = form.demographic_questions as { questions: unknown[] };
		expect(parseGreenhouseForm({ ...form, demographic_questions: questions })).toEqual(parseGreenhouseForm(form));
	});

	it("tells a group of questions from a question by what it holds", () => {
		const asked = { label: "City", fields: [{ type: "input_text" }] };
		const group = { label: "About you", questions: null };
		expect(parseGreenhouseForm({ questions: [group, { ...asked, questions: null }] })).toEqual([
			field("City", "short", "application", false),
		]);
		const compliance = [{ type: "eeoc", fields: [], questions: [asked] }];
		expect(parseGreenhouseForm({ questions: [], compliance })).toEqual([field("City", "short", "eeo", false)]);
	});

	it("takes an upload with a text area as a file, whichever comes first", () => {
		const question = { label: "Cover Letter", fields: [{ type: "textarea" }, { type: "input_file" }] };
		expect(parseGreenhouseForm({ questions: [question] })).toEqual([
			field("Cover Letter", "file", "application", false),
		]);
	});

	it("drops only the hidden input of a question that also shows one", () => {
		const question = { label: "City", fields: [{ type: "input_hidden" }, { type: "input_text" }] };
		expect(parseGreenhouseForm({ questions: [question] })).toEqual([field("City", "short", "application", false)]);
	});

	it("takes an unknown type as a choice when it has options and as short text when it has none", () => {
		const values = [{ label: "Red" }, { label: "Blue" }];
		const questions = [
			{ label: "Color", fields: [{ type: "constructor", values }] },
			{ label: "Shade", fields: [{ type: "constructor", values: [] }] },
		];
		expect(parseGreenhouseForm({ questions })).toEqual([
			{ ...field("Color", "one", "application", false), options: ["Red", "Blue"] },
			field("Shade", "short", "application", false),
		]);
	});
});

describe("an Ashby form", () => {
	it("gives the application form, then the survey forms as eeo", () => {
		expect(parseAshbyForm(fixture("ashby-form"))).toEqual([
			field("Name", "short", "application", true),
			field("Email", "short", "application", true),
			field("Resume", "file", "application", true),
			field("What would you build first?", "long", "application", true),
			{
				...field("Are you able to work in Tidewater two days a week?", "one", "application", true),
				options: ["Yes", "No"],
			},
			{ ...field("Which team interests you most?", "one", "application", false), options: ["Buoys", "Charts"] },
			{
				...field("How did you hear about us?", "many", "application", false),
				options: ["A friend", "A conference"],
			},
			field("Earliest start date", "short", "application", false),
			{ ...field("Gender", "one", "eeo", false), options: ["Female", "Male", "Decline to self-identify"] },
			{
				...field("Veteran Status", "one", "eeo", false),
				options: ["I am a protected veteran", "Decline to self-identify"],
			},
		]);
	});

	it("drops a hidden entry", () => {
		const entry = { isHidden: true, field: { title: "Campaign", type: "String" } };
		const jobPosting = { applicationForm: { sections: [{ fieldEntries: [entry] }] } };
		expect(parseAshbyForm({ data: { jobPosting } })).toEqual([]);
	});

	it("takes an unknown type with options as a choice", () => {
		const entry = { field: { title: "Color", type: "Swatch", selectableValues: [{ label: "Red" }] } };
		const jobPosting = { applicationForm: { sections: [{ fieldEntries: [entry] }] } };
		expect(parseAshbyForm({ data: { jobPosting } })).toEqual([
			{ ...field("Color", "one", "application", false), options: ["Red"] },
		]);
	});
});

describe("the caps", () => {
	const form = (options: number) => ({
		questions: [
			{
				label: "Country",
				fields: [
					{
						type: "multi_value_single_select",
						values: Array.from({ length: options }, (_, index) => ({ label: `Country ${index}` })),
					},
				],
			},
		],
	});

	it("keeps a field at the options cap whole, and one past it as a label with no options", () => {
		const [whole] = parseGreenhouseForm(form(FORM_OPTIONS_MAX));
		expect(whole?.options).toHaveLength(FORM_OPTIONS_MAX);
		expect(whole).not.toHaveProperty("cut");
		expect(parseGreenhouseForm(form(FORM_OPTIONS_MAX + 1))).toEqual([
			{ ...field("Country", "one", "application", false), cut: true },
		]);
	});

	it("gives no options when one can't be read, and passes over a blank one", () => {
		const question = (...values: unknown[]) => ({
			questions: [{ label: "Years", fields: [{ type: "select", values: values.map((label) => ({ label })) }] }],
		});
		expect(parseGreenhouseForm(question(1, 2, "3 or more"))).toEqual([
			{ ...field("Years", "one", "application", false), cut: true },
		]);
		expect(parseGreenhouseForm(question("", "1 or 2", "3 or more"))).toEqual([
			{ ...field("Years", "one", "application", false), options: ["1 or 2", "3 or more"] },
		]);
	});

	it("leaves out fields past the cap, in form order", async () => {
		const questions = Array.from({ length: FORM_FIELDS_MAX + 5 }, (_, index) => ({ label: `Question ${index}` }));
		answer({ questions });
		const form = await readApplicationForm(GREENHOUSE_LINK, signal);
		expect(labels(form?.fields ?? [])).toEqual(labels(parseGreenhouseForm({ questions })).slice(0, FORM_FIELDS_MAX));
		expect(form?.fields).toHaveLength(FORM_FIELDS_MAX);
	});
});

describe("readApplicationForm", () => {
	it.each([
		[GREENHOUSE_LINK, "boards-api.greenhouse.io"],
		["https://boards.eu.greenhouse.io/embed/job_app?for=harborlabs&token=4001001", "boards-api.eu.greenhouse.io"],
	])("asks Greenhouse's API for %s, never the link", async (url, host) => {
		const fetch = answer(fixture("greenhouse-form"));
		const form = await readApplicationForm(url, signal);
		expect(form).toEqual({ ats: "greenhouse", fields: parseGreenhouseForm(fixture("greenhouse-form")) });
		expect(fetch.mock.calls).toEqual([
			[
				`https://${host}/v1/boards/harborlabs/jobs/4001001?questions=true`,
				{ headers: { accept: "application/json" }, signal, redirect: "error" },
			],
		]);
	});

	it("asks Ashby for an organization whose name has a space", async () => {
		const fetch = answer(fixture("ashby-form"));
		const form = await readApplicationForm(ASHBY_LINK, signal);
		expect(form).toEqual({ ats: "ashby", fields: parseAshbyForm(fixture("ashby-form")) });
		expect(fetch).toHaveBeenCalledTimes(1);
		const [url, init] = fetch.mock.calls[0] ?? [];
		expect(url).toBe("https://jobs.ashbyhq.com/api/non-user-graphql?op=ApiJobPosting");
		expect(init).toMatchObject({ method: "POST", redirect: "error", signal });
		expect(JSON.parse(String(init?.body))).toMatchObject({
			operationName: "ApiJobPosting",
			variables: { organizationHostedJobsPageName: "Lantern Bay Co", jobPostingId: JOB },
		});
	});

	it.each([`https://jobs.lever.co/acme/${JOB}/apply`, "https://acme.example/careers"])(
		"gives null for %s without a request",
		async (url) => {
			const fetch = answer({});
			await expect(readApplicationForm(url, signal)).resolves.toBeNull();
			expect(fetch).not.toHaveBeenCalled();
		},
	);

	const nullPosting = { data: { jobPosting: null } };
	const graphqlError = { errors: [{ message: "Unknown field" }], data: { jobPosting: null } };
	const oversized = { headers: { "content-length": String(MAX_BOARD_BYTES + 1) } };
	it.each<[string, string, unknown, ResponseInit | undefined, string]>([
		["a closed Greenhouse posting", GREENHOUSE_LINK, { status: 404 }, { status: 404 }, "not-found"],
		["a closed Ashby posting", ASHBY_LINK, nullPosting, undefined, "not-found"],
		["HTTP 404 from Ashby", ASHBY_LINK, {}, { status: 404 }, "not-found"],
		["another HTTP error from Greenhouse", GREENHOUSE_LINK, {}, { status: 500 }, "unreachable"],
		["another HTTP error from Ashby", ASHBY_LINK, {}, { status: 429 }, "unreachable"],
		["a GraphQL error", ASHBY_LINK, graphqlError, undefined, "malformed"],
		["text that isn't JSON from Greenhouse", GREENHOUSE_LINK, "<html>", undefined, "malformed"],
		["text that isn't JSON from Ashby", ASHBY_LINK, "<html>", undefined, "malformed"],
		["an oversized answer from Greenhouse", GREENHOUSE_LINK, {}, oversized, "too-large"],
		["an oversized answer from Ashby", ASHBY_LINK, {}, oversized, "too-large"],
		["Greenhouse questions missing", GREENHOUSE_LINK, { id: 1 }, undefined, "malformed"],
		["Greenhouse questions of another type", GREENHOUSE_LINK, { questions: "none" }, undefined, "malformed"],
		["an Ashby answer with no posting key", ASHBY_LINK, { data: {} }, undefined, "malformed"],
		["an Ashby posting of another type", ASHBY_LINK, { data: { jobPosting: "x" } }, undefined, "malformed"],
		["an Ashby posting with no form", ASHBY_LINK, { data: { jobPosting: {} } }, undefined, "malformed"],
	])("throws a BoardError for %s", async (_, url, body, init, reason) => {
		answer(body, init);
		const error = await readApplicationForm(url, signal).catch((thrown: unknown) => thrown);
		expect(error).toBeInstanceOf(BoardError);
		expect(error).toMatchObject({ reason });
	});

	it("gives no fields for an empty form", async () => {
		answer({ questions: [], location_questions: null, compliance: null, demographic_questions: null });
		await expect(readApplicationForm(GREENHOUSE_LINK, signal)).resolves.toEqual({ ats: "greenhouse", fields: [] });
		answer({ data: { jobPosting: { applicationForm: { sections: [] }, surveyForms: null } } });
		await expect(readApplicationForm(ASHBY_LINK, signal)).resolves.toEqual({ ats: "ashby", fields: [] });
	});
});

/** Every place in a JSON value: the keys to follow to each one. */
const places = (value: unknown): string[][] =>
	value && typeof value === "object"
		? Object.entries(value).flatMap(([key, child]) => [[key], ...places(child).map((path) => [key, ...path])])
		: [];
/** The value with one place replaced, or removed when there is nothing to put there. */
const damage = (value: unknown, [key, ...rest]: string[], put: unknown): unknown => {
	if (key === undefined) return put;
	const copy = structuredClone(value) as Record<string, unknown>;
	const next = damage(copy[key], rest, put);
	if (next === undefined) delete copy[key];
	else copy[key] = next;
	return copy;
};

describe("answers of other shapes", () => {
	const sections = new Set(["application", "location", "eeo"]);
	const types = new Set(["short", "long", "one", "many", "file"]);
	const wellFormed = (item: FormField) =>
		item.label !== "" &&
		item.label === item.label.trim() &&
		types.has(item.type) &&
		sections.has(item.section) &&
		typeof item.required === "boolean" &&
		item.options.length <= FORM_OPTIONS_MAX &&
		item.options.every((option) => typeof option === "string" && option !== "");

	it.each([
		["greenhouse-form", parseGreenhouseForm],
		["greenhouse-form-sections", parseGreenhouseForm],
		["ashby-form", parseAshbyForm],
	])("gives fields or a BoardError when any one place in %s is missing or another type", (name, parse) => {
		const form = fixture(name);
		const paths = [[], ...places(form)];
		fc.assert(
			fc.property(fc.constantFrom(...paths), fc.option(fc.jsonValue(), { nil: undefined }), (path, put) => {
				let fields: FormField[] = [];
				const error = thrownBy(() => {
					fields = parse(damage(form, path, put));
				});
				if (error) expect(error).toBeInstanceOf(BoardError);
				expect(fields.every(wellFormed)).toBe(true);
			}),
			{ numRuns: 500 },
		);
	});

	it("marks every compliance, demographic and survey question eeo, however they are grouped", () => {
		const label = fc.stringMatching(/^[a-z]{1,8}$/);
		const names = fc.array(label, { maxLength: 4 });
		const input = (name: string) => ({ label: name, fields: [{ type: "input_text" }] });
		const demographic = (name: string) => ({ label: name, type: "input_text", answer_options: [] });
		const eeo = (fields: FormField[]) => labels(fields.filter(({ section }) => section === "eeo"));
		fc.assert(
			fc.property(
				names,
				fc.array(names, { maxLength: 3 }),
				fc.array(names, { maxLength: 3 }),
				(asked, groups, more) => {
					const questions = asked.map(input);
					const compliance = groups.map((group) => ({ questions: group.map(input) }));
					const flat = more.flat();
					const shapes = [
						{ questions: flat.map(demographic) },
						flat.map(demographic),
						more.map((group) => ({ questions: group.map(demographic) })),
					];
					for (const demographic_questions of shapes)
						for (const shape of [questions, [{ questions }], { question_sections: [{ questions }] }]) {
							const fields = parseGreenhouseForm({ questions: shape, compliance, demographic_questions });
							expect(eeo(fields)).toEqual([...groups.flat(), ...flat]);
							expect(labels(fields)).toEqual([...asked, ...groups.flat(), ...flat]);
						}

					const entries = (group: string[]) => ({
						sections: [{ fieldEntries: group.map((title) => ({ field: { title, type: "String" } })) }],
					});
					const jobPosting = { applicationForm: entries(asked), surveyForms: groups.map(entries) };
					const fields = parseAshbyForm({ data: { jobPosting } });
					expect(eeo(fields)).toEqual(groups.flat());
					expect(labels(fields)).toEqual([...asked, ...groups.flat()]);
				},
			),
		);
	});
});

describe("getJson with a body", () => {
	const served = async (listener: RequestListener, run: (url: string) => Promise<void>) => {
		const server = createServer(listener);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		try {
			await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
		} finally {
			server.closeAllConnections();
			server.close();
		}
	};

	it("posts the body as JSON", async () => {
		await served(
			async (request, response) => {
				let body = "";
				for await (const chunk of request) body += String(chunk);
				response.end(JSON.stringify({ method: request.method, type: request.headers["content-type"], body }));
			},
			async (url) => {
				await expect(getJson(url, signal, { id: 1 })).resolves.toEqual({
					method: "POST",
					type: "application/json",
					body: '{"id":1}',
				});
			},
		);
	});

	it("refuses a redirect without following it", async () => {
		const asked: (string | undefined)[] = [];
		await served(
			(request, response) => {
				asked.push(request.url);
				response.writeHead(307, { location: "/elsewhere" }).end();
			},
			async (url) => {
				await expect(getJson(url, signal, { id: 1 })).rejects.toMatchObject({ reason: "unreachable" });
			},
		);
		expect(asked).toEqual(["/"]);
	});

	it.each([
		["declared", { "content-length": String(MAX_BOARD_BYTES + 1) }],
		["undeclared", {}],
	])("stops at the size cap when the size is %s", async (_, headers) => {
		await served(
			(_request, response) => {
				response.writeHead(200, headers);
				response.end(Buffer.alloc(MAX_BOARD_BYTES + 1, " "));
			},
			async (url) => {
				await expect(getJson(url, signal, { id: 1 })).rejects.toMatchObject({ reason: "too-large" });
			},
		);
	});
});
