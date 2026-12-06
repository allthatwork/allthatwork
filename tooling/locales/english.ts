import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const IZE_STEMS = [
	"apolog",
	"author",
	"capital",
	"categor",
	"central",
	"character",
	"custom",
	"emphas",
	"final",
	"general",
	"initial",
	"ital",
	"maxim",
	"memor",
	"minim",
	"normal",
	"optim",
	"organ",
	"personal",
	"priorit",
	"real",
	"recogn",
	"standard",
	"summar",
	"synchron",
	"util",
	"visual",
];
const IZE_ENDINGS = [
	["ise", "ize"],
	["ised", "ized"],
	["ises", "izes"],
	["ising", "izing"],
	["isation", "ization"],
	["isations", "izations"],
	["iser", "izer"],
	["isers", "izers"],
	["isable", "izable"],
];

const WORDS: Record<string, string> = {
	practise: "practice",
	practised: "practiced",
	practises: "practices",
	practising: "practicing",
	analyse: "analyze",
	analysed: "analyzed",
	analyses: "analyzes",
	analysing: "analyzing",
	colour: "color",
	colours: "colors",
	coloured: "colored",
	favour: "favor",
	favourite: "favorite",
	favourites: "favorites",
	behaviour: "behavior",
	behaviours: "behaviors",
	honour: "honor",
	labour: "labor",
	neighbour: "neighbor",
	centre: "center",
	centres: "centers",
	centred: "centered",
	metre: "meter",
	metres: "meters",
	licence: "license",
	licences: "licenses",
	defence: "defense",
	offence: "offense",
	grey: "gray",
	catalogue: "catalog",
	catalogues: "catalogs",
	judgement: "judgment",
	enrol: "enroll",
	enrolment: "enrollment",
	fulfil: "fulfill",
	fulfilment: "fulfillment",
	cancelled: "canceled",
	cancelling: "canceling",
	travelled: "traveled",
	travelling: "traveling",
	modelled: "modeled",
	modelling: "modeling",
	labelled: "labeled",
	labelling: "labeling",
	levelled: "leveled",
	signalled: "signaled",
	...Object.fromEntries(IZE_STEMS.flatMap((stem) => IZE_ENDINGS.map(([gb, us]) => [stem + gb, stem + us]))),
};

const toUs = (word: string) => {
	const us = WORDS[word.toLowerCase()];
	if (!us) return word;
	if (word === word.toUpperCase() && word.length > 1) return us.toUpperCase();
	return word[0] === word[0]?.toUpperCase() ? (us[0]?.toUpperCase() ?? "") + us.slice(1) : us;
};

const americanizeLines = (lines: string) =>
	lines.replace(/("|\\.|\{[^}]*\})|[A-Za-z]+/g, (token, kept: string | undefined) => (kept ? token : toUs(token)));

type Fill = (source: string) => string;

function fill(po: string, from: Fill, copies: boolean) {
	return po.replace(
		/^(msgid ((?:".*"\n)+))msgstr ((?:".*"\n?)+)/gm,
		(entry, head: string, id: string, translation: string) => {
			const text = (lines: string) => [...lines.matchAll(/"(.*)"/g)].map((line) => line[1]).join("");
			if (text(id) === "") return entry;
			const translated = text(translation);
			if (translated !== "" && !(copies && translated === text(id))) return entry;
			return `${head}msgstr ${from(id)}`;
		},
	);
}

export const fillEnUs = (po: string) => fill(po, americanizeLines, true);

export const fillEnGb = (po: string) => fill(po, (source) => source, false);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	for (const [locale, apply] of [
		["en-US", fillEnUs],
		["en-GB", fillEnGb],
	] as const) {
		const path = fileURLToPath(new URL(`../../apps/web/locales/${locale}.po`, import.meta.url));
		const before = await readFile(path, "utf8");
		const after = apply(before);
		if (after !== before) await writeFile(path, after);
		console.log(`${locale}.po: ${after === before ? "nothing to fill" : "filled from the source"}`);
	}
}
