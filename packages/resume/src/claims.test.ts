import { describe, expect, it } from "vite-plus/test";
import * as fc from "fast-check";
import { claimsNeedCheck, unverifiedClaims } from "./claims";

/** The made-up resume of the real-model run on 2026-12-22 that marked every rewrite. */
const RESUME = [
	"Platform engineer who builds the deployment, monitoring and infrastructure tools that product teams work with every day.",
	"Built the internal deployment platform on Kubernetes that 38 product teams use, cutting the median release from 90 minutes to 12.",
	"Responsible for the Kafka cluster and helped with various performance improvements.",
	"Moved 214 services from virtual machines to Kubernetes in 14 months without a customer-facing outage.",
	"Led the platform group of 6 engineers and hired 3 of them.",
	"Ran the on-call rotation for the card authorization path, which handled 4,300 requests per second at its peak.",
	"Worked on monitoring and was involved in replacing a commercial product with Prometheus and Grafana.",
	"Brought the time to detect a payment failure from 11 minutes to 45 seconds.",
	"Automated the build of 300 Linux servers with Ansible.",
	"Duties included backups, networking and support for 160 journalists and editors.",
];
const document = RESUME.join("\n");

const flags = (text: string, source: string, entry = source) =>
	unverifiedClaims(text, { entry, document: source }).filter((claim) => claim.kind !== "term");
const terms = (text: string, source: string) =>
	unverifiedClaims(text, { entry: source, document: source })
		.filter((claim) => claim.kind === "term")
		.map((claim) => claim.text);

describe("harmless rewrites", () => {
	it.each([
		["a duty as an action", 2, "Ran the Kafka cluster and helped improve its performance.", []],
		[
			"a reordered migration",
			6,
			"Helped replace a commercial monitoring product with Prometheus and Grafana, and worked on monitoring more broadly.",
			["broadly"],
		],
		[
			"a summary that repeats the bullets' figures",
			0,
			"Platform engineer who builds the deployment, monitoring and infrastructure tools that product teams work with every day. At Larkfield Freight, built the Kubernetes deployment platform that 38 product teams use and moved 214 services onto Kubernetes.",
			["Larkfield", "Freight"],
		],
		["a figure with another verb", 9, "Ran backups and networking, and supported 160 journalists and editors.", []],
	])("backs %s", (_, bullet, rewrite, words) => {
		const claims = unverifiedClaims(rewrite, { entry: RESUME[bullet] ?? "", document });
		expect(claims.map((claim) => claim.text)).toEqual(words);
		expect(claimsNeedCheck(claims)).toBe(false);
	});

	it.each([
		"While I was there, I brought the time to detect a payment failure down from 11 minutes to 45 seconds.",
		// Without "down", the amounts themselves say which way it went.
		"Brought the time to detect a payment failure from 11 minutes to 45 seconds.",
	])("backs the letter's figures when brought becomes cut: %s", (letter) => {
		expect(flags("I also cut the time to detect a payment failure from 11 minutes to 45 seconds.", letter)).toEqual([]);
	});

	it.each([
		["Led 14 engineers", "Grew the team from 6 to 14 engineers"],
		["Handled 4,300 requests a second", "Peaked at 4,300 requests per second"],
		["Owned a $2M budget", "Managed a $2M budget"],
		["Supported 2,000 users", "Support for 2,000 users"],
		["Hired 3 of the 6 engineers", "Led the platform group of 6 engineers and hired 3 of them"],
		["Trained 160 journalists in 2015", "Training for 160 journalists in 2015"],
		["Lowered AWS costs 40%", "Reduced AWS costs by 40%"],
		["Cut costs 40%", "Added caching that cut costs 40%"],
		["Helped reduce costs 40%", "Reduced costs 40%"],
		["Improved delivery speed 40%", "Improving delivery speed 40%"],
		[
			"Moved 214 services without an outage",
			"Moved 214 services from virtual machines without a customer-facing outage",
		],
		["Supported 160 journalists across the newsroom", "Supported 160 journalists"],
		["Supported 160 journalists", "Trained 160 journalists daily"],
		["Built 300 Linux servers using Ansible", "Automated the build of 300 Linux servers with Ansible"],
		["Led six engineers", "Led the platform group of 6 engineers"],
		["Led 25 engineers", "Managed twenty-five engineers"],
		["Led 14 engineers in March 2020", "Hired 14 engineers in Mar 2020"],
		["Handled backups on S3", "Ran backups on S3"],
		["Supported 38 cross-functional teams", "Coached 38 cross-functional teams"],
		["Cut the median release from 90 minutes to 12, and hired Sam", "Cut the median release from 90 minutes to 12"],
	])("backs %s from %s", (text, source) => expect(flags(text, source)).toEqual([]));

	it("backs every sentence of the document as it stands", () => {
		for (const sentence of RESUME) expect(unverifiedClaims(sentence, { entry: "", document })).toEqual([]);
	});
});

describe("figures that say something else", () => {
	it.each([
		// Another thing.
		["Led 6 designers", "Led 6 engineers"],
		["Led 6 senior designers", "Led 6 senior engineers and 40 product designers"],
		["Led 40 product teams", "Led 40 product team leads"],
		["Hired 5 C# engineers", "Hired 5 C++ engineers"],
		["Built 5 Node.js services", "Hired 5 Node.js engineers"],
		["Supported 38 cross-platform apps", "Supported 38 cross-functional teams"],
		["Made tests 40% faster", "Made builds 40% faster"],
		["5 years of Java", "5 years of Python"],
		["5 years experience with Go", "5 years experience with Java"],
		["Cut delays 40%", "Cut costs 40% and delays 10%"],
		["Cut teams 40%", "Cut costs 40% by moving 12 teams"],
		["Cut costs 40% for GCP", "Cut costs 40% for AWS; cut costs 10% for GCP"],
		["Grew marketing share 40%", "Grew market share 40%"],
		["Cut custom costs 40%", "Cut customer costs 40%"],
		["Peaked at 4,300 requests per minute", "Peaked at 4,300 requests per second"],
		["Peaked at 4,300 requests", "Peaked at 4,300 requests per second"],
		[
			"Cut release time from 90 minutes to 5",
			"Cut release time from 90 minutes to 12. Cut build time from 30 minutes to 5",
		],
		["Saved 40 dollars", "Trained 40 people"],
		["Cut 40% of costs and delays", "Cut 40% of costs"],
		["Supported more than 160 journalists", "Supported 160 journalists"],
		["Supported 40 teams", "Supported up to 40 teams"],
		["Built 4 systems", "Hired 4 systems engineers. Built tools"],
		["Supported 160 journalists", "Supported as many as 160 journalists"],
		["Supported >160 journalists", "Supported 160 journalists"],
		["Led twelve engineers", "Led 6 engineers"],
		["Doubled revenue", "Grew revenue"],
		["Cut costs by half", "Cut costs 10%"],
		// Another year, quarter or month.
		["Hired 3 engineers in March 2020", "Hired 3 engineers in May 2020 and led 40 designers in March 2021"],
		["Hired 3 engineers in late 2020", "Hired 3 engineers in early 2020"],
		["Hired 3 engineers in June", "Hired 3 engineers in May"],
		["Shipped billing in Q3", "Shipped search in Q3. Shipped billing in Q4"],
		["Led 40 people in 2023", "Led 40 people in 2020. Led 12 people in 2023"],
		["In 2023, supported 160 journalists", "Supported 160 journalists in 2020. Cut costs in 2023"],
		["Supported 160 journalists, in March 2023", "Supported 160 journalists in 2020. Cut costs in 2023"],
		["Cut costs 40% in 2023", "Cut costs 40% in 2020 and 10% in 2023"],
		["Moved 214 services in FY2023", "Moved 214 services in FY2021"],
		["Moved 214 services in Q3", "Moved 214 services in Q4"],
		// The other direction.
		["Raised costs 40%", "Cut costs 40%"],
		["Costs up 40%", "Costs down 40%"],
		["Raised costs 40%", "Cut costs 40% and raised revenue 10%"],
		["Cut the team to 14 engineers", "Grew the team to 14 engineers"],
		[
			"Raised the time to detect a failure from 11 minutes to 45 seconds",
			"Brought the time to detect a failure from 11 minutes to 45 seconds",
		],
		[
			"Brought the time to detect a failure from 45 seconds to 11 minutes",
			"Brought the time to detect a failure from 11 minutes to 45 seconds",
		],
		["Grew from 14 engineers to 6 engineers", "Grew from 6 engineers to 14 engineers"],
		["Cut costs to 40%", "Cut costs by 40%"],
		["Lost 40 customers", "Won 40 customers"],
		["Signed 40 customers", "Lost 40 customers. Signed deals"],
		["Hired 14 engineers", "Lost 14 engineers. Hired Sam"],
		["Fired 40 engineers", "Hired 40 engineers. Fired up caching"],
		["Opened 12 stores", "Closed 12 stores. Opened mail"],
		["Led 14 engineers", "Reduced the team by 14 engineers and led designers"],
		["Supported 160 journalists", "Did not support 160 journalists. Supported Sam"],
		["Cut the median release by 90 minutes", "Cut the median release from 90 minutes to 12"],
		["Grew the team by 14 engineers", "Grew the team to 14 engineers"],
		["Revenue fell 40%", "Revenue rose 40%"],
	])("warns on %s from %s", (text, source) => expect(flags(text, source)).not.toEqual([]));
});

describe("ways one figure can back a false claim", () => {
	const missed = (cases: [text: string, source: string][]) =>
		it.each(cases)("warns on %s from %s", (text, source) =>
			// Every word is somewhere in the resume, so only the figure can raise the warning.
			expect(flags(text, `${source}\n${text.replace(/[\d.,$%/]+/g, " ")}`, source)).not.toEqual([]),
		);

	describe("another amount, by its separators", () => {
		missed([
			["Steigerte den Umsatz um 15 Millionen mit dem Team", "Steigerte den Umsatz um 1,5 Millionen mit dem Team"],
			["Umsatz um 25% gesteigert und die Kosten gesenkt", "Umsatz um 2,5% gesteigert und die Kosten gesenkt"],
			["Umsatz um 1500 Millionen gesteigert mit dem Team", "Umsatz um 1,500 Millionen gesteigert mit dem Team"],
			["Augmenté les ventes de 500 euros dans le magasin", "Augmenté les ventes de 1 500 euros dans le magasin"],
			["Cut costs 25%", "Cut costs 2,5%"],
			["Costs changed 5%", "Costs changed -5%"],
		]);
		it.each([
			["Supported 4300 users", "Supported 4,300 users"],
			["Supported 1200000 users", "Supported 1,200,000 users"],
			["Supported 4 300 users", "Supported 4,300 users"],
		])("backs %s from %s", (text, source) => expect(flags(text, source)).toEqual([]));
	});

	describe("the other half of a joined statement", () => {
		missed([
			["Raised revenue 20% and cut costs", "Raised revenue and cut costs 20%"],
			["Increased revenue 20% while cutting costs", "Increased revenue while cutting costs 20%"],
			["Improved search 30% and reduced latency", "Improved search and reduced latency 30%"],
			["Saved services and moved $2M to Kubernetes", "Moved services to Kubernetes and saved $2M"],
			["Improved search 30% by reducing latency", "Improved search by reducing latency 30%"],
			["Cut costs 20% to raise revenue", "Cut costs to raise revenue 20%"],
			["Rebuilt search 30% reducing latency", "Rebuilt search reducing latency 30%"],
			["Built a platform 40% that cut costs", "Built a platform that cut costs 40%"],
			["Raised revenue 20% (cut costs)", "Raised revenue (cut costs 20%)"],
			["Improved search 30% with lower latency", "Improved search with 30% lower latency"],
			["Rebuilt 20% of billing resulting in fewer tickets", "Rebuilt billing resulting in 20% fewer tickets"],
			["Saved $3M", "Worked with 6 engineers who saved $3M"],
			["Won 3 accounts", "Lost 5 clients and 3 accounts"],
		]);
		it.each([
			["Cut costs 20% and moved to Kubernetes", "Moved to Kubernetes and cut costs 20%"],
			["Cut costs 20% by migrating to Kubernetes", "Migrated to Kubernetes, cutting costs 20%"],
			["Cut bugs 40% with tests", "Wrote tests that cut bugs 40%"],
			["Cut costs by 40% with autoscaling", "Reduced costs with autoscaling by 40%"],
			["Reduced load time (LCP) by 40%", "Cut load time (LCP) by 40%"],
			["Helped as many as 160 users", "Supported as many as 160 users"],
			["Led 6 engineers", "Led 6 engineers who built search"],
			["Reduced delays 10%", "Cut costs 40% and delays 10%"],
			["Moved 214 services in 2020", "In 2020, moved 214 services"],
			["Trained 5 people in 2020", "In 2020, moved 214 services and trained 5 people"],
			["Hired 12 engineers in 2021", "Hired 12 engineers between 2019 and 2021"],
		])("backs %s from %s", (text, source) => expect(flags(text, source)).toEqual([]));
	});

	describe("the whole a part was taken from", () => {
		missed([
			["Won 20 awards", "Won 3 of 20 awards"],
			["Won 20 awards", "Won 3 out of 20 awards"],
			["Won 20 awards", "Won three of the twenty awards"],
			["Reviewed 40 designs", "Reviewed 5 of the 40 designs"],
			["Fixed 30 bugs", "Fixed 9/30 bugs"],
			["Answered 12 questions", "Answered one of 12 questions"],
			["Migrated 3 regions", "Migrated 1 of 3 regions"],
			["Migrated 300 servers", "Migrated 40% of 300 servers"],
			["Migrated 300 servers", "Migrated half of our 300 servers"],
			["Reached 4 users", "Reached 1 in 4 users"],
			["Led 20 teams", "Ranked 3rd of 20 teams"],
			["Reviewed 40 designs", "Reviewed 5 designs from a set of 40 designs"],
			["Reviewed 40 designs", "Reviewed a subset of 40 designs"],
			["Reviewed 40 designs", "Reviewed 5 of the team's 40 designs"],
			["Hired 200 applicants", "Selected from 200 applicants"],
			["Saved $10M", "Saved $2M of $10M"],
			["Migrated 3 services", "Migrated all but 3 services"],
			["Gewann 20 Preise mit dem Team", "Gewann 3 von 20 Preise mit dem Team"],
		]);
		it("backs the part with its whole, and a group of a size", () => {
			expect(flags("Took 3 of 20 awards", "Won 3 of 20 awards. Took notes")).toHaveLength(1);
			expect(flags("Won 3 of the 20 awards", "Won 3 of 20 awards")).toEqual([]);
			expect(flags("Led 6 engineers", "Led a group of 6 engineers")).toEqual([]);
			expect(flags("Managed 12 engineers", "Spent 5 years of a career managing 12 engineers")).toEqual([]);
		});
	});

	describe("what didn't happen", () => {
		missed([
			["Passed 3 audits", "Failed 3 audits"],
			["Shipped 2 releases", "Missed 2 releases"],
			["Signed 5 vendors", "Rejected 5 vendors"],
			["Delivered 7 projects", "Cancelled 7 projects"],
			["Delivered 7 projects", "Abandoned 7 projects"],
			["Accepted 7 offers", "Declined 7 offers"],
			["Ran 40% of audits", "Failed 40% of audits"],
			["Hired 12 engineers", "Planned to hire 12 engineers"],
			["Hired 12 engineers", "Tried to hire 12 engineers"],
			["Hired 12 engineers", "Failed to hire 12 engineers"],
			["Trained 12 engineers", "Planned to hire and train 12 engineers"],
			["Trained 12 engineers", "Planned to recruit, hire and train 12 engineers"],
			["Trained 12 engineers", "Would have hired and trained 12 engineers"],
			["Shipped 4 designs", "Proposed 4 designs"],
			["Cut costs 30%", "Aimed to cut costs 30%"],
			["Grew 30%", "Targeted 30% growth"],
			["Grew 30%", "Expected to grow 30%"],
			["Grew 30%", "Set a goal of 30% growth"],
			["Saved $2M", "Could have saved $2M"],
			["Saved $2M", "Found changes that might have saved $2M"],
			["Closed 12 deals", "Almost closed 12 deals"],
			["Shipped 3 releases", "Has yet to ship 3 releases"],
			["Shipped 3 releases", "Considered shipping 3 releases"],
			["Shipped 3 releases", "Shipped 1 release instead of shipping 3 releases"],
			["Saved $2M", "Identified $2M in potential savings"],
			["Reached 99.9% uptime", "Goal: 99.9% uptime"],
			["Cut costs 30%", "Cut costs 30% below plan"],
			["Cut costs 30%", "Cut costs 30% if approved"],
			["Costs up 30%", "Costs of 30%"],
		]);
		it.each([
			["Ran 12 events", "Planned and ran 12 events"],
			["Shipped 12 releases", "Never missed a deadline and shipped 12 releases"],
			["Shipped 4 releases", "Removed legacy code and shipped 4 releases"],
			["Shipped releases 40% faster", "Trimmed the backlog and shipped releases 40% faster"],
			["Hired 12 engineers", "Planned to hire 20 people but hired 12 engineers"],
			["Shipped 12 releases", "Shipped 12 releases without downtime"],
			["Grew sales 30% with targeted campaigns", "Implemented targeted campaigns that grew sales 30%"],
			["Managed 40 clusters with Terraform", "Used Terraform to manage 40 clusters"],
			["Aimed for 30% growth", "Targeted 30% growth"],
			["Hired 12 engineers in May 2020", "Recruited 12 engineers in May 2020"],
		])("backs %s from %s", (text, source) => expect(flags(text, source)).toEqual([]));
	});
});

describe("figure rules over many inputs", () => {
	const NOUNS = ["engineers", "designers", "services", "customers", "teams", "releases", "servers", "journalists"];
	const VERBS = ["Supported", "Coached", "Handled", "Moved", "Ran", "Hired"];
	const amount = fc.integer({ min: 2, max: 1899 });
	const noun = fc.constantFrom(...NOUNS);
	const verb = fc.constantFrom(...VERBS);

	it("backs a counted thing whatever the verb, and warns when the number isn't in the document", () => {
		fc.assert(
			fc.property(amount, amount, noun, verb, verb, (count, other, thing, before, after) => {
				const source = `${document}\n${before} ${count} ${thing}`;
				expect(flags(`${after} ${count} ${thing}`, source, "")).toEqual([]);
				if (new RegExp(`\\b${other}\\b`).test(source.replaceAll(",", ""))) return;
				for (const text of [`${after} ${other} ${thing}`, `${after} costs ${other}%`, `Cut it by ${other} minutes`])
					expect(claimsNeedCheck(unverifiedClaims(text, { entry: source, document: source }))).toBe(true);
			}),
		);
	});

	it("warns when a figure moves to another noun, even one the same bullet counts", () => {
		fc.assert(
			fc.property(
				fc.uniqueArray(amount, { minLength: 2, maxLength: 2 }),
				fc.uniqueArray(noun, { minLength: 2, maxLength: 2 }),
				verb,
				fc.constantFrom(" and ", ", ", ". ", " for "),
				([first, second], [one, two], action, joint) => {
					const source = `${action} ${first} ${one}${joint}${second} ${two}`;
					expect(flags(source, source)).toEqual([]);
					expect(flags(`${action} ${first} ${two}`, source)).not.toEqual([]);
					expect(flags(`${action} ${second} ${one}`, source)).not.toEqual([]);
				},
			),
		);
	});

	it("warns when an amount moves to the other half of a joined statement", () => {
		const half = fc.record({ verb: fc.constantFrom("Cut", "Raised", "Improved", "Moved"), thing: noun });
		fc.assert(
			fc.property(
				fc.tuple(half, half).filter(([one, two]) => one.thing !== two.thing),
				fc.constantFrom(" and", " while", " but", " plus", " or", " as well as", " as", " –", " /", ",", ";", ", and"),
				fc.constantFrom("20%", "$2M", "14 days"),
				fc.boolean(),
				([one, two], joint, moved, first) => {
					const say = (inFirst: boolean) =>
						`${one.verb} ${one.thing}${inFirst ? ` ${moved}` : ""}${joint} ${two.verb.toLowerCase()} ${two.thing}${inFirst ? "" : ` ${moved}`}`;
					expect(flags(say(first), say(first))).toEqual([]);
					expect(flags(say(!first), say(first))).not.toEqual([]);
				},
			),
		);
	});

	it("warns when an amount moves to another subject, year or direction", () => {
		fc.assert(
			fc.property(
				fc.uniqueArray(fc.integer({ min: 1, max: 99 }), { minLength: 2, maxLength: 2 }),
				fc.uniqueArray(noun, { minLength: 2, maxLength: 2 }),
				fc.uniqueArray(fc.integer({ min: 2001, max: 2026 }), { minLength: 2, maxLength: 2 }),
				fc.constantFrom(" and ", ", ", ". ", "\n"),
				([a, b], [one, two], [year, later], joint) => {
					const source = `Cut ${one} costs ${a}% in ${year}${joint}cut ${two} costs ${b}% in ${later}`;
					expect(flags(`Reduced ${one} costs by ${a}% in ${year}`, source)).toEqual([]);
					for (const text of [
						`Cut ${two} costs ${a}% in ${year}`,
						`Cut ${one} costs ${a}% in ${later}`,
						`Raised ${one} costs ${a}% in ${year}`,
					])
						expect(flags(text, source)).not.toEqual([]);
				},
			),
		);
	});
});

describe("word forms", () => {
	it("takes another English form of a word as the same word when at least four letters are left", () => {
		expect(terms("Improve replacing deployed tests", "Improvements replace deployment tester")).toEqual([]);
		// "moved" would leave three letters.
		expect(terms("Moved", "Move")).toEqual(["Moved"]);
	});

	it("keeps names, short names and words with digits exact", () => {
		expect(terms("Deployed on Docker with SQLs", "Deployed on docking with SQL")).toEqual(["Docker"]);
		expect(terms("Used AWSed", "Used AWS")).toEqual(["AWSed"]);
		expect(terms("Runs on web3er", "Runs on web3")).toEqual(["web3er"]);
	});

	it.each([
		["Verlor 40 Kunden in 2020", "Gewann 40 Kunden in 2020\nVerlor Budget in 2021\nTeamleiter Vertrieb"],
		["Verloor 40 klanten in 2020", "Won 40 klanten in 2020\nVerloor budget in 2021\nLeiding van team"],
		["Persi 40 clienti nel 2020", "Acquisiti 40 clienti nel 2020\nPersi fondi nel 2021"],
	])("doesn't read a short text in another language as English: %s", (text, source) =>
		expect(flags(text, source)).not.toEqual([]),
	);

	it("stays quick on a long run of dates or joined figures", () => {
		const start = performance.now();
		for (const text of [
			"2020, ".repeat(4000),
			"40 teams and ".repeat(2000),
			...["a", "(", "with ", "5 of ", "not ", "- "].map((part) => part.repeat(20_000)),
		])
			unverifiedClaims(text, { entry: text, document: text });
		expect(performance.now() - start).toBeLessThan(5000);
	});

	it("compares other languages word for word, their figures too", () => {
		const german = "Betreute 160 Journalisten und leitete die Planer für das Team";
		expect(terms("Betreute die Planing und das Team", german)).toEqual(["Planing"]);
		expect(flags("Senkte das Team auf 160 Journalisten und Planer", german)).not.toEqual([]);
		expect(flags(german, german)).toEqual([]);
	});
});

it("needs the user's check for a figure, date or declared detail, never for a new word alone", () => {
	expect(claimsNeedCheck([])).toBe(false);
	expect(claimsNeedCheck([{ kind: "term", text: "broadly" }])).toBe(false);
	for (const kind of ["figure", "date", "skill"] as const)
		expect(
			claimsNeedCheck([
				{ kind: "term", text: "broadly" },
				{ kind, text: "x" },
			]),
		).toBe(true);
});
