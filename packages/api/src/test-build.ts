import type { DraftOutput, SetupOutput } from "./features/build/draft";
import type { Draft, DraftBullet } from "@reactive-resume/schema/build";
import type { ResumeData } from "@reactive-resume/schema/resume/data";
import { htmlToMarkdown } from "@reactive-resume/resume/markdown";
import { careerProfileDataSchema, preferencesForAi } from "@reactive-resume/schema/career";
import { resumeRulesSchema } from "@reactive-resume/schema/resume-rules";
import { sampleResumeData } from "@reactive-resume/schema/resume/sample";

/**
 * A made-up person's build, for the tests of the fit, mechanical and editor steps: the sample resume (a made-up game
 * developer) laid out on one flowing page template, and a draft that cites one made-up fact per bullet. The draft's
 * experience item gets `longBullets` extra long bullets: with the real renderer and a last page at least 75% full,
 * three fill two pages and pass, five spill onto a third.
 */

/** A long made-up bullet, about a tenth of a page: its text is its fact's text, word for word. */
export const longBullet = (n: number) =>
	`Made-up result ${n}: rebuilt the fictional asset pipeline for a made-up studio so that every nightly build of the imaginary game finished before the morning standup, with the importer, the cooker, the packager and the uploader each rewritten to stream their work instead of waiting for the step before it to finish.`;

const lines = (html: string) =>
	htmlToMarkdown(html)
		.split("\n")
		.map((line) => line.replace(/^[-*]\s+/, "").trim())
		.filter(Boolean);

/** The base: the sample with its picture hidden (no web path in Node) and every section on one flowing page. */
export function fixtureBase(): ResumeData {
	const base = structuredClone(sampleResumeData);
	base.picture.hidden = true;
	base.metadata.layout.pages = [
		{
			fullWidth: false,
			main: ["summary", "experience", "projects", "education", "awards", "publications"],
			sidebar: ["profiles", "skills"],
		},
	];
	return base;
}

export function fixture(longBullets: number, base = fixtureBase()) {
	const facts: { id: string; text: string; category: string; group: string | null }[] = [];
	const bullet = (text: string): DraftBullet => {
		const id = `f-${facts.length + 1}`;
		facts.push({ id, text, category: "accomplishment", group: null });
		return { id: `b-${facts.length}`, text, factIds: [id] };
	};
	const [item] = base.sections.experience.items;
	if (!item) throw new Error("The sample resume changed");
	const original = lines(item.description).map(bullet);
	const long = Array.from({ length: longBullets }, (_, n) => bullet(longBullet(n)));
	const draft: Draft = {
		headline: base.basics.headline,
		summary:
			"Game developer creating engaging gameplay systems and polished player experiences across platforms. Specialized in Unity and Unreal Engine, with C#, C++ and game design.",
		experience: [{ id: item.id, bullets: [...original, ...long], roles: [] }],
		projects: base.sections.projects.items.map((project) => ({
			id: project.id,
			bullets: lines(project.description).map(bullet),
		})),
		skills: base.sections.skills.items.map((skill) => ({ name: skill.name, keywords: skill.keywords })),
	};
	// Facts no bullet states yet, for a fit try to add or the editor to swap a project in from.
	const spare = [
		{
			id: "f-spare",
			text: "Mentored two made-up junior developers through their first shipped title.",
			category: "accomplishment",
			group: null,
		},
		{
			id: "f-harbor",
			text: "Built Harbor Tiles, a made-up level editor plugin, used by a fictional modding community.",
			category: "experience",
			group: null,
		},
	];
	const setup = {
		posting: {
			text: "Fictional Arcade is hiring a gameplay engineer to build combat systems in Unreal Engine with C++ and Terraform-managed build servers, and Kafka event pipelines.",
			source: null,
			savedAt: null,
			readAt: "2026-12-18T10:00:00.000Z",
		},
		sourceUrl: "https://jobs.example.test/fictional-arcade/1",
		company: "Fictional Arcade",
		role: "Gameplay Engineer",
		baseId: "base",
		copyId: "copy",
		base,
		pageTarget: 2,
		projectOrder: "draft",
		facts: [...facts, ...spare],
		stories: [],
		preferences: preferencesForAi({ ...careerProfileDataSchema.parse({ lanes: ["Gameplay"] }), timezone: "UTC" }),
		resumeRules: resumeRulesSchema.parse({ lastPageFill: 0.75 }),
		card: { foundBy: null, source: null, searchNotes: null, notes: null },
		firstReviewRound: 1,
		lineup: {
			mode: "auto",
			writer: { id: "w", label: "Connection w", model: "model-w" },
			fallbacks: [],
			reviewers: [],
			quorum: 0,
		},
	} as unknown as SetupOutput;
	const draftStep = {
		targeting: {
			classification: "core-fit",
			classificationWhy: "Gameplay systems are the role.",
			primaryLane: "Gameplay",
			secondaryLane: null,
			role: "Builds combat systems.",
			centralRequirements: [],
			requirements: [
				{
					requirement: "Combat systems",
					origin: "posting",
					knowledge: "supported",
					factIds: [original[1]?.factIds[0] ?? ""],
					wording: "combat system",
					onPage: "partial",
				},
			],
			preferenceChecks: [],
			recruiterQuestion: null,
			keywords: [],
			leftOff: [],
			projects: base.sections.projects.items.map((project) => ({
				name: project.name,
				onPage: true,
				why: "Made-up reason.",
			})),
			gaps: [],
			postingConcerns: [],
		},
		draft,
		writtenBy: { connection: { id: "w", label: "Connection w", model: "model-w" }, model: "model-w", fellBackFrom: [] },
		gateReruns: 0,
		leftOut: { facts: 0, stories: 0 },
		classification: "core-fit",
		lanes: { primary: "Gameplay", secondary: null },
		operationIds: ["op-draft"],
	} as unknown as DraftOutput;
	return { base, facts: setup.facts, draft, setup, draftStep, original, long, item };
}

/** What the support check sends its checker. */
export type SupportMessage = {
	sentences: { id: string; kind: string; text: string; factIds: string[]; was?: string }[];
	facts: { id: string; text: string }[];
	roles: { id: string; company: string; title: string; roles: { id: string; title: string }[] }[];
	postingTitle: string;
	today: string;
};

/**
 * The scripted models' checker: it calls every sentence supported, unless a test queued another reading in `next`.
 * `asked` holds each request it got. A test file that queues or counts empties both before each test.
 */
export const checker = {
	next: [] as ((message: SupportMessage) => unknown)[],
	asked: [] as { model: string; message: SupportMessage }[],
};

/** A headline or a summary read as one claim that the first fact sent supports; a bullet has no claims. */
export const oneClaim = ({ kind, text }: { kind: string; text: string }, { facts }: Pick<SupportMessage, "facts">) =>
	kind === "bullet" ? {} : { claims: [{ text, factIds: facts.slice(0, 1).map((fact) => fact.id), role: null }] };

/** A reading that calls the sentences with these ids unsupported, each with why, and the others supported. */
export const unsupported =
	(whys: Record<string, string> = {}) =>
	(message: SupportMessage) => ({
		sentences: message.sentences.map((sentence) => ({
			id: sentence.id,
			supported: !(sentence.id in whys),
			why: whys[sentence.id] ?? "",
			...oneClaim(sentence, message),
		})),
	});

type Prompt = readonly { role: string; content: unknown }[];
const textOf = (content: unknown) =>
	typeof content === "string" ? content : ((content as { text?: string }[])[0]?.text ?? "");

/** The checker's answer when the request is a support check, as text; null for any other request. */
export function checkerText(model: string, prompt: Prompt) {
	const said = (role: string) => textOf(prompt.find((message) => message.role === role)?.content ?? "");
	if (!said("system").includes("You check a resume draft against the person's career facts")) return null;
	const message = JSON.parse(said("user")) as SupportMessage;
	checker.asked.push({ model, message });
	const read = (checker.next.shift() ?? unsupported())(message);
	return typeof read === "string" ? read : JSON.stringify(read);
}

/** The same as a mock model's result. It counts no tokens, so a test's usage is the writer's. */
export function checkerReply(model: string, prompt: Prompt) {
	const text = checkerText(model, prompt);
	const none = { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 };
	return text === null
		? null
		: {
				content: [{ type: "text", text }],
				finishReason: { unified: "stop", raw: "stop" },
				usage: { inputTokens: none, outputTokens: { total: 0, text: 0, reasoning: 0 } },
				warnings: [],
			};
}
