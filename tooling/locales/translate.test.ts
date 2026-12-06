import { describe, expect, it } from "vite-plus/test";
import {
	type ChatMessage,
	buildSystemPrompt,
	encodeMsgstr,
	modelFromEnv,
	parseAnswer,
	selectLocales,
	translateCatalog,
	validateTranslation,
} from "./translate";

const header = 'msgid ""\nmsgstr ""\n"Language: ro-RO\\n"\n\n';

/** A fake model: answers the questions it is given, in order, and keeps the user messages for inspection. */
function fakeModel(...answers: string[]) {
	const asked: ChatMessage[] = [];
	let call = 0;
	const complete = async (messages: ChatMessage[]) => {
		asked.push(...messages);
		const answer = answers[Math.min(call, answers.length - 1)] ?? "";
		call++;
		return answer;
	};
	return { complete, asked };
}

const answer = (...translations: { id: number; text: string }[]) => JSON.stringify({ translations });

describe("validateTranslation", () => {
	it("accepts a translation that keeps the structure and has every plural form", () => {
		expect(
			validateTranslation(
				"{count, plural, one {# file} other {# files}}",
				"{count, plural, one {# fișier} few {# fișiere} other {# de fișiere}}",
				"ro-RO",
			),
		).toBe("");
		expect(validateTranslation("Save", "Salvează", "ro-RO")).toBe("");
	});

	it("rejects a missing placeholder and a missing plural form of the language", () => {
		expect(validateTranslation("Hello {name}", "Bună", "ro-RO")).toContain("missing {name}");
		expect(
			validateTranslation(
				"{count, plural, one {# file} other {# files}}",
				"{count, plural, one {# fișier} other {# fișiere}}",
				"ro-RO",
			),
		).toBe('missing plural form "few" in {count}');
	});

	it("lets an exact =1 stand in for one, and no other exact form", () => {
		expect(
			validateTranslation(
				"{count, plural, one {# file} other {# files}}",
				"{count, plural, =0 {niciun fișier} few {# fișiere} other {# de fișiere}}",
				"ro-RO",
			),
		).toBe('missing plural form "one" in {count}');
		expect(
			validateTranslation(
				"{count, plural, one {# file} other {# files}}",
				"{count, plural, =1 {# fișier} few {# fișiere} other {# fișiere}}",
				"ro-RO",
			),
		).toBe("");
	});

	it("requires leading and trailing spaces to match and no added line breaks", () => {
		expect(validateTranslation(" Save ", "Salva", "ro-RO")).toContain("leading spaces");
		expect(validateTranslation("Save ", "Salva", "ro-RO")).toContain("trailing spaces");
		expect(validateTranslation("a\nb", "a\nb\nc", "ro-RO")).toContain("line breaks");
		expect(validateTranslation(" Save ", " Salvează ", "ro-RO")).toBe("");
	});

	it("rejects an empty translation", () => {
		expect(validateTranslation("Save", "", "ro-RO")).toBe("the translation was empty");
	});
});

describe("encodeMsgstr", () => {
	it("escapes quotes and backslashes on one line", () => {
		expect(encodeMsgstr('Spune "da" C:\\cale')).toEqual(['msgstr "Spune \\"da\\" C:\\\\cale"']);
	});

	it("splits line breaks the way pofile-ts writes them", () => {
		expect(encodeMsgstr("Răspunde\nMâine")).toEqual(['msgstr "Răspunde\\n"', '"Mâine"']);
		expect(encodeMsgstr("\nÎncepe")).toEqual(['msgstr ""', '"\\n"', '"Începe"']);
	});

	it("never folds a long line, like the Lingui formatter", () => {
		const long =
			"Un text destul de lung pentru a trece de optzeci de coloane în catalogul nostru, fără nicio rupere de rând";
		expect(encodeMsgstr(long)).toEqual([`msgstr "${long}"`]);
	});

	it("keeps a closing line break as an empty last line", () => {
		expect(encodeMsgstr("Gata\n")).toEqual(['msgstr "Gata\\n"', '""']);
	});
});

describe("parseAnswer", () => {
	it("reads the translations, with or without a code fence", () => {
		expect(parseAnswer('{"translations":[{"id":1,"text":"a"}]}')).toEqual([{ id: 1, text: "a" }]);
		expect(parseAnswer('```json\n{"translations":[{"id":2,"text":"b"}]}\n```')).toEqual([{ id: 2, text: "b" }]);
		expect(parseAnswer('<think>{"id":9}</think>\nHere: {"translations":[{"id":3,"text":"c {x}"}]}')).toEqual([
			{ id: 3, text: "c {x}" },
		]);
	});

	it("returns null for an answer it cannot parse", () => {
		expect(parseAnswer('Sure! Here you go: {"translations":[]}')).toBeNull();
		expect(parseAnswer("not JSON")).toBeNull();
	});
});

describe("modelFromEnv", () => {
	it("needs the endpoint and the model, and takes the key only when set", () => {
		expect(() => modelFromEnv({})).toThrow("TRANSLATE_BASE_URL");
		expect(() => modelFromEnv({ TRANSLATE_BASE_URL: "https://example.invalid/v1" })).toThrow("TRANSLATE_MODEL");
		expect(modelFromEnv({ TRANSLATE_BASE_URL: "https://example.invalid/v1", TRANSLATE_MODEL: "m" })).toEqual({
			baseUrl: "https://example.invalid/v1",
			model: "m",
		});
		expect(
			modelFromEnv({ TRANSLATE_BASE_URL: "https://example.invalid/v1", TRANSLATE_MODEL: "m", TRANSLATE_API_KEY: "k" }),
		).toEqual({ baseUrl: "https://example.invalid/v1", model: "m", apiKey: "k" });
	});

	it("takes extra request fields from TRANSLATE_BODY, which must be a JSON object", () => {
		const env = { TRANSLATE_BASE_URL: "https://example.invalid/v1", TRANSLATE_MODEL: "m" };
		expect(modelFromEnv({ ...env, TRANSLATE_BODY: '{"temperature":0.2}' }).body).toEqual({ temperature: 0.2 });
		expect(() => modelFromEnv({ ...env, TRANSLATE_BODY: "[1]" })).toThrow("TRANSLATE_BODY");
		expect(() => modelFromEnv({ ...env, TRANSLATE_BODY: "{nope" })).toThrow("TRANSLATE_BODY");
	});
});

describe("selectLocales", () => {
	const all = ["de-DE", "en-GB", "en-US", "ro-RO", "zu-ZA"];

	it("takes every catalog but the English ones and the pseudo-locale", () => {
		expect(selectLocales(all, [])).toEqual({ run: ["de-DE", "ro-RO"], skipped: ["en-US", "en-GB", "zu-ZA"] });
	});

	it("skips them even when named", () => {
		expect(selectLocales(all, ["en-US", "ro-RO", "zu-ZA"])).toEqual({ run: ["ro-RO"], skipped: ["en-US", "zu-ZA"] });
	});
});

describe("buildSystemPrompt", () => {
	it("names the language, its plural forms and carries the glossary", () => {
		const prompt = buildSystemPrompt("ro-RO", "# Glossary\nReactive Resume stays in English.");
		expect(prompt).toContain("Romanian (locale code ro-RO)");
		expect(prompt).toContain("one, few, other");
		expect(prompt).toContain("Reactive Resume stays in English.");
		expect(prompt).toContain("JSON only");
	});
});

describe("translateCatalog", () => {
	const po =
		header +
		[
			"#. A extracted comment",
			"#: src/a.tsx",
			'msgid "Accept"',
			'msgstr ""',
			"",
			"#: src/b.tsx",
			'msgid "Reject"',
			'msgstr "Respinge"',
			"",
		].join("\n");

	it("fills only the empty entry, writes the marker where the formatter writes it, and keeps the rest byte for byte", async () => {
		const model = fakeModel(answer({ id: 1, text: "Acceptă" }));
		const result = await translateCatalog(po, { locale: "ro-RO", glossary: "", complete: model.complete });
		const expected =
			header +
			[
				"# machine-translated",
				"#. A extracted comment",
				"#: src/a.tsx",
				'msgid "Accept"',
				'msgstr "Acceptă"',
				"",
				"#: src/b.tsx",
				'msgid "Reject"',
				'msgstr "Respinge"',
				"",
			].join("\n");
		expect(result.text).toBe(expected);
		expect(result).toMatchObject({ empty: 1, filled: [{ source: "Accept", translation: "Acceptă" }], failed: [] });
	});

	it("sends only the empty entries, with context, comments and file, and the examples", async () => {
		const model = fakeModel(answer({ id: 1, text: "Acceptă" }));
		await translateCatalog(po, { locale: "ro-RO", glossary: "", complete: model.complete });
		const user = JSON.parse(model.asked[1]?.content ?? "{}") as {
			entries: Record<string, unknown>[];
			examples: { source: string; translation: string }[];
		};
		expect(user.entries).toEqual([{ id: 1, source: "Accept", comments: ["A extracted comment"], file: "src/a.tsx" }]);
		expect(user.examples).toEqual([{ source: "Reject", translation: "Respinge" }]);
	});

	it("carries msgctxt and puts the marker above it", async () => {
		const withContext =
			header + ["#: src/hero.tsx", 'msgctxt "hero headline"', 'msgid "Build resumes"', 'msgstr ""', ""].join("\n");
		const model = fakeModel(answer({ id: 1, text: "Creează CV-uri" }));
		const result = await translateCatalog(withContext, { locale: "ro-RO", glossary: "", complete: model.complete });
		expect(result.text).toContain('# machine-translated\n#: src/hero.tsx\nmsgctxt "hero headline"');
		const user = JSON.parse(model.asked[1]?.content ?? "{}") as { entries: Record<string, unknown>[] };
		expect(user.entries[0]?.context).toBe("hero headline");
	});

	it("retries an entry that fails the checks and keeps it empty when it fails again", async () => {
		const bad = answer({ id: 1, text: "Acceptă {count}" });
		const model = fakeModel(bad, bad);
		const result = await translateCatalog(po, { locale: "ro-RO", glossary: "", complete: model.complete });
		expect(model.asked.filter((message) => message.role === "user")).toHaveLength(2);
		expect(model.asked[3]?.content).toContain("problem");
		expect(result.text).toBe(po);
		expect(result.failed).toEqual([{ source: "Accept", reason: "extra {count}" }]);
	});

	it("accepts the retry when the second answer is good", async () => {
		const model = fakeModel(answer({ id: 1, text: "Acceptă {count}" }), answer({ id: 1, text: "Acceptă" }));
		const result = await translateCatalog(po, { locale: "ro-RO", glossary: "", complete: model.complete });
		expect(result.filled).toEqual([{ source: "Accept", translation: "Acceptă" }]);
		expect(result.failed).toEqual([]);
	});

	it("treats an unparseable answer as a failed batch and retries it", async () => {
		const model = fakeModel("I cannot do that", answer({ id: 1, text: "Acceptă" }));
		const result = await translateCatalog(po, { locale: "ro-RO", glossary: "", complete: model.complete });
		expect(result.filled).toEqual([{ source: "Accept", translation: "Acceptă" }]);
		expect(result.failed).toEqual([]);
	});

	it("keeps the accepted ones when a request fails outright and reports the error", async () => {
		const complete = async (messages: ChatMessage[]) => {
			const user = JSON.parse(messages[1]?.content ?? "{}") as { entries: { id: number }[] };
			if (user.entries.some((entry) => entry.id === 2)) throw new Error("the model endpoint answered HTTP 500");
			return answer({ id: 1, text: "Acceptă" });
		};
		const twoEmpty = header + ['msgid "Accept"', 'msgstr ""', "", 'msgid "Reject"', 'msgstr ""', ""].join("\n");
		const result = await translateCatalog(twoEmpty, { locale: "ro-RO", glossary: "", complete, batch: 1 });
		expect(result.error).toBe("the model endpoint answered HTTP 500");
		expect(result.filled).toEqual([{ source: "Accept", translation: "Acceptă" }]);
		expect(result.text).toContain('# machine-translated\nmsgid "Accept"');
		expect(result.text).toContain('msgid "Reject"\nmsgstr ""');
	});

	it("keeps what the first answer got right when the retry request fails", async () => {
		let call = 0;
		const complete = async () => {
			if (call++ > 0) throw new Error("the model endpoint answered HTTP 500");
			return answer({ id: 1, text: "Acceptă" }, { id: 2, text: "Respinge {count}" });
		};
		const twoEmpty = header + ['msgid "Accept"', 'msgstr ""', "", 'msgid "Reject"', 'msgstr ""', ""].join("\n");
		const result = await translateCatalog(twoEmpty, { locale: "ro-RO", glossary: "", complete });
		expect(result.error).toBe("the model endpoint answered HTTP 500");
		expect(result.filled).toEqual([{ source: "Accept", translation: "Acceptă" }]);
		expect(result.failed).toEqual([{ source: "Reject", reason: "extra {count}" }]);
	});

	it("hands over the catalog as filled so far after every batch", async () => {
		const twoEmpty = header + ['msgid "Accept"', 'msgstr ""', "", 'msgid "Reject"', 'msgstr ""', ""].join("\n");
		const saved: string[] = [];
		const complete = async (messages: ChatMessage[]) => {
			const user = JSON.parse(messages[1]?.content ?? "{}") as { entries: { id: number }[] };
			return user.entries[0]?.id === 1 ? answer({ id: 1, text: "Acceptă" }) : answer({ id: 2, text: "Respinge" });
		};
		const result = await translateCatalog(twoEmpty, {
			locale: "ro-RO",
			glossary: "",
			complete,
			batch: 1,
			onBatch: async (text) => {
				saved.push(text);
			},
		});
		expect(saved).toHaveLength(2);
		expect(saved[0]).toContain('msgid "Reject"\nmsgstr ""');
		expect(saved[1]).toBe(result.text);
	});

	it("stops at --limit entries per catalog", async () => {
		const twoEmpty = header + ['msgid "Accept"', 'msgstr ""', "", 'msgid "Reject"', 'msgstr ""', ""].join("\n");
		const model = fakeModel(answer({ id: 1, text: "Acceptă" }));
		const result = await translateCatalog(twoEmpty, {
			locale: "ro-RO",
			glossary: "",
			complete: model.complete,
			limit: 1,
		});
		expect(result.empty).toBe(1);
		expect(result.filled).toHaveLength(1);
		expect(result.text).toContain('msgid "Reject"\nmsgstr ""');
	});

	it("changes nothing the second time", async () => {
		const first = await translateCatalog(po, {
			locale: "ro-RO",
			glossary: "",
			complete: fakeModel(answer({ id: 1, text: "Acceptă" })).complete,
		});
		const second = await translateCatalog(first.text, {
			locale: "ro-RO",
			glossary: "",
			complete: fakeModel().complete,
		});
		expect(second.text).toBe(first.text);
		expect(second).toMatchObject({ empty: 0, filled: [], failed: [] });
		expect(first.text.split("# machine-translated")).toHaveLength(2);
	});

	it("escapes quotes, backslashes and line breaks in what it writes", async () => {
		const source = 'msgid "Say \\"hi\\"\\nTomorrow"';
		const withQuote = header + ["#: src/a.tsx", source, 'msgstr ""', ""].join("\n");
		const model = fakeModel(answer({ id: 1, text: 'Spune "azi"\nMâine' }));
		const result = await translateCatalog(withQuote, { locale: "ro-RO", glossary: "", complete: model.complete });
		expect(result.text).toContain('msgstr "Spune \\"azi\\"\\n"\n"Mâine"');
	});
});
