/**
 * Fills the empty translations of the web app's Lingui catalogs (`apps/web/locales/<locale>.po`) with machine
 * translations from an OpenAI-compatible chat completions endpoint, because the strings the fork adds never reach
 * upstream's Crowdin. An entry that already has a translation is never sent and never changed. Every answer is
 * checked against the source (ICU arguments, numbered tags, plural and select structure, the plural forms of the
 * target language, leading and trailing spaces, line breaks) and a failure is sent once more with what was wrong.
 * A filled entry gets a `# machine-translated` comment where `@lingui/format-po` itself writes translator
 * comments, so a later `pnpm lingui:extract` leaves the file exactly as written here. The endpoint comes from
 * `TRANSLATE_BASE_URL`, the model from `TRANSLATE_MODEL` and the optional key from `TRANSLATE_API_KEY`, all from
 * the environment only. Fork only.
 *
 * Usage: pnpm locales:translate [--locale <code>]... [--batch <n>] [--limit <n>] [--dry-run] [--report <file>]
 * `TRANSLATE_BODY` (optional) is a JSON object of extra request fields for the endpoint, for example
 * `{"chat_template_kwargs":{"enable_thinking":false}}` to switch a local model's thinking off. Each catalog is saved
 * after every batch, so a stopped run keeps what it got and the next run picks up the entries still empty.
 */
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { mismatch, signature } from "./catalog-diff.mjs";

/** Never machine-translated: the English catalogs are filled by `english.ts`, zu-ZA is the pseudo-locale. */
const SKIP_LOCALES = ["en-US", "en-GB", "zu-ZA"];
/** The translator comment written above a filled entry, where `@lingui/format-po` writes `item.comments`. */
const MARKER = "# machine-translated";
const DEFAULT_BATCH = 20;
/** At most this many already-translated entries of the catalog go along as wording examples. */
const EXAMPLES = 30;

// ---------------------------------------------------------------------------
// PO text
// ---------------------------------------------------------------------------

const UNESCAPE: Record<string, string> = {
	n: "\n",
	t: "\t",
	r: "\r",
	"\\": "\\",
	'"': '"',
	a: "\x07",
	b: "\b",
	v: "\v",
	f: "\f",
};
const ESCAPE: Record<string, string> = Object.fromEntries(Object.entries(UNESCAPE).map(([k, v]) => [v, `\\${k}`]));

const unescapePo = (text: string) => text.replace(/\\(.)/g, (_, char: string) => UNESCAPE[char] ?? char);
const escapePo = (text: string) => [...text].map((char) => ESCAPE[char] ?? char).join("");

/** The text of a PO quoted string on one line. */
function extract(line: string): string {
	const first = line.indexOf('"');
	const last = line.lastIndexOf('"');
	if (first === -1 || last <= first) return "";
	return unescapePo(line.slice(first + 1, last));
}

/** A keyword's value: the quoted text on its line plus any continuation lines, which are whole quoted strings. */
function parseQuoted(lines: string[], start: number, end: number): { text: string; end: number } {
	const first = lines[start];
	if (first === undefined) return { text: "", end: start };
	let text = extract(first);
	let stop = start + 1;
	while (stop < end && lines[stop]?.startsWith('"')) {
		text += extract(lines[stop] ?? "");
		stop++;
	}
	return { text, end: stop };
}

interface Entry {
	/** Index of the block's first line and one past its last line, in the file's lines. */
	start: number;
	end: number;
	msgstrLine: number;
	/** One past the last line of the entry's msgstr. */
	msgstrEnd: number;
	source: string;
	translation: string;
	context?: string | undefined;
	/** The `#.` lines. */
	comments: string[];
	/** The `#:` lines. */
	references: string[];
	obsolete: boolean;
}

function parseEntry(lines: string[], start: number, end: number): Entry | null {
	const comments: string[] = [];
	const references: string[] = [];
	let obsolete = false;
	let context: string | undefined;
	let source: string | undefined;
	let msgstrLine = -1;
	let translation = "";
	let msgstrEnd = -1;
	for (let i = start; i < end; i++) {
		const line = lines[i] ?? "";
		if (line.startsWith("# ") || line.startsWith("#,") || line.startsWith("#@")) continue;
		if (line.startsWith("#. ")) comments.push(line.slice(3));
		else if (line.startsWith("#: ")) references.push(line.slice(3).trim());
		else if (line.startsWith("#~")) obsolete = true;
		else if (line.startsWith("msgctxt ") && context === undefined) context = extract(line);
		else if (line.startsWith("msgid ") && source === undefined) source = parseQuoted(lines, i, end).text;
		else if ((line === "msgstr" || line.startsWith("msgstr ")) && msgstrLine === -1) {
			const parsed = parseQuoted(lines, i, end);
			msgstrLine = i;
			translation = parsed.text;
			msgstrEnd = parsed.end;
		}
	}
	if (source === undefined || msgstrLine === -1) return null;
	return { start, end, msgstrLine, msgstrEnd, source, translation, context, comments, references, obsolete };
}

/** Splits a catalog into its entries: blocks of consecutive non-blank lines, the first being the header. */
function parseCatalog(po: string): { entries: Entry[]; lines: string[] } {
	const lines = po.split("\n");
	const entries: Entry[] = [];
	for (let start = 0; start < lines.length;) {
		if (lines[start] === "") {
			start++;
			continue;
		}
		let end = start;
		while (end < lines.length && lines[end] !== "") end++;
		const entry = parseEntry(lines, start, end);
		if (entry) entries.push(entry);
		start = end;
	}
	return { entries, lines };
}

/**
 * The PO lines for a translation, the way `@lingui/format-po` writes them. It turns folding off (`foldLength: 0`),
 * so a line is only broken where the text has a line break: each part closes with `\n` except the last, and the
 * first part rides on the `msgstr` line unless the text starts with a break. Mirrored exactly so a later
 * `lingui:extract` leaves the file byte-identical.
 */
export function encodeMsgstr(text: string): string[] {
	const parts = text.split("\n");
	const quoted = parts.map((part, i) => `"${escapePo(part)}${i < parts.length - 1 ? "\\n" : ""}"`);
	if (parts.length > 1 && parts[0] === "") return ['msgstr ""', ...quoted];
	return [`msgstr ${quoted[0] ?? '""'}`, ...quoted.slice(1)];
}

/** The catalog with the accepted translations written in, everything else byte for byte unchanged. */
function writeFilled(lines: string[], accepted: { entry: Entry; text: string }[]): string {
	const out = [...lines];
	for (const { entry, text } of [...accepted].sort((a, b) => b.entry.msgstrLine - a.entry.msgstrLine)) {
		out.splice(entry.msgstrLine, entry.msgstrEnd - entry.msgstrLine, ...encodeMsgstr(text));
		// The translator comment goes first in the block, before the `#.` and `#:` lines and before msgctxt.
		out.splice(entry.start, 0, MARKER);
	}
	return out.join("\n");
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

/** The plural categories of the target language, as ICU sees them. */
export function pluralCategories(locale: string): string[] {
	try {
		return new Intl.PluralRules(locale).resolvedOptions().pluralCategories;
	} catch {
		return ["other"];
	}
}

/** Why the translation is not acceptable, or "" when it is. */
export function validateTranslation(source: string, translation: string, locale: string): string {
	if (translation === "") return "the translation was empty";
	const problem = mismatch(source, translation);
	if (problem) return problem;
	if (translation.match(/^\s*/)?.[0] !== source.match(/^\s*/)?.[0]) return "leading spaces differ from the source";
	if (translation.match(/\s*$/)?.[0] !== source.match(/\s*$/)?.[0]) return "trailing spaces differ from the source";
	if (translation.split("\n").length !== source.split("\n").length) return "line breaks differ from the source";
	const { plurals, selects } = signature(translation);
	const forms = pluralCategories(locale);
	for (const [name, keys] of plurals) {
		if (selects.has(name)) continue;
		for (const form of forms) {
			if (keys.has(form)) continue;
			// An exact form like `=1` may stand in for `one` (languages that use it for 21, 31…).
			if (form === "one" && keys.has("=1")) continue;
			return `missing plural form "${form}" in {${name}}`;
		}
	}
	return "";
}

// ---------------------------------------------------------------------------
// The model
// ---------------------------------------------------------------------------

export interface ChatMessage {
	role: "system" | "user";
	content: string;
}

/** Sends the messages and returns the answer text; tests pass a fake and never touch the network. */
export type Complete = (messages: ChatMessage[]) => Promise<string>;

export interface ModelConfig {
	baseUrl: string;
	model: string;
	apiKey?: string;
	/** Extra request fields for this endpoint, such as switching a model's thinking off. */
	body?: Record<string, unknown>;
}

/** The endpoint settings from the environment, or the error explaining what is missing. */
export function modelFromEnv(env: NodeJS.ProcessEnv): ModelConfig {
	const baseUrl = env["TRANSLATE_BASE_URL"];
	const model = env["TRANSLATE_MODEL"];
	if (!baseUrl || !model)
		throw new Error(
			"Set TRANSLATE_BASE_URL and TRANSLATE_MODEL (an OpenAI-compatible chat completions endpoint) before running locales:translate; TRANSLATE_API_KEY and TRANSLATE_BODY are optional.",
		);
	let body: unknown;
	if (env["TRANSLATE_BODY"]) {
		try {
			body = JSON.parse(env["TRANSLATE_BODY"]);
		} catch {
			body = undefined;
		}
		if (!body || typeof body !== "object" || Array.isArray(body))
			throw new Error("TRANSLATE_BODY must be a JSON object of extra request fields.");
	}
	return {
		baseUrl,
		model,
		...(env["TRANSLATE_API_KEY"] ? { apiKey: env["TRANSLATE_API_KEY"] } : {}),
		...(body ? { body: body as Record<string, unknown> } : {}),
	};
}

export function openAiComplete(config: ModelConfig): Complete {
	return async (messages) => {
		const response = await fetch(`${config.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
			},
			body: JSON.stringify({ ...config.body, model: config.model, messages }),
		});
		if (!response.ok) throw new Error(`the model endpoint answered HTTP ${response.status}`);
		const body = (await response.json()) as { choices?: { message?: { content?: string } }[] };
		const content = body.choices?.[0]?.message?.content;
		if (typeof content !== "string") throw new Error("the model endpoint answered without a message");
		return content;
	};
}

function languageName(locale: string): string {
	try {
		// Named in English from the language subtag alone, so ro-RO says "Romanian", not "Romanian (Romania)".
		const base = locale.split("-")[0] ?? locale;
		return new Intl.DisplayNames(["en"], { type: "language" }).of(base) ?? locale;
	} catch {
		return locale;
	}
}

export function buildSystemPrompt(locale: string, glossary: string): string {
	return [
		`You translate the interface strings of a resume and job application app from English into ${languageName(locale)} (locale code ${locale}).`,
		"",
		"Rules:",
		"- Translate only the text. Keep every {placeholder}, every numbered tag such as <0>, </0> or <1/> and every ICU plural or select structure exactly as written, including the argument names.",
		`- A plural must contain every plural form the language has: ${pluralCategories(locale).join(", ")}. An exact form like =1 may stand in for one.`,
		"- Keep leading and trailing spaces and the punctuation style of the source.",
		"- Keep product names, technology names and the terms the glossary says stay untranslated, and use the examples to keep the wording consistent with existing translations.",
		"- An entry with a `problem` was translated before and rejected for that reason. Translate it again without that fault.",
		'- Answer with JSON only, no prose and no code fence: {"translations":[{"id":1,"text":"..."}]}, one item for every id.',
		"",
		glossary,
	].join("\n");
}

interface Requested {
	id: number;
	source: string;
	context?: string;
	comments?: string[];
	file?: string;
	/** What was wrong with the first answer, on the retry. */
	problem?: string;
}

interface Example {
	source: string;
	translation: string;
}

/** The answer's translations, or null when it holds no JSON object with them. */
export function parseAnswer(content: string): { id: number; text: string }[] | null {
	// Some models put their reasoning in <think> tags, a code fence or a sentence around the JSON: take the object.
	const visible = content.replace(/<think>[\s\S]*?<\/think>/g, "");
	const text = visible.slice(visible.indexOf("{"), visible.lastIndexOf("}") + 1);
	try {
		const parsed = JSON.parse(text) as { translations?: unknown };
		if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.translations) || !parsed.translations.length)
			return null;
		const translations: { id: number; text: string }[] = [];
		for (const item of parsed.translations) {
			if (
				item &&
				typeof item === "object" &&
				typeof (item as { id?: unknown }).id === "number" &&
				typeof (item as { text?: unknown }).text === "string"
			)
				translations.push({
					id: (item as { id: number }).id,
					text: (item as { text: string }).text,
				});
		}
		return translations.length ? translations : null;
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------------------
// One catalog
// ---------------------------------------------------------------------------

export interface TranslateOptions {
	locale: string;
	glossary: string;
	complete: Complete;
	batch?: number;
	limit?: number;
	/** Called with the catalog as filled so far after every batch, so a stopped run keeps its progress. */
	onBatch?: (text: string) => Promise<void>;
}

export interface FillResult {
	/** The catalog after filling (unchanged when nothing was accepted or --dry-run left it alone). */
	text: string;
	empty: number;
	filled: { source: string; translation: string }[];
	failed: { source: string; reason: string }[];
	/** A request failed outright (network or HTTP error); the accepted ones are still written. */
	error?: string;
}

/** Up to `EXAMPLES` translated entries of the catalog, those from the batch's source files first. */
function pickExamples(entries: Entry[], batchFiles: Set<string>): Example[] {
	const translated = entries
		.filter((entry) => entry.source !== "" && entry.translation !== "" && !entry.obsolete)
		.map((entry) => ({ source: entry.source, translation: entry.translation, file: entry.references[0] }));
	const sameFile = (example: (typeof translated)[number]) => example.file !== undefined && batchFiles.has(example.file);
	return [...translated.filter(sameFile), ...translated.filter((entry) => !sameFile(entry))]
		.slice(0, EXAMPLES)
		.map(({ source, translation }) => ({ source, translation }));
}

export async function translateCatalog(po: string, options: TranslateOptions): Promise<FillResult> {
	const { locale, glossary, complete } = options;
	const batchSize = options.batch ?? DEFAULT_BATCH;
	const systemPrompt = buildSystemPrompt(locale, glossary);
	const { entries, lines } = parseCatalog(po);
	const candidates = entries.filter((entry) => entry.source !== "" && entry.translation === "" && !entry.obsolete);
	const chosen = options.limit === undefined ? candidates : candidates.slice(0, options.limit);

	/** One request for a batch, checked entry by entry; `{ error }` when the request itself failed. */
	async function ask(
		batch: Requested[],
		examples: Example[],
	): Promise<
		{ accepted: { id: number; text: string }[]; failed: { id: number; reason: string }[] } | { error: string }
	> {
		let content: string;
		try {
			content = await complete([
				{ role: "system", content: systemPrompt },
				{ role: "user", content: JSON.stringify({ entries: batch, examples }) },
			]);
		} catch (cause) {
			return { error: cause instanceof Error ? cause.message : String(cause) };
		}
		const answer = parseAnswer(content);
		if (!answer)
			return { accepted: [], failed: batch.map(({ id }) => ({ id, reason: "the answer was not valid JSON" })) };
		const accepted: { id: number; text: string }[] = [];
		const failed: { id: number; reason: string }[] = [];
		for (const item of batch) {
			const found = answer.find((translation) => translation.id === item.id);
			if (!found) {
				failed.push({ id: item.id, reason: "the answer has no translation for this entry" });
				continue;
			}
			const reason = validateTranslation(item.source, found.text, locale);
			if (reason) failed.push({ id: item.id, reason });
			else accepted.push({ id: item.id, text: found.text });
		}
		return { accepted, failed };
	}

	const filled: { entry: Entry; text: string }[] = [];
	const failed: { source: string; reason: string }[] = [];
	let error: string | undefined;

	for (let start = 0; start < chosen.length && !error; start += batchSize) {
		const batchEntries = chosen.slice(start, start + batchSize);
		const batchFiles = new Set(
			batchEntries.map((entry) => entry.references[0]).filter((file): file is string => file !== undefined),
		);
		const examples = pickExamples(entries, batchFiles);
		const requested: Requested[] = batchEntries.map((entry, index) => ({
			id: start + index + 1,
			source: entry.source,
			...(entry.context === undefined ? {} : { context: entry.context }),
			...(entry.comments.length ? { comments: entry.comments } : {}),
			...(entry.references[0] === undefined ? {} : { file: entry.references[0] }),
		}));

		const first = await ask(requested, examples);
		if ("error" in first) {
			error = first.error;
			break;
		}
		const accepted = [...first.accepted];

		// What failed the checks goes once more, each with what was wrong with it.
		let pending = first.failed;
		if (pending.length) {
			const retry = await ask(
				pending.flatMap(({ id, reason }) => {
					const item = requested.find((item) => item.id === id);
					return item ? [{ ...item, problem: reason }] : [];
				}),
				examples,
			);
			// A retry that fails outright ends the run, but what the first answer got right is still written.
			if ("error" in retry) error = retry.error;
			else {
				accepted.push(...retry.accepted);
				pending = retry.failed;
			}
		}
		for (const { id, reason } of pending) {
			const item = requested.find((item) => item.id === id);
			if (item) failed.push({ source: item.source, reason });
		}
		// The ids count on from 1 through the catalog, so entry `id` is `batchEntries[id - start - 1]`.
		for (const { id, text } of accepted) {
			const entry = batchEntries[id - start - 1];
			if (entry) filled.push({ entry, text });
		}
		if (accepted.length && options.onBatch) await options.onBatch(writeFilled(lines, filled));
	}

	return {
		text: filled.length ? writeFilled(lines, filled) : po,
		empty: chosen.length,
		filled: filled.map(({ entry, text }) => ({ source: entry.source, translation: text })),
		failed,
		...(error === undefined ? {} : { error }),
	};
}

// ---------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------

/** The catalogs to run and the skipped ones: the English catalogs and the pseudo-locale are never machine-translated. */
export function selectLocales(all: string[], chosen: string[]): { run: string[]; skipped: string[] } {
	const picked = chosen.length ? [...new Set(chosen)] : all;
	return {
		run: picked.filter((locale) => !SKIP_LOCALES.includes(locale)),
		skipped: SKIP_LOCALES.filter((locale) => picked.includes(locale)),
	};
}

const cell = (text: string) => text.replaceAll("|", "\\|").replaceAll("\n", " ");

function buildReport(results: { locale: string; result: FillResult }[]): string {
	const sections = results.map(({ locale, result }) => {
		const filled = result.filled.length
			? [
					"### Filled",
					"",
					"| Source | Translation |",
					"| --- | --- |",
					...result.filled.map(({ source, translation }) => `| ${cell(source)} | ${cell(translation)} |`),
				].join("\n")
			: "### Filled\n\nnothing.";
		const failures = result.failed.length
			? ["### Failed", "", ...result.failed.map(({ source, reason }) => `- \`${cell(source)}\`: ${reason}`)].join("\n")
			: "### Failed\n\nnothing.";
		return `## ${locale}\n\n${filled}\n\n${failures}${result.error ? `\n\nThe run stopped here: ${result.error}` : ""}`;
	});
	return `# Machine translations\n\n${sections.join("\n\n")}\n`;
}

async function main(): Promise<void> {
	const { values } = parseArgs({
		options: {
			locale: { type: "string", multiple: true },
			batch: { type: "string", default: "20" },
			limit: { type: "string" },
			"dry-run": { type: "boolean" },
			report: { type: "string" },
		},
	});
	const batch = Number(values.batch);
	if (!Number.isInteger(batch) || batch < 1) {
		console.error("--batch must be a positive whole number");
		process.exit(2);
	}
	const limit = typeof values.limit === "string" ? Number(values.limit) : undefined;
	if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
		console.error("--limit must be a positive whole number");
		process.exit(2);
	}
	let config: ModelConfig;
	try {
		config = modelFromEnv(process.env);
	} catch (cause) {
		console.error(cause instanceof Error ? cause.message : String(cause));
		process.exit(1);
	}
	const complete = openAiComplete(config);

	const root = fileURLToPath(new URL("../../", import.meta.url));
	const directory = join(root, "apps/web/locales");
	const all = (await readdir(directory)).filter((file) => file.endsWith(".po")).map((file) => file.slice(0, -3));
	const chosen = Array.isArray(values.locale) ? values.locale : [];
	const { run, skipped } = selectLocales(all, chosen);
	for (const locale of skipped)
		console.log(`${locale}: skipped (the English catalogs and the pseudo-locale are not machine-translated)`);
	const missing = run.filter((locale) => !all.includes(locale));
	if (missing.length) {
		console.error(`No catalog for: ${missing.join(", ")}`);
		process.exit(2);
	}
	const glossary = await readFile(join(root, "GLOSSARY.md"), "utf8");

	const results: { locale: string; result: FillResult }[] = [];
	let requestFailed = false;
	for (const locale of run) {
		const po = await readFile(join(directory, `${locale}.po`), "utf8");
		const path = join(directory, `${locale}.po`);
		const save = (text: string) => writeFile(path, text);
		const result = await translateCatalog(po, {
			locale,
			glossary,
			complete,
			batch,
			...(limit === undefined ? {} : { limit }),
			...(values["dry-run"] === true ? {} : { onBatch: save }),
		});
		if (result.filled.length && values["dry-run"] !== true) await save(result.text);
		if (result.error) {
			requestFailed = true;
			console.error(`${locale}.po: a request failed and the rest was left: ${result.error}`);
		}
		console.log(`${locale}.po: ${result.empty} empty, ${result.filled.length} filled, ${result.failed.length} failed`);
		results.push({ locale, result });
	}

	const failures = results.flatMap(({ locale, result }) =>
		result.failed.map(({ source, reason }) => `${locale}: "${source}" stayed empty: ${reason}`),
	);
	for (const failure of failures) console.log(failure);

	if (typeof values.report === "string") {
		await writeFile(values.report, buildReport(results));
		console.log(`Report written to ${values.report}`);
	}
	if (requestFailed) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
