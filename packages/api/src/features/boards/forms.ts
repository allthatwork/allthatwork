import type { BoardRef, BoardRegion } from "@reactive-resume/schema/boards";
import { boardApiHost, boardFromUrl } from "@reactive-resume/schema/boards";
import { BoardError, getJson, list, record, text } from "./ats";
import { FORM_FIELDS_MAX, FORM_OPTIONS_MAX } from "./limits";

type FormFieldType = "short" | "long" | "one" | "many" | "file";
type FormSection = "application" | "location" | "eeo";

export type FormField = {
	label: string;
	type: FormFieldType;
	required: boolean;
	options: string[];
	section: FormSection;
	/** The options are too many to keep or partly unreadable, so `options` is empty instead of half a list. */
	cut?: true;
};

type FormAts = Exclude<BoardRef["ats"], "lever">;
export type ApplicationForm = { ats: FormAts; fields: FormField[] };
/** `board` is the board's name as the system knows it. An Ashby organization's can have spaces. */
export type ApplicationFormRef = { ats: FormAts; region: BoardRegion; board: string; jobId: string };

const ASHBY_HOST = "jobs.ashbyhq.com";
const GREENHOUSE_JOB_ID = /^\d+$/;
const ASHBY_JOB_ID = /^[0-9a-f-]{36}$/i;

/** The posting a Greenhouse or Ashby link points at, or null for any other link. */
export function applicationFormRef(input: string): ApplicationFormRef | null {
	let url: URL;
	let parts: string[];
	try {
		url = new URL(input.trim());
		parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
	} catch {
		return null;
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return null;

	if (url.hostname === ASHBY_HOST) {
		const [name = "", jobId = "", page, ...rest] = parts;
		const board = name.trim();
		if (!board || !ASHBY_JOB_ID.test(jobId) || (page && page !== "application") || rest.length) return null;
		return { ats: "ashby", region: "us", board, jobId };
	}

	const ref = boardFromUrl(input);
	if (ref?.ats !== "greenhouse") return null;
	const [first, jobs, id, ...rest] = parts;
	const jobId = first === "embed" ? url.searchParams.get("token") : jobs === "jobs" && !rest.length ? id : null;
	if (!jobId || !GREENHOUSE_JOB_ID.test(jobId)) return null;
	return { ats: "greenhouse", region: ref.region, board: ref.slug, jobId };
}

/** One field, or nothing when it has no label to answer. */
function formField(
	section: FormSection,
	label: unknown,
	known: FormFieldType | undefined,
	required: unknown,
	choices: unknown[],
): FormField[] {
	const name = text(label);
	if (!name) return [];
	const options = choices.map(text).filter(Boolean);
	const cut = options.length > FORM_OPTIONS_MAX || choices.some((choice) => typeof choice !== "string");
	return [
		{
			label: name,
			type: known ?? (options.length || cut ? "one" : "short"),
			required: required === true,
			options: cut ? [] : options,
			section,
			...(cut && { cut }),
		},
	];
}

const GREENHOUSE_TYPES = new Map<string, FormFieldType>([
	["input_text", "short"],
	["textarea", "long"],
	["multi_value_single_select", "one"],
	["multi_value_multi_select", "many"],
	["input_file", "file"],
]);

/** Greenhouse groups questions in some places and not in others: this gives the questions either way. */
const greenhouseQuestions = (value: unknown) =>
	list(value).flatMap((item) => {
		const group = record(item);
		const questions = list(group.questions);
		const isGroup = questions.length > 0 || ("questions" in group && !list(group.fields).length);
		return isGroup ? questions : [item];
	});

function greenhouseFields(section: FormSection, questions: unknown[]): FormField[] {
	return questions.flatMap((item) => {
		const question = record(item);
		// A demographic question carries its type and options itself, where the others have a list of inputs.
		const inputs = Array.isArray(question.fields)
			? question.fields.map(record)
			: [{ type: question.type, values: question.answer_options }];
		const shown = inputs.filter((input) => text(input.type) !== "input_hidden");
		if (inputs.length && !shown.length) return [];
		const types = shown.map((input) => text(input.type));
		const upload = types.includes("input_file") && types.every((type) => type === "input_file" || type === "textarea");
		const main = shown.find((input) => list(input.values).length) ?? shown[0];
		const choices = list(main?.values).map((value) => record(value).label);
		const type = upload ? "file" : GREENHOUSE_TYPES.get(text(main?.type));
		return formField(section, question.label, type, question.required, choices);
	});
}

export function parseGreenhouseForm(json: unknown): FormField[] {
	const job = record(json);
	const questions = Array.isArray(job.questions) ? job.questions : record(job.questions).question_sections;
	if (!Array.isArray(questions)) throw new BoardError("malformed");
	const demographic = job.demographic_questions;
	return [
		...greenhouseFields("application", greenhouseQuestions(questions)),
		...greenhouseFields("location", greenhouseQuestions(job.location_questions)),
		...greenhouseFields("eeo", greenhouseQuestions(job.compliance)),
		...greenhouseFields("eeo", greenhouseQuestions(Array.isArray(demographic) ? demographic : [demographic])),
	];
}

const ASHBY_QUERY = `query ApiJobPosting($organizationHostedJobsPageName: String!, $jobPostingId: String!) {
  jobPosting(organizationHostedJobsPageName: $organizationHostedJobsPageName, jobPostingId: $jobPostingId) {
    applicationForm { sections { fieldEntries { ... on FormFieldEntry { isRequired isHidden field } } } }
    surveyForms { sections { fieldEntries { ... on FormFieldEntry { isRequired isHidden field } } } }
  }
}`;

const ASHBY_TYPES = new Map<string, FormFieldType>([
	["File", "file"],
	["LongText", "long"],
	["ValueSelect", "one"],
	["MultiValueSelect", "many"],
	["Boolean", "one"],
]);

function ashbyFields(section: FormSection, form: unknown): FormField[] {
	return list(record(form).sections)
		.flatMap((item) => list(record(item).fieldEntries))
		.flatMap((item) => {
			const entry = record(item);
			if (entry.isHidden === true) return [];
			const field = record(entry.field);
			const type = text(field.type);
			const choices =
				type === "Boolean"
					? ["Yes", "No"]
					: list(field.selectableValues)
							.map(record)
							.filter((value) => value.isArchived !== true)
							.map((value) => value.label);
			return formField(section, field.title, ASHBY_TYPES.get(type), entry.isRequired, choices);
		});
}

export function parseAshbyForm(json: unknown): FormField[] {
	const answer = record(json);
	const posting = record(answer.data).jobPosting;
	if (list(answer.errors).length || posting === undefined) throw new BoardError("malformed");
	// Ashby answers a closed or unknown posting with a null one, not a 404.
	if (posting === null) throw new BoardError("not-found");
	const { applicationForm, surveyForms } = record(posting);
	if (!Array.isArray(record(applicationForm).sections)) throw new BoardError("malformed");
	return [
		...ashbyFields("application", applicationForm),
		...list(surveyForms).flatMap((form) => ashbyFields("eeo", form)),
	];
}

/**
 * The fields of the application form behind a Greenhouse or Ashby posting, in the form's order, or null when the link is
 * to anything else. Throws `BoardError` when the board's answer can't be used. The link itself is never fetched: only
 * the system's own API is. The caller's signal carries the account's `boardFetchTimeoutSeconds`.
 */
export async function readApplicationForm(url: string, signal: AbortSignal): Promise<ApplicationForm | null> {
	const ref = applicationFormRef(url);
	if (!ref) return null;
	const { ats, region, board, jobId } = ref;
	const fields =
		ats === "greenhouse"
			? parseGreenhouseForm(
					await getJson(
						`https://${boardApiHost({ ats, region })}/v1/boards/${encodeURIComponent(board)}/jobs/${encodeURIComponent(jobId)}?questions=true`,
						signal,
					),
				)
			: parseAshbyForm(
					await getJson(`https://${ASHBY_HOST}/api/non-user-graphql?op=ApiJobPosting`, signal, {
						operationName: "ApiJobPosting",
						query: ASHBY_QUERY,
						variables: { organizationHostedJobsPageName: board, jobPostingId: jobId },
					}),
				);
	return { ats, fields: fields.slice(0, FORM_FIELDS_MAX) };
}
