import type { Reader } from "./pages";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { WebAccessError } from "../web-access/contracts";
import { findEmployerPage, onGeneralJobSite } from "./employer-page";

const web = vi.hoisted(() => ({ search: vi.fn(), read: vi.fn() }));
vi.mock("../applications/posting", () => ({ searchJobPostings: web.search, readPostingPage: web.read }));

const reader: Reader = { userId: "alice", connection: null, signal: new AbortController().signal };
const role = { role: "Senior Platform Engineer", company: "Harbor Labs" };
const hit = (url: string, title = "Senior Platform Engineer - Harbor Labs") => ({ url, title, description: "" });
const page = (values: object = {}, posting: object = {}) => ({
	text: "The employer's text",
	closesAt: null,
	page: { role: "Senior Platform Engineer", company: "Harbor Labs", location: "Lisbon", ...values },
	...posting,
});

beforeEach(() => {
	web.search.mockReset();
	web.read.mockReset();
	web.read.mockResolvedValue(page());
});

describe("onGeneralJobSite", () => {
	it.each([
		"https://www.linkedin.com/jobs/view/1",
		"https://de.indeed.com/viewjob?jk=1",
		"https://www.indeed.co.uk/viewjob?jk=1",
		"https://www.glassdoor.de/job-listing/1",
		"https://www.ziprecruiter.com/c/1",
		"https://www.dice.com/job-detail/1",
		"https://wellfound.com/jobs/1",
		"https://www.welcometothejungle.com/en/companies/harbor/jobs/1",
	])("knows %s", (url) => expect(onGeneralJobSite(url)).toBe(true));

	it.each([
		"https://jobs.ashbyhq.com/harbor/1",
		"https://notlinkedin.com/jobs/1",
		"https://linkedin.com.harbor.example/jobs/1",
		"https://harbor.example/jobs?from=linkedin.com",
		"not a link",
	])("takes %s for no such site", (url) => expect(onGeneralJobSite(url)).toBe(false));
});

describe("findEmployerPage", () => {
	it("searches once for the title and company, and takes the first open posting off the general sites", async () => {
		web.search.mockResolvedValue([
			hit("https://www.indeed.com/viewjob?jk=1"),
			hit("https://harbor.example/careers/closed"),
			hit("https://harbor.example/careers/1"),
			hit("https://harbor.example/careers/2"),
		]);
		web.read.mockImplementation(async (url: string) => (url.endsWith("closed") ? "closed" : page()));
		expect(await findEmployerPage(role, reader)).toMatchObject({
			url: "https://harbor.example/careers/1",
			posting: { text: "The employer's text" },
		});
		expect(web.search.mock.calls).toEqual([["Senior Platform Engineer Harbor Labs", { ...reader, anySite: true }]]);
		expect(web.read.mock.calls.map(([url]) => url)).toEqual([
			"https://harbor.example/careers/closed",
			"https://harbor.example/careers/1",
		]);
	});

	it.each([
		["another company", page({ company: "Quarry" })],
		["another job there", page({ role: "Account Manager" })],
		["a page without a text", page({}, { text: " " })],
		["a page that isn't one posting", "not-one"],
	])("passes over %s", async (_what, answer) => {
		web.search.mockResolvedValue([hit("https://harbor.example/careers/1")]);
		web.read.mockResolvedValue(answer);
		expect(await findEmployerPage(role, reader)).toBeNull();
	});

	it("finds nothing when web search fails, and doesn't search without a company", async () => {
		web.search.mockRejectedValue(new WebAccessError("unreachable"));
		expect(await findEmployerPage(role, reader)).toBeNull();
		expect(await findEmployerPage({ ...role, company: "" }, reader)).toBeNull();
		expect(web.search).toHaveBeenCalledTimes(1);
	});
});
