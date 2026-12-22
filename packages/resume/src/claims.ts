import type { UnsupportedClaim } from "./proposals";

/**
 * What an edit's new text says that the document can't be shown to back, found without trusting the model. These are
 * cautious checks, not proof either way: when in doubt, a figure is flagged and the user confirms it.
 */

// A currency before the digits and a unit symbol after them belong to the amount: "40%" and "$40" aren't "40".
const NUMBER = /([$€£¥₹])?((?:\d{1,3}(?:[ \u00a0\u202f'’]\d{3})+(?!\d)|\d+)(?:[.,]\d+)*)(?:\s?([%+]|[kmbx]\b))?/giu;
// In English the words count too: "six engineers" is "6 engineers". Not "one", which is mostly grammar.
const ONES = "two three four five six seven eight nine".split(" ");
const TEENS = "ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const TENS = "twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
const NUMBER_WORD = `\\b(?:(?:${TENS.join("|")})(?:-(?:one|${ONES.join("|")}))?|${[...TEENS, ...ONES].join("|")})\\b`;
const ENGLISH_NUMBER = new RegExp(NUMBER.source.replace("((?:", `(${NUMBER_WORD}|(?:`), NUMBER.flags);
const isNumberWord = (word: string) => new RegExp(`^${NUMBER_WORD}$`, "i").test(word);
/** A comma groups thousands in English ("1,500"). Anywhere else it may be a decimal mark ("1,5"), so it stays. */
function digitsOf(number: string, english: boolean) {
	const [first = "", last = ""] = number.toLowerCase().split("-");
	if (/^\d/.test(first))
		return number.replace(
			english && /^[1-9]\d{0,2}(?:,\d{2,3})*,\d{3}(?:\.|$)/.test(number) ? /[^\d.]/g : /[^\d.,]/g,
			"",
		);
	const ones = last === "one" ? 1 : ONES.indexOf(last) + 2;
	if (TENS.includes(first)) return `${(TENS.indexOf(first) + 2) * 10 + (last ? ones : 0)}`;
	return `${TEENS.includes(first) ? TEENS.indexOf(first) + 10 : ONES.indexOf(first) + 2}`;
}
// Amounts without a number, by what their forms share: "doubled" and "doubling".
const LOOSE_AMOUNT = /^(?:doubl|tripl|quadrupl|hal[fv]|twice|dozen|hundred|thousand|million|billion)/;
const YEAR = /^(?:19|20)\d{2}$/;
const singular = (word: string) => {
	const lower = word.toLowerCase().replace(/['’]s$/, "");
	return lower.length > 3 && lower.endsWith("s") ? lower.slice(0, -1) : lower;
};

const wordSet = (words: string) => new Set(words.trim().split(/\s+/));
// Short subjects matter regardless of case; exclude common short grammar and verbs rather than guessing names.
const SHORT_GLUE = wordSet("an and as at be by for in is it of on or the to we was our you cut led ran use");
// Grammar words say nothing a reader could check, so a rewrite that adds "who" or "that" isn't flagged for them.
const FUNCTION_WORDS = new Set([
	...SHORT_GLUE,
	...wordSet(`about after all also are been before being both but can could did do each from had has have her his into
		its may more most my no not onto other over she so some such than that their them then there these they this those
		through under up very were what when where which while who whom whose will with within would your`),
]);
// Common in other languages and rare in English, to tell which language a text is in.
const FOREIGN_WORDS =
	wordSet(`und der das dem ein eine einer mit von bei zur zum auf im et le les la de du une pour avec
	dans sur aux los las el con para por una y e em uma dos il di della dei gli nel het een en van voor met och att av med
	til og cu pentru din oraz`);
// English grammar other languages use too, which says nothing of the language.
const SHARED_WORDS = wordSet("an as be is in it on or was we so do no her his all over under");

// What happened to an amount. Any of these can stand for another in the same direction.
const DOWN = wordSet(`cut cuts cutting reduce reduces reduced reducing reduction lower lowers lowered lowering decrease
	decreases decreased decreasing drop drops dropped dropping shrink shrinks shrank shrunk shrinking shorten shortens
	shortened shortening trim trims trimmed trimming slash slashes slashed slashing halve halves halved halving decline
	declines declined declining fall falls fell fallen falling down fewer less`);
const UP = wordSet(`raise raises raised raising increase increases increased increasing grow grows grew grown growing
	growth boost boosts boosted boosting expand expands expanded expanding expansion double doubles doubled doubling triple
	triples tripled tripling lift lifts lifted lifting rise rises rose risen rising higher`);
// The same for a count, which was lost or never came to be. Said of an amount these are words like any other.
const LOST =
	/^(?:los(?:e|es|t|ing)|shut(?:s|ting)?|withdr[ae]wn?|forgot(?:ten)?|quit|den(?:y|ied|ies|ying)|delay(?:ed|ing)|(?:remov|fir|clos|refus|fail|miss|cancel+|reject|abandon|avoid|prevent|postpon|shelv|skipp?|scrapp?|terminat|kill|neglect|halt|stopp?|veto|block)(?:e|ed|s|es|ing)?)$/;
// "Brought from 11 minutes to 45 seconds": the amounts say the direction, not the verb. "Helped" only claims less.
const NEUTRAL = wordSet("bring brings brought bringing help helps helped helping");
// It didn't happen, or it was only meant to or could have: "planned to hire 12 engineers" isn't "hired 12 engineers".
const UNDONE = new RegExp(
	`\\b(?:${[
		"not(?! only| just)|never|no longer|neither|none|nobody|cannot|if|instead|rather than|without",
		"can|could|would|should|might|will|may(?! (?:19|20)\\d\\d)|potential(?:ly)?|(?:nearly|almost)(?= \\p{L}+ed\\b)",
		"plan(?:ned| to|s to|ning to|s for)|target(?:ed|ing| of|(?=:))|goals?(?: of| to|(?=:))|propos(?:e|ed|es|ing|als?)",
		"(?:aim|attempt|intend|expect|seek|want|hope?)(?:ed|d|s|ing)?|expectations?|tr(?:y|ies|ied|ying)|sought",
		"estimated|projected|forecast(?:ed)?|scheduled|recommended|(?:consider|discuss|suggest)(?:ed|ing)(?= \\p{L}+ing\\b)",
		"(?:unable|due|set|track|going|meant|ready|order|yet|need(?:ed|s)?|ambitions?|target|forgot) to",
		"(?:fail|declin|refus|wait|prepar|promis|agre|ask|requir|work|struggl|offer)(?:e|ed|s|es|ing)? to",
	].join("|")})\\b|n['’]t\\b`,
	"giu",
);
// These say it after the amount too: "$2M in potential savings".
const UNDONE_AFTER = /\b(?:potential|expected|projected|estimated|forecast(?:ed)?|if)\b/i;
// "Planned to hire" and "would have hired" hold for the verbs joined to them, up to one that starts a claim of its own.
const REACHES_ON = /\b(?:to|not|have|if)\b[^\d]*$|n['’]t\b/i;
const OWN_VERB = /^\W*(?:\p{L}+(?:ed|ing)|built|led|ran|won|grew|made|wrote)\b/iu;
const MONTHS_AND_TIMES =
	wordSet(`january february march april may june july august september october november december jan
	feb mar apr jun jul aug sep sept oct nov dec early late mid since until during fiscal`);
const SCALES: Record<string, number> = {
	hundred: 1e2,
	thousand: 1e3,
	million: 1e6,
	billion: 1e9,
	k: 1e3,
	m: 1e6,
	b: 1e9,
};
const SECONDS: Record<string, number> = {
	millisecond: 1e-3,
	ms: 1e-3,
	second: 1,
	sec: 1,
	minute: 60,
	min: 60,
	hour: 3600,
	hr: 3600,
	day: 86_400,
	week: 604_800,
	month: 2_629_800,
	quarter: 7_889_400,
	year: 31_557_600,
};
// An amount in one of these says how much, not of what: the rest of the clause does.
const MEASURES = new Set([
	...Object.keys(SECONDS),
	...wordSet("percent percentage point dollar euro pound time fold kb mb gb tb pb km mile kg experience"),
]);

// These end what a figure counts: "160 journalists across the newsroom".
const PREPOSITIONS = wordSet(`without across during using via including throughout against among around between per plus
	until since toward towards off out by every below above under beyond`);
const MONTH =
	"jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|spring|summer|autumn|fall|winter";
const BEFORE_YEAR = new RegExp(`\\b(${MONTH}|early|mid|late)\\b[\\s-]+(?=(?:19|20)\\d{2}\\b)`, "gi");
const MONTH_ALONE = new RegExp(
	`\\b(?:in|since|until|by|from|during)\\s+(${MONTH.replace(/(^|\|)(\p{L})/gu, (_, bar: string, letter: string) => bar + letter.toUpperCase())})\\b`,
	"g",
);
const QUARTER = /^(?:q[1-4]|h[12]|[fc]y\d+)$/;

const ROLE = /\b(from|to|by)\s+$/i;
const QUALIFIER =
	/(?:\b(?:(?:more|less|fewer|greater) than|as (?:many|much|few|little) as|up to|all but|at (?:least|most)|over|under|above|below|nearly|almost|about|around|roughly|only)\s+|[<>≤≥~]\s*|(?<!\S)[-−])$/i;
// "3 of the 20 awards", "9/30 bugs", "3 von 20", "5 designs from a set of 40": the figure is what a part was taken from.
const COUNT = `(?:\\d(?:\\s?[%+kmbx]|st|nd|rd|th)?|${NUMBER_WORD}|\\bone)`;
const PART = `(?:${COUNT}(?: (?!\\p{L}+ing\\b)\\p{L}+)?|\\b(?:half|(?:third|quarter|fifth|tenth)s?|first|second|some|most|many|few|several|none|any|parts?|percent|majority|minority|rest|subset|portion|fraction|sample|selection|(?:select|pick)(?:ed|ing)|chosen))`;
const WHOLE = new RegExp(
	`(?:${PART}\\s*(?:/|\\b(?:out of|of|from|among|von|van|des?|di|su|sur|av|af)\\b(?: (?!\\p{L}+ing\\b)[\\p{L}'’]+){0,3})|\\bout of(?: \\p{L}{2,5})?|\\b(?:one|1) in)\\s*$`,
	"iu",
);
// "30% below plan"
const QUALIFIER_AFTER = /^\s+(?:below|above|under|beyond|(?:short|shy|ahead) of|(?:more|less|fewer) than)\b/i;
// "Over 40" can become "40". The others said the figure was smaller, or that it wasn't reached.
const DROPPABLE = /^(?:(?:more|greater) than|at least|over|above|about|around|roughly|only|[>≥~])$/;
// Grammar that changes what a claim says, so a rewrite can't add it to an amount.
const CHANGES_MEANING = wordSet("no before after up");

const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
type Word = { text: string; start: boolean };
/** `start`: the word opens a sentence, line or list item, so its capital says nothing about it being a name. */
function wordsIn(text: string): Word[] {
	const words: Word[] = [];
	let start = true;
	for (const { segment, isWordLike } of segmenter.segment(text)) {
		if (isWordLike && !/^\d/.test(segment) && segment.length > 1) words.push({ text: segment, start });
		if (isWordLike) start = false;
		else if (/[.!?:\n]/.test(segment)) start = true;
	}
	return words;
}

/** Below nothing, other languages' words outnumber the English ones. Nothing means it can't be told. */
function englishness(words: readonly Word[]) {
	let balance = 0;
	for (const { text } of words) {
		const word = text.toLowerCase();
		if (FOREIGN_WORDS.has(word) || /[^\p{ASCII}’]/u.test(word)) balance--;
		else if (
			(FUNCTION_WORDS.has(word) && !SHARED_WORDS.has(word)) ||
			directionOf(word) ||
			LOST.test(word) ||
			/^(?:built|\p{L}{3,}ed)$/u.test(word)
		)
			balance++;
	}
	return balance;
}

/** "improvements", "improved" and "improve" share a stem. Names, short names and short stems have none. */
function stemOf({ text, start }: Word) {
	if (/\d/.test(text) || (start ? /\p{Lu}/u.test(text.slice(1)) : /\p{Lu}/u.test(text))) return undefined;
	const word = text.toLowerCase().replace(/['’]s$/, "");
	const plain = word.replace(/(?<!s)s$/, "");
	const stem = [plain.replace(/(?:ed|ing|ment|er)$/, ""), plain, word].find((form) => form.length >= 4);
	return stem?.replace(/e$/, "");
}

/**
 * "Improving delivery" and "improved delivery" are about the same thing. A bare word and its "-ing" can be two things
 * ("market share", "marketing share"), and so can "manager" and "management".
 */
function sameSubject(word: string, other: string) {
	if (word === other) return true;
	const [, stem, ending] = /^(.{4,}?)(ed|ing)$/.exec(word) ?? [];
	const [, otherStem, otherEnding] = /^(.{4,}?)(ed|ing)$/.exec(other) ?? [];
	if (ending && otherEnding) return stem === otherStem;
	if (ending === "ed") return stem === other.replace(/e$/, "");
	return otherEnding === "ed" && otherStem === word.replace(/e$/, "");
}

type Role = "from" | "to" | "by" | undefined;
type Figure = {
	/** The amount with its unit or the word it counts. */
	key: string;
	text: string;
	/** A year or quarter. */
	date: boolean;
	/** The digits of a name: "S3". */
	named: boolean;
	/** The words right after it, up to grammar, punctuation or another number: what it counts. */
	counted: string[];
	/** "per second", "a week". */
	rate: string;
	/** It counts a thing, so the thing alone says what the figure is about. */
	counts: boolean;
	role: Role;
	/** "over", "up to". */
	qualifier: string;
	/** Something was taken from it: "3 of 20". */
	whole: boolean;
	/** The amount on a common scale, and what it can be compared with. */
	value: number;
	scale: string;
};

/** One thing a text says: the piece of a clause around its own figures. */
type Statement = {
	figures: Figure[];
	/** Every word but grammar, directions and what its figures count. */
	about: Set<string>;
	/** What the parts of its clause without a figure say: "and cut costs". */
	nearby: Set<string>;
	/** What its whole sentence says. */
	sentence: Set<string>;
	directions: Set<string>;
	/** What it counts was lost, or the statement says it didn't happen. */
	losses: Set<string>;
	/** The same as `directions`, or the ones of the part it continues: "cut costs 40% and delays 10%". */
	impliedDirections: Set<string>;
	/** Years, quarters and months, which belong to this statement and not to another. */
	dates: Set<string>;
	/** The same, or the nearest ones in the clause. */
	impliedDates: Set<string>;
	/** Names with digits. */
	names: Set<string>;
};

const directionOf = (word: string) => (DOWN.has(word) ? "down" : UP.has(word) ? "up" : undefined);
const isStop = (word: string) =>
	FUNCTION_WORDS.has(word.toLowerCase()) ||
	PREPOSITIONS.has(word.toLowerCase()) ||
	/^[a-z]$|^I$|^\d/.test(word) ||
	isNumberWord(word) ||
	directionOf(word.toLowerCase());

/** The words that follow a figure, read token by token so "C++", "Node.js" and "cross-functional" stay whole. */
function countedAfter(text: string) {
	const counted: string[] = [];
	let length = 0;
	if (!/^\s/.test(text)) return { counted, length };
	for (const match of text.matchAll(/\S+/g)) {
		const token = match[0];
		const word = token.replace(/^[*_"“‘']+|[^\p{L}\p{N}+#]+$/gu, "");
		if (!/^\p{L}/u.test(word) || isStop(word)) break;
		counted.push(word);
		length = match.index + token.length;
		if (/[:)\]"”]$/.test(token)) break;
	}
	return { counted, length };
}

function figureFrom(match: RegExpExecArray, text: string, english: boolean): { figure: Figure; end: number } {
	const [matched, currency = "", digits = "", symbol = ""] = match;
	const number = digitsOf(digits, english);
	const end = match.index + matched.length;
	const { counted, length } = countedAfter(text.slice(end, end + 200));
	const year = YEAR.test(digits) && !currency && !symbol;
	const [first, ...rest] = counted.map(singular);
	const thing = first && first in SCALES ? rest[0] : first;
	const word = symbol || !first ? "" : ` ${first}`;
	const unit = SECONDS[first ?? ""];
	const before = text.slice(Math.max(0, match.index - 40), match.index);
	const qualifier = QUALIFIER.exec(before)?.[0] ?? "";
	return {
		figure: {
			key: year ? number : `${currency}${number}${symbol.toLowerCase()}${word}`,
			text: year ? number : word ? `${matched} ${counted[0]}` : matched,
			date: year,
			named: false,
			counted,
			rate: singular(
				/^\s*(?:(?:per|an?|each|every)\s+|\/)(\p{L}+)/iu.exec(text.slice(end + length, end + length + 40))?.[1] ?? "",
			),
			counts: !year && !!thing && symbol !== "%" && symbol.toLowerCase() !== "x" && !MEASURES.has(thing),
			role: ROLE.exec(before.slice(0, before.length - qualifier.length))?.[1]?.toLowerCase() as Role,
			qualifier:
				qualifier.trim().toLowerCase() + (QUALIFIER_AFTER.exec(text.slice(end + length))?.[0].toLowerCase() ?? ""),
			whole: !year && WHOLE.test(before),
			value: Number(number) * (SCALES[symbol.toLowerCase()] ?? 1) * (SCALES[first ?? ""] ?? 1) * (unit ?? 1),
			scale: unit ? "time" : `${currency}${symbol === "%" ? "%" : (thing ?? "")}`,
		},
		end: year ? end : end + length,
	};
}

/** "From 11 minutes to 45 seconds" went down. */
function directionBetween(figures: readonly Figure[]) {
	const from = figures.find((figure) => figure.role === "from" && !figure.date);
	const to = figures.find((figure) => figure.role === "to" && !figure.date);
	if (!from || !to || from.value === to.value) return undefined;
	// "from 90 minutes to 12": the second amount takes the first one's unit.
	const unit = to.scale === "" && from.scale === "time" ? (SECONDS[singular(from.counted[0] ?? "")] ?? 1) : 1;
	if (to.scale !== from.scale && to.scale !== "") return undefined;
	return to.value * unit < from.value ? "down" : "up";
}

function readPiece(text: string, english: boolean): Statement {
	const figures: Figure[] = [];
	const dates = new Set<string>();
	const names = new Set<string>();
	let rest = "";
	let position = 0;
	// Where the last amount is in `rest`: "targeted campaigns" after it is no intention.
	let lead: number | undefined;
	const number = english ? ENGLISH_NUMBER : NUMBER;
	number.lastIndex = 0;
	for (let match = number.exec(text); match; match = number.exec(text)) {
		const { figure, end } = figureFrom(match, text, english);
		// "S3", "Q3" and "FY2021" are read as the whole name.
		const prefix = /\p{L}[\p{L}\d]*$/u.exec(text.slice(Math.max(0, match.index - 40), match.index))?.[0];
		if (prefix) {
			const name = prefix + match[0];
			const key = name.toLowerCase();
			const date = QUARTER.test(key);
			(date ? dates : names).add(key);
			if (!figure.date) {
				figures.push({ ...figure, key, text: name, date, named: !date, counts: false });
				continue;
			}
		}
		if (figure.date) dates.add(figure.key);
		else lead = rest.length + match.index - position;
		figures.push(english ? figure : { ...figure, counts: false });
		// What a figure counts is about that figure only: "cut costs 40% by moving 12 teams" says nothing of teams' costs.
		if (english && figure.counts) {
			rest += `${text.slice(position, match.index)} `;
			position = end;
			number.lastIndex = end;
		}
	}
	rest += text.slice(position);

	const isGrammar = (word: string) =>
		english
			? NEUTRAL.has(word) || isNumberWord(word) || (FUNCTION_WORDS.has(word) && !CHANGES_MEANING.has(word))
			: SHORT_GLUE.has(word);
	const undone = english && (UNDONE_AFTER.test(rest) || rest.slice(0, lead).search(UNDONE) >= 0);
	const directions = new Set<string>();
	const losses = new Set<string>();
	const about = new Set<string>();
	for (const { text: word } of wordsIn(undone ? rest.replace(UNDONE, " ") : rest)) {
		const lower = word.toLowerCase();
		const direction = english ? directionOf(lower) : undefined;
		if (english && LOST.test(lower)) losses.add("down");
		if (direction) directions.add(direction);
		else if (!isGrammar(lower)) about.add(singular(word));
	}
	if (english) {
		const between = directions.size === 0 ? directionBetween(figures) : undefined;
		if (between) directions.add(between);
		if (directions.has("down")) losses.add("down");
		if (undone) for (const set of [directions, losses]) set.add("not");
		// "Worked with 6 engineers who saved $3M": somebody else did.
		if (/^who\b/i.test(text)) for (const set of [directions, losses]) set.add("who");
		for (const [, month = ""] of [...text.matchAll(BEFORE_YEAR), ...text.matchAll(MONTH_ALONE)])
			dates.add(month.toLowerCase().slice(0, 3));
	}
	return {
		figures,
		about,
		nearby: new Set(),
		sentence: about,
		directions,
		losses,
		impliedDirections: directions,
		dates,
		impliedDates: dates,
		names,
	};
}

// A full stop inside "Node.js", "U.S." or 4.5 ends nothing.
const SENTENCE_END = /[;!?\n]+|(?<!\p{L}\.\p{L})\.(?=[\s"'’”)\]}*_]|$)|(?<=[\p{Ll}\d%])\.(?=\p{Lu})/u;
const COMMA = /,(?!\d)/;
// Where another part of a clause starts. "To" and "-ing" only before a word that says what happened to an amount, and
// "with" only before a figure or after the last one: "reduced costs with autoscaling by 40%" is one part.
const CHANGES = [...DOWN, ...UP];
const JOINT = new RegExp(
	[
		"(?<!\\d)\\s+[-–—/]\\s+|—|\\s*\\((?=[^)]{0,99}\\d)",
		"\\s+(?:and|while|(?<!\\ball\\s)but|plus|then|or|&|whereas|yet(?!\\s+to\\b)|that|which|when|because|so)(?=\\s)",
		`\\s+(?:as well as|as(?!\\s+(?:many|much|few|little|\\d|${NUMBER_WORD}))|alongside|(?:along|together) with)(?=\\s)`,
		"\\s+(?:in addition to|resulting in|leading to)(?=\\s)|\\s+with(?=\\s+[$€£]?\\d|\\D{0,200}$)",
		"\\s+(?:by|through|via|after|before)(?=\\s+\\p{L}+ing\\b)",
		"\\s+(?=(?:who|instead of|rather than)\\s|without\\s+\\p{L}+ing\\b)",
		`\\s+(?<=\\bto\\s)(?=(?:${CHANGES.join("|")}|improve|save|speed)\\b)`,
		`\\s+(?=(?:${CHANGES.filter((word) => word.endsWith("ing")).join("|")})\\b)`,
	].join("|"),
	"iu",
);
const isSubset = <T>(part: ReadonlySet<T>, whole: ReadonlySet<T>) => [...part].every((item) => whole.has(item));
const union = <T>(...sets: ReadonlySet<T>[]) => new Set(sets.flatMap((set) => [...set]));
/** Whether the words say what a figure is about, beyond its unit and when it was. */
const hasSubject = ({ about }: Statement) =>
	[...about].some((word) => !MEASURES.has(word) && !MONTHS_AND_TIMES.has(word) && !/\d/.test(word));
const isOnlyDate = (statement: Statement) =>
	statement.figures.length > 0 && statement.figures.every((figure) => figure.date) && !hasSubject(statement);

/**
 * The statements of one sentence: a clause's parts that hold figures. Each keeps its own words and direction, so
 * "raised revenue 20% and cut costs" isn't "raised revenue and cut costs 20%".
 */
function statementsOfSentence(sentence: string, english: boolean): Statement[] {
	const clauses: string[] = [];
	let held = "";
	for (const part of sentence.split(COMMA)) {
		held += part;
		// "In 2020, moved 214 services" is one claim.
		if (isOnlyDate(readPiece(part, english))) held += ",";
		else {
			clauses.push(held);
			held = "";
		}
	}
	if (held) clauses.push(`${clauses.pop() ?? ""} ${held}`);

	const said = new Set<string>();
	let undone = false;
	return clauses.flatMap((clause) => {
		const statements: Statement[] = [];
		const nearby = new Set<string>();
		let last: Statement | undefined;
		for (const text of english ? clause.split(JOINT) : [clause]) {
			const part = readPiece(text, english);
			const own = OWN_VERB.test(text);
			if (part.directions.has("not")) undone = REACHES_ON.test(text);
			else if (own && !/\bhave\b/i.test(clause)) undone = false;
			else if (undone) for (const set of [part.directions, part.losses]) set.add("not");
			const holder = statements.at(-1);
			if (holder && isOnlyDate(part)) {
				// "Between 2019 and 2021"
				holder.figures.push(...part.figures);
				for (const date of part.dates) holder.dates.add(date);
				continue;
			}
			if (last && !hasSubject(part)) {
				part.about = union(part.about, last.about);
				// "Planned and ran 12 events" did happen.
				for (const loss of last.losses) if (!own || loss !== "not") part.losses.add(loss);
			}
			if (last && part.directions.size === 0 && !own) part.impliedDirections = last.impliedDirections;
			for (const word of part.about) said.add(word);
			last = part;
			part.nearby = nearby;
			part.sentence = said;
			if (part.figures.length > 0) statements.push(part);
			else for (const word of part.about) nearby.add(word);
		}
		let near = statements.find((statement) => statement.dates.size > 0)?.dates;
		for (const statement of statements) {
			if (statement.dates.size > 0) near = statement.dates;
			else if (near) statement.impliedDates = near;
		}
		return statements;
	});
}

const statementsOf = (text: string, english: boolean) =>
	text
		.split(SENTENCE_END)
		.flatMap((sentence) =>
			sentence.search(english ? ENGLISH_NUMBER : NUMBER) < 0 ? [] : statementsOfSentence(sentence, english),
		);

const sameAmount = (figure: Figure, source: Figure) =>
	figure.key === source.key &&
	(figure.whole || !source.whole) &&
	!(figure.role && source.role && figure.role !== source.role) &&
	(figure.qualifier === source.qualifier || (!figure.qualifier && DROPPABLE.test(source.qualifier)));

/** The same number of the same thing: "160 journalists" is, "40 product teams" isn't "40 product team leads". */
function sameCount(figure: Figure, source: Figure) {
	const things = source.counted.map(singular);
	const head = singular(figure.counted.at(-1) ?? "");
	return (
		source.counts &&
		sameAmount(figure, source) &&
		figure.rate === source.rate &&
		figure.counted.every((word) => things.includes(singular(word))) &&
		// What follows the thing counted has to be about it, as in "160 journalists daily" or "40 people reported".
		things.some((thing, index) => thing === head && /(?:ly|ed)$/.test(things[index + 1] ?? "ly"))
	);
}

/** Whether what happened to the things counted is the same: gone, kept or grown. "Led 14 engineers" can say less than "grew". */
const sameTurn = (statement: Statement, source: Statement) =>
	isSubset(statement.directions, union(source.impliedDirections, source.losses)) &&
	isSubset(statement.losses, union(source.impliedDirections, source.losses)) &&
	isSubset(source.losses, union(statement.impliedDirections, statement.losses));

/** An amount or date says nothing of what it's about, so the rest of the statement has to be the same too. */
function sameMeasures(statement: Statement, measures: readonly Figure[], source: Statement) {
	const about = [...source.about];
	if (measures.every((figure) => figure.date))
		about.push(...source.figures.flatMap((figure) => figure.counted.map(singular)));
	return (
		measures.every((figure) =>
			source.figures.some(
				(other) => sameAmount(figure, other) && (figure.date || (figure.role === "to") === (other.role === "to")),
			),
		) &&
		[...statement.about].every((word) => about.some((other) => sameSubject(word, other))) &&
		[...statement.nearby].every((word) => [...about, ...source.sentence].some((other) => sameSubject(word, other))) &&
		// "Failed 40% of audits" isn't "ran 40% of audits".
		(source.losses.size === 0 || statement.losses.size > 0 || statement.impliedDirections.size > 0) &&
		isSubset(statement.dates, source.impliedDates) &&
		isSubset(statement.impliedDirections, source.impliedDirections) &&
		isSubset(source.impliedDirections, statement.impliedDirections)
	);
}

function unbackedFigures(statement: Statement, entry: readonly Statement[], document: readonly Statement[]) {
	const sources = [...entry, ...document];
	const isBacked = (figure: Figure) =>
		figure.named
			? sources.some((source) => source.names.has(figure.key))
			: sources.some(
					(source) =>
						source.figures.some((other) => sameCount(figure, other)) &&
						isSubset(statement.dates, source.impliedDates) &&
						isSubset(statement.names, source.names) &&
						sameTurn(statement, source),
				);
	const measures = statement.figures.filter((figure) => !figure.counts && !figure.named);
	const unbacked = new Set(statement.figures.filter((figure) => !measures.includes(figure) && !isBacked(figure)));
	// A backed count was checked with its dates.
	const checked =
		statement.figures.some((figure) => figure.counts) && unbacked.size === 0 && measures.every((figure) => figure.date);
	if (measures.length > 0 && !checked) {
		// "In 2020" or "grew 40%" alone names nothing, so another entry's year or amount can't back it.
		const near = hasSubject(statement) ? sources : entry;
		if (!near.some((source) => sameMeasures(statement, measures, source)))
			for (const figure of measures) unbacked.add(figure);
	}
	return statement.figures.filter((figure) => unbacked.has(figure));
}

/**
 * The figures, dates and words of a new text that nothing in the document backs.
 *
 * A figure that counts something ("160 journalists") is backed by a statement, in the edited entry or anywhere in the
 * document, that counts the same thing in the same year, whatever the verb. A bare amount ("40%", "11 minutes") says
 * nothing of what it's about, so the statement has to say the rest too: "Reduced delivery delays 40% in 2020" isn't
 * backed by "Reduced costs 40% in 2020" and "Reduced delivery delays 10% in 2023". Either way the direction must match:
 * "cut" and "reduced" do, "cut" and "raised" don't. An amount in words ("doubled", "half") has to be in the document.
 * Words that appear nowhere in the document are listed too, unless it uses another form of them. In other languages than
 * English every word and figure is compared as it's written.
 *
 * Known limits: a count with an ordinary verb passes under another one ("interviewed 30 engineers" and "hired 30
 * engineers", "applied for 2 patents" and "awarded 2 patents"), and so does one somebody else did ("helped a team that
 * hired 12 engineers").
 */
export function unverifiedClaims(text: string, known: { entry: string; document: string }): UnsupportedClaim[] {
	const words = wordsIn(text);
	const knownWords = wordsIn(known.document);
	const balance = englishness(words);
	const english = balance >= 0 && balance + englishness(knownWords) > 0;
	const exact = new Set(knownWords.map((word) => singular(word.text)));
	const stems = new Set(english ? knownWords.map(stemOf) : []);
	const knownLoose = new Set([...exact].map((word) => LOOSE_AMOUNT.exec(word)?.[0].replace(/^half$/, "halv")));
	const claims = new Map<string, UnsupportedClaim>();

	const statements = statementsOf(text, english);
	if (statements.length > 0) {
		const entry = statementsOf(known.entry, english);
		const document = statementsOf(known.document, english);
		for (const figure of statements.flatMap((statement) => unbackedFigures(statement, entry, document)))
			if (!claims.has(figure.key))
				claims.set(figure.key, { kind: figure.date ? "date" : "figure", text: figure.text.trim() });
	}
	for (const word of words) {
		const key = singular(word.text);
		if (FUNCTION_WORDS.has(word.text.toLowerCase()) || exact.has(key) || claims.has(key)) continue;
		if (english && isNumberWord(word.text)) continue;
		const loose = english ? LOOSE_AMOUNT.exec(key)?.[0] : undefined;
		if (loose) {
			if (!knownLoose.has(loose.replace(/^half$/, "halv"))) claims.set(key, { kind: "figure", text: word.text });
			continue;
		}
		const stem = english ? stemOf(word) : undefined;
		if (!stem || !stems.has(stem)) claims.set(key, { kind: "term", text: word.text });
	}
	return [...claims.values()];
}

/** A word the document doesn't use ("term") is too weak a sign on its own to ask for a check: most rewrites have one. */
export const claimsNeedCheck = (claims: readonly UnsupportedClaim[]) => claims.some((claim) => claim.kind !== "term");
