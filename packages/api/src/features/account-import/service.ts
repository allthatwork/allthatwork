import type { AccountImportResult } from "../../dto/account-import";
import type { accountImportDto } from "../../dto/account-import";
import type { IdKind, IdMaps } from "./remap";
import type { DbOrTx } from "@reactive-resume/db/client";
import type { AccountImportKind } from "@reactive-resume/utils/account-import";
import type { PgTable } from "drizzle-orm/pg-core";
import { and, count, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import z from "zod";
import { db } from "@reactive-resume/db/client";
import * as schema from "@reactive-resume/db/schema";
import { applicationsLayoutSchema } from "@reactive-resume/schema/applications/layout";
import { APPLICATION_VIEW_NAME_MAX, APPLICATION_VIEWS_MAX } from "@reactive-resume/schema/applications/views";
import { aiLimitsSchema, careerProfileDataSchema } from "@reactive-resume/schema/career";
import { coverLetterSchema } from "@reactive-resume/schema/cover-letter/data";
import { companyFieldsSchema, contactFieldsSchema, directoryKey } from "@reactive-resume/schema/directory";
import { contactNames } from "@reactive-resume/schema/directory-names";
import { resumeRulesSchema } from "@reactive-resume/schema/resume-rules";
import { yearMonthSchema } from "@reactive-resume/schema/resume/dates";
import { replaceUploadAddress, replaceUploadAddresses } from "@reactive-resume/utils/account-import";
import { accountBackupLimits, isAccountUploadKey } from "@reactive-resume/utils/account-zip";
import { noReplyDaysSchema, stalledDaysSchema } from "@reactive-resume/utils/reminders";
import { resumePagesSchema } from "@reactive-resume/utils/resume-pages";
import { generateId } from "@reactive-resume/utils/string";
import {
	MAX_APPLICATION_JOB_DESCRIPTION_CHARS,
	MAX_APPLICATION_SEARCH_NOTES_CHARS,
	MAX_APPLICATION_TARGETING_NOTES_CHARS,
} from "../../dto/application";
import { boardRow } from "../boards/service";
import { careerService, isLiveResume } from "../career/service";
import { sanitizeCoverLetterHtml } from "../cover-letters/html";
import { writeLetterVersion } from "../cover-letters/versions";
import { ensureCompany, linkApplicationDirectory } from "../directory/links";
import { lockUser } from "../documents/ownership";
import { parseWritableResumeData } from "../resume/resume-data-validation";
import { findFreeRandomSlug, findFreeSlug, SLUG_PATTERN } from "../resume/slugs";
import { writeVersion } from "../resume/version-history";
import { ROLE_SEARCH } from "../search/procedure";
import { buildPublicUrl, getStorageService, readStoredType, uploadFile } from "../storage/service";
import * as records from "./records";
import { flattenIds, mapIdList, remapIds } from "./remap";
import { importStages, stageFor } from "./stages";

type Input = z.infer<typeof accountImportDto.run.input>;
type AreaInput<A extends Input["area"]> = Extract<Input, { area: A }>;
type Reason = AccountImportResult["skipped"][number]["reason"];

// Inserts go in batches; a statement carries at most 65,535 parameters.
const BATCH = 200;

const chunks = <T>(list: readonly T[], size = BATCH) =>
	Array.from({ length: Math.ceil(list.length / size) }, (_, index) => list.slice(index * size, (index + 1) * size));

class Report {
	ids: IdMaps & { file?: Record<string, string> } = {};
	added: Partial<Record<AccountImportKind, number>> = {};
	skipped = new Map<`${AccountImportKind}:${Reason}`, number>();
	madePrivate = 0;
	shortened = new Map<string, number>();

	add(kind: AccountImportKind, amount = 1) {
		if (amount > 0) this.added[kind] = (this.added[kind] ?? 0) + amount;
	}

	skip(kind: AccountImportKind, reason: Reason, amount = 1) {
		if (amount > 0) this.skipped.set(`${kind}:${reason}`, (this.skipped.get(`${kind}:${reason}`) ?? 0) + amount);
	}

	shorten(kind: AccountImportKind, field: string, max: number) {
		const key = `${kind}:${field}:${max}`;
		this.shortened.set(key, (this.shortened.get(key) ?? 0) + 1);
	}

	map(kind: IdKind | "file", from: string, to: string) {
		(this.ids[kind] ??= {})[from] = to;
	}

	result(): AccountImportResult {
		return {
			ids: this.ids,
			added: this.added,
			skipped: [...this.skipped].map(([key, amount]) => {
				const [kind, reason] = key.split(":") as [AccountImportKind, Reason];
				return { kind, reason, count: amount };
			}),
			madePrivate: this.madePrivate,
			shortened: [...this.shortened].map(([key, count]) => {
				const [kind, field = "", max = "0"] = key.split(":");
				return { kind: kind as AccountImportKind, field, max: Number(max), count };
			}),
		};
	}
}

const CAPPED_APPLICATION_FIELDS = {
	jobDescription: MAX_APPLICATION_JOB_DESCRIPTION_CHARS,
	searchNotes: MAX_APPLICATION_SEARCH_NOTES_CHARS,
	targetingNotes: MAX_APPLICATION_TARGETING_NOTES_CHARS,
} as const;

function capApplicationText<T extends Record<keyof typeof CAPPED_APPLICATION_FIELDS, string | null>>(
	report: Report,
	application: T,
): T {
	const capped = { ...application };
	for (const [field, max] of Object.entries(CAPPED_APPLICATION_FIELDS) as Array<
		[keyof typeof CAPPED_APPLICATION_FIELDS, number]
	>) {
		const text = capped[field];
		if (text === null || text.length <= max) continue;
		capped[field] = text.slice(0, max) as T[typeof field];
		report.shorten("applications", field, max);
	}
	return capped;
}

function readAll<S extends z.ZodType>(report: Report, kind: AccountImportKind, schemaFor: S, list: readonly unknown[]) {
	const read: z.infer<S>[] = [];
	for (const item of list) {
		const parsed = schemaFor.safeParse(item);
		if (parsed.success) read.push(parsed.data);
		else report.skip(kind, "unreadable");
	}
	return read;
}

const OWNED = {
	company: { table: schema.company, id: schema.company.id, userId: schema.company.userId },
	contact: { table: schema.contact, id: schema.contact.id, userId: schema.contact.userId },
	resume: { table: schema.resume, id: schema.resume.id, userId: schema.resume.userId },
	letter: { table: schema.coverLetter, id: schema.coverLetter.id, userId: schema.coverLetter.userId },
	application: { table: schema.application, id: schema.application.id, userId: schema.application.userId },
	lane: { table: schema.applicationLane, id: schema.applicationLane.id, userId: schema.applicationLane.userId },
	fact: { table: schema.careerFact, id: schema.careerFact.id, userId: schema.careerFact.userId },
	story: { table: schema.careerStory, id: schema.careerStory.id, userId: schema.careerStory.userId },
	artifact: { table: schema.careerArtifact, id: schema.careerArtifact.id, userId: schema.careerArtifact.userId },
	schedule: { table: schema.careerSchedule, id: schema.careerSchedule.id, userId: schema.careerSchedule.userId },
	thread: { table: schema.agentThread, id: schema.agentThread.id, userId: schema.agentThread.userId },
	resumeVersion: { table: schema.resumeVersion, id: schema.resumeVersion.id, userId: schema.resumeVersion.userId },
	letterVersion: {
		table: schema.coverLetterVersion,
		id: schema.coverLetterVersion.id,
		userId: schema.coverLetterVersion.userId,
	},
} as const;

async function verifiedIds(client: DbOrTx, userId: string, ids: IdMaps, kinds: readonly IdKind[]) {
	const verified: IdMaps = {};
	for (const kind of kinds) {
		const entries = Object.entries(ids[kind] ?? {});
		if (entries.length === 0) continue;
		const owned = new Set<string>();
		const { table, id, userId: owner } = OWNED[kind];
		const candidates = entries.map(([, to]) => to);
		for (const part of chunks(candidates, 5000)) {
			const rows = await client
				.select({ id })
				.from(table as PgTable)
				.where(and(eq(owner, userId), inArray(id, part)));
			for (const row of rows) owned.add(row.id);
		}
		verified[kind] = Object.fromEntries(entries.filter(([, to]) => owned.has(to)));
	}
	return verified;
}

function defined<T extends Record<string, unknown>>(value: T) {
	return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as {
		[K in keyof T]: Exclude<T[K], undefined>;
	};
}

async function readResumeData(data: unknown) {
	const { parseReactiveResumeJSON } = await import("@reactive-resume/import/reactive-resume-json");
	const parsed = parseReactiveResumeJSON(JSON.stringify(data));
	const { convertLegacyStylesheet, needsLegacyStyleConversion } = await import("@reactive-resume/pdf/semantic-legacy");
	if (needsLegacyStyleConversion(parsed.metadata)) parsed.metadata.stylesheet = convertLegacyStylesheet(parsed);
	return parseWritableResumeData(parsed);
}

/** Stores the archive's files as new ones of this account. A file that can't be stored is counted, never fatal. */
async function importFiles(userId: string, input: AreaInput<"files">) {
	const report = new Report();
	for (const { key, base64 } of input.files) {
		const data = new Uint8Array(Buffer.from(base64, "base64"));
		const contentType = data.byteLength > accountBackupLimits.fileBytes ? null : await readStoredType(data);
		const stored =
			contentType &&
			(await uploadFile({ userId, data, contentType }).catch((error: unknown) => {
				console.error("Failed to store an imported file:", error);
				return null;
			}));
		if (stored) {
			report.map("file", key, stored.key);
			report.add("files");
		} else report.skip("files", "unreadable");
	}
	return report.result();
}

/** Where an uploaded file's address leads after the import: to this account's new copy, or nowhere. */
function importedFiles(userId: string, ids: { file?: Record<string, string> | undefined }) {
	const files = new Map(Object.entries(ids.file ?? {}).filter(([, to]) => isAccountUploadKey(to, userId)));
	return (key: string) => {
		const stored = files.get(key);
		return stored ? buildPublicUrl(stored) : "";
	};
}

/** A letter's formatted parts, cleaned, with the addresses of its picture and links. Cleaned first, so none stays encoded. */
function readLetterParts(
	letter: Pick<z.infer<typeof records.letterRecord>, "style" | "recipient" | "content">,
	addressOf: ReturnType<typeof importedFiles>,
) {
	return replaceUploadAddresses(
		{
			style: letter.style,
			recipient: sanitizeCoverLetterHtml(letter.recipient),
			content: sanitizeCoverLetterHtml(letter.content),
		},
		addressOf,
	);
}

async function importDocuments(userId: string, input: AreaInput<"documents">) {
	const report = new Report();
	const addressOf = importedFiles(userId, input.ids);
	const resumes = readAll(report, "resumes", records.resumeRecord, input.resumes);
	const letters = readAll(report, "letters", records.letterRecord, input.letters);
	const prepared: Array<{ resume: (typeof resumes)[number]; data: Awaited<ReturnType<typeof readResumeData>> }> = [];
	for (const resume of resumes) {
		try {
			prepared.push({ resume, data: replaceUploadAddresses(await readResumeData(resume.data), addressOf) });
		} catch {
			report.skip("resumes", "unreadable");
		}
	}

	let removed: string[] = [];
	await db.transaction(async (tx) => {
		await lockUser(tx, userId);
		if (input.mode === "replace") {
			removed = (
				await tx.delete(schema.resume).where(eq(schema.resume.userId, userId)).returning({ id: schema.resume.id })
			).map((row) => row.id);
			await tx.delete(schema.coverLetter).where(eq(schema.coverLetter.userId, userId));
		}

		for (const { resume, data } of prepared) {
			const id = generateId();
			const chosen = resume.slugChosen && SLUG_PATTERN.test(resume.slug);
			const slug = chosen ? await findFreeSlug(tx, userId, resume.slug) : await findFreeRandomSlug(tx, userId);
			const name = resume.name || data.basics.name.trim().slice(0, 100) || "Imported resume";
			await tx.insert(schema.resume).values(
				defined({
					id,
					userId,
					name,
					slug,
					slugChosen: chosen,
					tags: resume.tags,
					resumePages: resume.resumePages ?? null,
					isPublic: false,
					showDownloadButtons: resume.showDownloadButtons,
					allowWordDownload: resume.allowWordDownload,
					hideContactDetails: resume.hideContactDetails,
					isLocked: resume.isLocked,
					trashedAt: resume.trashedAt,
					archivedAt: resume.archivedAt,
					autoName: resume.autoName,
					// Another address than the exported one no longer follows the name.
					autoSlug: resume.autoSlug && slug === resume.slug,
					data,
					createdAt: resume.createdAt,
					updatedAt: resume.updatedAt,
					editedAt: resume.editedAt,
				}),
			);
			await writeVersion(tx, { resumeId: id, userId, data, aiOperationIds: [], kind: "import" });
			if (resume.isPublic) report.madePrivate++;
			report.map("resume", resume.id, id);
			report.add("resumes");
		}

		const resumeIds = flattenIds({ resume: report.ids.resume ?? {} });
		for (const letter of letters) {
			const sourceResumeId = letter.sourceResumeId ? (resumeIds.get(letter.sourceResumeId) ?? null) : null;
			const [row] = await tx
				.insert(schema.coverLetter)
				.values(
					defined({
						userId,
						name: letter.name,
						...readLetterParts(letter, addressOf),
						greeting: letter.greeting,
						signOff: letter.signOff,
						layout: letter.layout,
						recipientName: letter.recipientName,
						recipientCompany: letter.recipientCompany,
						letterDate: letter.letterDate,
						sourceResumeId,
						sourceApplicationId: null,
						senderLinked: sourceResumeId ? letter.senderLinked : false,
						designLinked: sourceResumeId ? letter.designLinked : false,
						tags: letter.tags,
						isLocked: letter.isLocked,
						trashedAt: letter.trashedAt,
						archivedAt: letter.archivedAt,
						createdAt: letter.createdAt,
						updatedAt: letter.updatedAt,
					}),
				)
				.returning();
			if (!row) continue;
			await writeLetterVersion(tx, { letter: coverLetterSchema.parse(row), userId, kind: "created" });
			report.map("letter", letter.id, row.id);
			report.add("letters");
		}
	});

	if (removed.length > 0) {
		const storage = getStorageService();
		await Promise.allSettled(
			removed.flatMap((id) => [
				storage.delete(`uploads/${userId}/screenshots/${id}`),
				storage.delete(`uploads/${userId}/pdfs/${id}`),
			]),
		);
	}
	return report.result();
}

/** A past position's date: a year or a year and month. Older exports carry a full day, kept as its year and month. */
const employmentDate = z
	.union([yearMonthSchema, z.iso.date().transform((value) => value.slice(0, 7))])
	.nullable()
	.default(null);

async function importDirectory(userId: string, input: AreaInput<"directory">) {
	const report = new Report();
	const idFields = {
		id: z.string().min(1),
		createdAt: z.coerce.date().optional(),
		updatedAt: z.coerce.date().optional(),
	};
	const companies = readAll(
		report,
		"companies",
		companyFieldsSchema.extend({
			...idFields,
			// Not editable, so not a company field; an export from before it carries none.
			careersUrl: z
				.url({ protocol: /^https?$/ })
				.max(2048)
				.nullable()
				.default(null)
				.catch(null),
		}),
		input.companies,
	);
	const contacts = readAll(report, "contacts", contactFieldsSchema.extend(idFields), input.contacts);
	await db.transaction(async (tx) => {
		await lockUser(tx, userId);
		if (input.mode === "replace") {
			const applications = await tx
				.select()
				.from(schema.application)
				.where(eq(schema.application.userId, userId))
				.orderBy(schema.application.id)
				.for("update");
			for (const row of applications)
				await tx
					.update(schema.application)
					.set({
						contacts: [],
						activity: row.activity.map((entry) =>
							entry.type === "interview" ? { ...entry, participants: [] } : entry,
						),
					})
					.where(eq(schema.application.id, row.id));
			await tx.delete(schema.contact).where(eq(schema.contact.userId, userId));
			await tx.delete(schema.company).where(eq(schema.company.userId, userId));
		}
		const own = new Set<string>();
		for (const { id: oldId, ...fields } of companies) {
			const [existing] = await tx
				.select()
				.from(schema.company)
				.where(and(eq(schema.company.userId, userId), eq(schema.company.normalizedKey, directoryKey(fields.name))));
			const row = existing ?? (await ensureCompany(tx, userId, fields.name));
			if (!existing) {
				await tx.update(schema.company).set(defined(fields)).where(eq(schema.company.id, row.id));
				report.add("companies");
			} else {
				report.skip("companies", "exists");
				own.add(row.id);
			}
			report.map("company", oldId, row.id);
		}
		const companyIds = flattenIds({ company: report.ids.company });
		for (const { id: oldId, companyId, name, firstName, lastName, ...fields } of contacts) {
			// An export from before first and last name carries only the name, which becomes the first name.
			const parts = contactNames({ name, firstName, lastName });
			const names = parts?.name ? parts : name?.trim() ? contactNames({ name }) : null;
			if (!names?.name || names.name.length > 200) {
				report.skip("contacts", "unreadable");
				continue;
			}
			const [row] = await tx
				.insert(schema.contact)
				.values(
					defined({
						...fields,
						...names,
						userId,
						companyId: companyId ? (companyIds.get(companyId) ?? null) : null,
						normalizedKey: directoryKey(names.name),
					}),
				)
				.returning();
			if (!row) continue;
			report.map("contact", oldId, row.id);
			report.add("contacts");
		}
		const contactIds = flattenIds({ contact: report.ids.contact });
		const employment = readAll(
			report,
			"employment",
			z.object({
				contactId: z.string(),
				companyId: z.string().nullable().optional(),
				companyName: z.string().max(300),
				position: z.string().max(300).default(""),
				startedOn: employmentDate,
				endedOn: employmentDate,
			}),
			input.employment,
		);
		for (const { contactId, companyId, ...fields } of employment) {
			const mapped = contactIds.get(contactId);
			if (!mapped) {
				report.skip("employment", "unlinked");
				continue;
			}
			await tx.insert(schema.contactEmployment).values({
				...fields,
				userId,
				contactId: mapped,
				companyId: companyId ? (companyIds.get(companyId) ?? null) : null,
			});
			report.add("employment");
		}
		const notes = readAll(
			report,
			"contactNotes",
			z.object({ contactId: z.string(), text: z.string().trim().min(1).max(20_000), at: z.coerce.date() }),
			input.notes,
		);
		for (const { contactId, ...fields } of notes) {
			const mapped = contactIds.get(contactId);
			if (!mapped) {
				report.skip("contactNotes", "unlinked");
				continue;
			}
			await tx.insert(schema.contactNote).values({ ...fields, userId, contactId: mapped });
			report.add("contactNotes");
		}
		// Board rows are shared by every account, so they're written in one order: two imports can't block each other.
		const boards = readAll(report, "boards", records.boardRecord, input.boards).toSorted(
			(a, b) => a.ats.localeCompare(b.ats) || a.slug.localeCompare(b.slug) || a.region.localeCompare(b.region),
		);
		for (const { companyId, source, confirmedAt, ...ref } of boards) {
			const mapped = companyIds.get(companyId);
			if (!mapped) {
				report.skip("boards", "unlinked");
				continue;
			}
			// Only stored, never read here: the next board check does that.
			const board = await boardRow(ref, tx);
			const added = await tx
				.insert(schema.companyBoard)
				.values({ userId, companyId: mapped, boardId: board.id, source, confirmedAt })
				.onConflictDoNothing()
				.returning({ id: schema.companyBoard.id });
			if (added.length === 0) {
				report.skip("boards", "exists");
				continue;
			}
			report.add("boards");
			// Watching a board replaces the jobs link the account saved while it had none, as in the app.
			if (own.has(mapped))
				await tx.update(schema.company).set({ careersUrl: null }).where(eq(schema.company.id, mapped));
		}
	});
	return report.result();
}

export function freeViewName(name: string, taken: ReadonlySet<string>): string {
	if (!taken.has(name.toLocaleLowerCase())) return name;
	for (let n = 2; ; n++) {
		const suffix = ` (${n})`;
		const candidate = `${name.slice(0, APPLICATION_VIEW_NAME_MAX - suffix.length).trimEnd()}${suffix}`;
		if (!taken.has(candidate.toLocaleLowerCase())) return candidate;
	}
}

async function importApplicationViews(
	tx: DbOrTx,
	userId: string,
	views: z.infer<typeof records.applicationViewRecord>[],
	report: Report,
) {
	if (views.length === 0) return;
	const existing = await tx
		.select({
			name: schema.applicationView.name,
			position: schema.applicationView.position,
			isDefault: schema.applicationView.isDefault,
		})
		.from(schema.applicationView)
		.where(eq(schema.applicationView.userId, userId));
	const taken = new Set(existing.map((view) => view.name.toLocaleLowerCase()));
	let hasDefault = existing.some((view) => view.isDefault);
	let position = existing.reduce((last, view) => Math.max(last, view.position), -1) + 1;
	const room = Math.max(0, APPLICATION_VIEWS_MAX - existing.length);

	const rows = views.slice(0, room).map((view) => {
		const name = freeViewName(view.name, taken);
		taken.add(name.toLocaleLowerCase());
		const isDefault = view.isDefault && !hasDefault;
		if (isDefault) hasDefault = true;
		return defined({
			userId,
			name,
			filters: view.filters,
			layout: view.layout,
			isDefault,
			position: position++,
			createdAt: view.createdAt,
			updatedAt: view.updatedAt,
		});
	});
	if (rows.length > 0) await tx.insert(schema.applicationView).values(rows);
	report.add("views", rows.length);
	report.skip("views", "limit", views.length - rows.length);
}

async function importApplications(userId: string, input: AreaInput<"applications">) {
	const report = new Report();
	const applications = readAll(report, "applications", records.applicationRecord, input.applications);
	const stages = readAll(report, "stages", records.stageRecord, input.stages);
	const workspaces = readAll(report, "workspaces", records.workspaceRecord, input.workspaces);
	const letterLinks = readAll(report, "letterLinks", records.letterLink, input.letterLinks);
	const resumeLinks = readAll(report, "resumeLinks", records.resumeLink, input.resumeLinks);
	const views = readAll(report, "views", records.applicationViewRecord, input.views);
	const addressOf = importedFiles(userId, input.ids);
	// A file that didn't come in leaves neither its address nor its name.
	const file = (address: string | null, name: string | null) => {
		const url = address && replaceUploadAddress(address, addressOf);
		return url === "" ? [null, null] : [url, name];
	};

	await db.transaction(async (tx) => {
		await lockUser(tx, userId);
		if (input.mode === "replace") {
			await tx.delete(schema.application).where(eq(schema.application.userId, userId));
			await tx.delete(schema.applicationView).where(eq(schema.applicationView.userId, userId));
		}
		const plan = await importStages(tx, userId, stages, input.mode);
		for (const [from, to] of plan.ids) report.map("lane", from, to);
		report.add("stages", plan.added);
		report.skip("stages", "exists", plan.exists);
		report.skip("stages", "limit", plan.limited);
		await importApplicationViews(tx, userId, views, report);

		const verified = await verifiedIds(tx, userId, input.ids, ["resume", "letter", "company", "contact"]);
		const known = flattenIds(verified);
		const rows = applications.map((record) => {
			const {
				id: oldId,
				resumeId,
				coverLetterId,
				companyId,
				laneId,
				...application
			} = capApplicationText(report, record);
			const id = generateId();
			report.map("application", oldId, id);
			const [resumeFileUrl, resumeFileName] = file(application.resumeFileUrl, application.resumeFileName);
			const [coverLetterUrl, coverLetterName] = file(application.coverLetterUrl, application.coverLetterName);
			const [postingFileUrl, postingFileName] = file(application.postingFileUrl, application.postingFileName);
			return defined({
				...application,
				resumeFileUrl,
				resumeFileName,
				coverLetterUrl,
				coverLetterName,
				postingFileUrl,
				postingFileName,
				companyId: companyId ? (known.get(companyId) ?? null) : null,
				laneId: stageFor(plan.lanes, plan.ids.get(laneId ?? ""), application),
				contacts: application.contacts?.map(({ contactId, ...link }) => ({
					...link,
					...(contactId && known.has(contactId) ? { contactId: known.get(contactId) } : {}),
				})),
				activity: application.activity?.map((entry) => {
					// A move to a stage that didn't come in keeps its name and status, and counts by its status.
					if (entry.type === "stage") return { ...entry, laneId: plan.ids.get(entry.laneId ?? "") };
					if (entry.type !== "interview") return entry;
					return {
						...entry,
						participants: entry.participants.map(({ contactId, ...link }) => ({
							...link,
							...(contactId && known.has(contactId) ? { contactId: known.get(contactId) } : {}),
						})),
					};
				}),
				id,
				userId,
				resumeId: resumeId ? (known.get(resumeId) ?? null) : null,
				coverLetterId: coverLetterId ? (known.get(coverLetterId) ?? null) : null,
				sentResumeVersionId: null,
				sentCoverLetterVersionId: null,
			});
		});
		for (const part of chunks(rows)) {
			const inserted = await tx.insert(schema.application).values(part).returning();
			for (const row of inserted) if (!row.trashedAt) await linkApplicationDirectory(tx, row);
		}
		report.add("applications", rows.length);

		const applicationIds = flattenIds({ application: report.ids.application ?? {} });
		const workspaceRows = workspaces.flatMap((workspace) => {
			const applicationId = applicationIds.get(workspace.applicationId);
			if (!applicationId) {
				report.skip("workspaces", "unlinked");
				return [];
			}
			return [defined({ applicationId, userId, data: workspace.data, updatedAt: workspace.updatedAt })];
		});
		for (const part of chunks(workspaceRows)) await tx.insert(schema.careerWorkspace).values(part);
		report.add("workspaces", workspaceRows.length);

		for (const link of letterLinks) {
			const letterId = known.get(link.letterId);
			const applicationId = applicationIds.get(link.applicationId);
			if (!letterId || !applicationId) continue;
			await tx
				.update(schema.coverLetter)
				.set({ sourceApplicationId: applicationId })
				.where(and(eq(schema.coverLetter.id, letterId), eq(schema.coverLetter.userId, userId)));
		}

		const resumeIds = flattenIds({ resume: verified.resume });
		for (const link of resumeLinks) {
			const resumeId = resumeIds.get(link.resumeId);
			const applicationId = applicationIds.get(link.applicationId);
			if (!resumeId || !applicationId) continue;
			await tx
				.update(schema.resume)
				// The link isn't an edit: keep the imported date, which `$onUpdate` would replace.
				.set({ applicationId, updatedAt: sql`${schema.resume.updatedAt}` })
				.where(and(eq(schema.resume.id, resumeId), eq(schema.resume.userId, userId)));
		}
	});
	return report.result();
}

/**
 * One batch of the version history, for documents that came in with the same import. Rows are inserted as they were,
 * past `writeVersion`, whose cleanup would run after each one; autosaves past their 90 days go at the next edit.
 */
async function importVersions(userId: string, input: AreaInput<"versions">) {
	const report = new Report();
	const addressOf = importedFiles(userId, input.ids);
	const letterVersions = readAll(report, "letterVersions", records.letterVersionRecord, input.letterVersions);
	const resumeVersions: Array<
		Omit<z.infer<typeof records.resumeVersionRecord>, "data"> & { data: Awaited<ReturnType<typeof readResumeData>> }
	> = [];
	for (const version of readAll(report, "resumeVersions", records.resumeVersionRecord, input.resumeVersions)) {
		try {
			resumeVersions.push({
				...version,
				data: replaceUploadAddresses(await readResumeData(version.data), addressOf),
			});
		} catch {
			report.skip("resumeVersions", "unreadable");
		}
	}

	await db.transaction(async (tx) => {
		await lockUser(tx, userId);
		const verified = await verifiedIds(tx, userId, input.ids, [
			"resume",
			"letter",
			"application",
			"resumeVersion",
			"letterVersion",
		]);
		const resumeIds = flattenIds({ resume: verified.resume });
		const letterIds = flattenIds({ letter: verified.letter });
		const applicationIds = flattenIds({ application: verified.application });

		/** Inserts the rows and answers old id → new id, for these and the earlier batches' versions. */
		const save = async <Row extends { id: string }>(
			kind: "resumeVersion" | "letterVersion",
			rows: Array<{ oldId: string; row: Row }>,
			insert: (rows: Row[]) => PromiseLike<Array<{ id: string }>>,
		) => {
			const saved = flattenIds({ [kind]: verified[kind] });
			const seen = new Set(saved.keys());
			const fresh = rows.filter(({ oldId }) => !seen.has(oldId) && seen.add(oldId));
			let added = 0;
			for (const part of chunks(fresh)) {
				const inserted = new Set((await insert(part.map(({ row }) => row))).map((row) => row.id));
				for (const { oldId, row } of part) {
					if (!inserted.has(row.id)) continue;
					saved.set(oldId, row.id);
					report.map(kind, oldId, row.id);
				}
				added += inserted.size;
			}
			report.add(`${kind}s`, added);
			report.skip(`${kind}s`, "exists", rows.length - added);
			return saved;
		};

		// An editing session has one autosave per document, so a second one in the zip stays out instead of failing.
		const resumeVersionIds = await save(
			"resumeVersion",
			resumeVersions.flatMap(({ id: oldId, resumeId: oldResumeId, ...version }) => {
				const resumeId = resumeIds.get(oldResumeId);
				if (!resumeId) report.skip("resumeVersions", "unlinked");
				return resumeId ? [{ oldId, row: defined({ ...version, id: generateId(), userId, resumeId }) }] : [];
			}),
			(rows) =>
				tx.insert(schema.resumeVersion).values(rows).onConflictDoNothing().returning({ id: schema.resumeVersion.id }),
		);
		const letterVersionIds = await save(
			"letterVersion",
			letterVersions.flatMap(({ id: oldId, coverLetterId: oldLetterId, data, ...version }) => {
				const coverLetterId = letterIds.get(oldLetterId);
				if (!coverLetterId) {
					report.skip("letterVersions", "unlinked");
					return [];
				}
				const content = { ...data, ...readLetterParts(data, addressOf), aiOperationIds: [] };
				return [{ oldId, row: defined({ ...version, id: generateId(), userId, coverLetterId, data: content }) }];
			}),
			(rows) =>
				tx
					.insert(schema.coverLetterVersion)
					.values(rows)
					.onConflictDoNothing()
					.returning({ id: schema.coverLetterVersion.id }),
		);

		for (const link of input.sentLinks) {
			const applicationId = applicationIds.get(link.applicationId);
			const sent = defined({
				sentResumeVersionId: resumeVersionIds.get(link.resumeVersionId ?? ""),
				sentCoverLetterVersionId: letterVersionIds.get(link.coverLetterVersionId ?? ""),
			});
			if (!applicationId || Object.keys(sent).length === 0) continue;
			await tx
				.update(schema.application)
				// The link isn't an edit: keep the imported date, which `$onUpdate` would replace.
				.set({ ...sent, updatedAt: sql`${schema.application.updatedAt}` })
				.where(and(eq(schema.application.id, applicationId), eq(schema.application.userId, userId)));
		}
	});
	return report.result();
}

async function importKnowledge(userId: string, input: AreaInput<"knowledge">) {
	const report = new Report();
	const facts = readAll(report, "facts", records.factRecord, input.facts);
	const groups = readAll(report, "groups", records.factGroupRecord, input.groups);
	const overrides = readAll(report, "overrides", records.factOverrideRecord, input.overrides);
	const stories = readAll(report, "stories", records.storyRecord, input.stories);
	const artifacts = readAll(report, "artifacts", records.artifactRecord, input.artifacts);

	await db.transaction(async (tx) => {
		await lockUser(tx, userId);
		if (input.mode === "replace") {
			for (const table of [
				schema.careerArtifact,
				schema.careerStory,
				schema.careerFactOverride,
				schema.careerFactGroup,
				schema.careerFact,
				schema.careerReview,
			]) {
				await tx.delete(table).where(eq(table.userId, userId));
			}
		}

		const verified = await verifiedIds(tx, userId, input.ids, [
			"resume",
			"letter",
			"application",
			"lane",
			"contact",
			"resumeVersion",
			"letterVersion",
		]);
		const applications = flattenIds({ application: verified.application ?? {} });
		// A fact keeps the document or sent version it came from: switched off, it keeps that one from the coach.
		const sources = new Map([
			["resume", flattenIds({ resume: verified.resume })],
			["letter", flattenIds({ letter: verified.letter })],
			["resume-version", flattenIds({ resumeVersion: verified.resumeVersion })],
			["letter-version", flattenIds({ letterVersion: verified.letterVersion })],
		]);
		const scope = (kind: AccountImportKind, applicationId: string | null) => {
			if (!applicationId) return null;
			const mapped = applications.get(applicationId);
			if (!mapped) report.skip(kind, "unlinked");
			return mapped;
		};

		const factRows = facts.flatMap(({ id: oldId, applicationId, source, ...fact }) => {
			const scoped = scope("facts", applicationId);
			if (scoped === undefined) return [];
			const sourceId = sources.get(source.kind)?.get(source.id);
			return [
				{
					oldId,
					row: defined({
						...fact,
						id: generateId(),
						userId,
						applicationId: scoped,
						source: sourceId ? { ...source, id: sourceId } : source,
					}),
				},
			];
		});
		for (const part of chunks(factRows)) {
			const inserted = new Set(
				(
					await tx
						.insert(schema.careerFact)
						.values(part.map(({ row }) => row))
						.onConflictDoNothing()
						.returning({ id: schema.careerFact.id })
				).map((row) => row.id),
			);
			const existing = part.filter(({ row }) => !inserted.has(row.id));
			const bySourceKey = new Map<string, string>();
			if (existing.length > 0) {
				const rows = await tx
					.select({ id: schema.careerFact.id, sourceKey: schema.careerFact.sourceKey })
					.from(schema.careerFact)
					.where(
						and(
							eq(schema.careerFact.userId, userId),
							inArray(
								schema.careerFact.sourceKey,
								existing.map(({ row }) => row.sourceKey),
							),
						),
					);
				for (const row of rows) bySourceKey.set(row.sourceKey, row.id);
			}
			for (const { oldId, row } of part) {
				const id = inserted.has(row.id) ? row.id : bySourceKey.get(row.sourceKey);
				if (id) report.map("fact", oldId, id);
			}
			report.add("facts", inserted.size);
			report.skip("facts", "exists", part.length - inserted.size);
		}

		for (const part of chunks(groups)) {
			const added = await tx
				.insert(schema.careerFactGroup)
				.values(part.map((group) => defined({ ...group, userId })))
				.onConflictDoNothing()
				.returning({ group: schema.careerFactGroup.group });
			report.add("groups", added.length);
			report.skip("groups", "exists", part.length - added.length);
		}

		const factIds = flattenIds({ fact: report.ids.fact ?? {} });
		const overrideRows = overrides.flatMap((override) => {
			const applicationId = applications.get(override.applicationId);
			const factId = override.factId ? factIds.get(override.factId) : null;
			if (!applicationId || factId === undefined || (factId === null) === (override.group === null)) {
				report.skip("overrides", "unlinked");
				return [];
			}
			return [
				defined({
					userId,
					applicationId,
					factId,
					group: factId ? null : override.group,
					mode: override.mode,
					createdAt: override.createdAt,
				}),
			];
		});
		for (const part of chunks(overrideRows)) {
			const added = await tx.insert(schema.careerFactOverride).values(part).onConflictDoNothing().returning({
				id: schema.careerFactOverride.id,
			});
			report.add("overrides", added.length);
			report.skip("overrides", "exists", part.length - added.length);
		}

		const storyRows = stories.flatMap(({ id: oldId, applicationId, data, ...story }) => {
			const scoped = scope("stories", applicationId);
			if (scoped === undefined) return [];
			const id = generateId();
			report.map("story", oldId, id);
			return [
				defined({
					...story,
					id,
					userId,
					applicationId: scoped,
					data: { ...data, applicationId: scoped, factIds: mapIdList(data.factIds, factIds) },
				}),
			];
		});
		for (const part of chunks(storyRows)) await tx.insert(schema.careerStory).values(part);
		report.add("stories", storyRows.length);

		const scopedArtifacts = artifacts.flatMap(({ id: oldId, applicationId, ...artifact }) => {
			const scoped = scope("artifacts", applicationId);
			if (scoped === undefined) return [];
			const id = generateId();
			report.map("artifact", oldId, id);
			return [{ ...artifact, id, applicationId: scoped }];
		});
		const linked = flattenIds({ fact: report.ids.fact, story: report.ids.story });
		// An applied reply also names the stages it moved between and the offer it saved, which Undo looks up. A reach-out
		// names its contact.
		const inData = new Map([
			...linked,
			...flattenIds({ lane: verified.lane, contact: verified.contact, artifact: report.ids.artifact }),
		]);
		const artifactRows = scopedArtifacts.map(({ data, evidence, ...artifact }) =>
			defined({
				...artifact,
				userId,
				data: remapIds(data, inData),
				evidence: { factIds: mapIdList(evidence.factIds, linked), storyIds: mapIdList(evidence.storyIds, linked) },
				jobId: null,
			}),
		);
		for (const part of chunks(artifactRows)) await tx.insert(schema.careerArtifact).values(part);
		report.add("artifacts", artifactRows.length);

		const newApplications = [...applications.values()];
		if (newApplications.length > 0 && (factIds.size > 0 || artifactRows.length > 0)) {
			const all = flattenIds({ ...report.ids });
			const rows = await tx
				.select()
				.from(schema.careerWorkspace)
				.where(
					and(
						eq(schema.careerWorkspace.userId, userId),
						inArray(schema.careerWorkspace.applicationId, newApplications),
					),
				);
			for (const row of rows) {
				await tx
					.update(schema.careerWorkspace)
					.set({ data: remapIds(row.data, all) })
					.where(eq(schema.careerWorkspace.applicationId, row.applicationId));
			}
		}
	});
	return report.result();
}

async function importJobSearch(userId: string, input: AreaInput<"jobSearch">) {
	const report = new Report();
	const opportunities = readAll(report, "opportunities", records.opportunityRecord, input.opportunities);
	const schedules = readAll(report, "schedules", records.scheduleRecord, input.schedules);

	await db.transaction(async (tx) => {
		await lockUser(tx, userId);
		if (input.mode === "replace") {
			await tx.delete(schema.careerOpportunity).where(eq(schema.careerOpportunity.userId, userId));
			await tx.delete(schema.careerSchedule).where(eq(schema.careerSchedule.userId, userId));
		}
		const applications = flattenIds(await verifiedIds(tx, userId, input.ids, ["application"]));

		for (const part of chunks(opportunities)) {
			const added = await tx
				.insert(schema.careerOpportunity)
				.values(
					part.map(({ trackedApplicationId, ...opportunity }) =>
						defined({
							...opportunity,
							userId,
							trackedApplicationId: trackedApplicationId ? (applications.get(trackedApplicationId) ?? null) : null,
						}),
					),
				)
				.onConflictDoNothing()
				.returning({ id: schema.careerOpportunity.id });
			report.add("opportunities", added.length);
			report.skip("opportunities", "exists", part.length - added.length);
		}

		// An account has one schedule of each of these kinds.
		const single = new Set(["boards", ROLE_SEARCH]);
		const s = schema.careerSchedule;
		const existing = await tx
			.select({ kind: s.kind })
			.from(s)
			.where(and(eq(s.userId, userId), inArray(s.kind, [...single])));
		const taken = new Set(existing.map(({ kind }) => kind));
		const scheduleRows = schedules.flatMap(({ id: oldId, applicationId, ...schedule }) => {
			if (taken.has(schedule.kind)) {
				report.skip("schedules", "exists");
				return [];
			}
			const mapped = applicationId ? applications.get(applicationId) : null;
			if (mapped === undefined) {
				report.skip("schedules", "unlinked");
				return [];
			}
			if (single.has(schedule.kind)) taken.add(schedule.kind);
			const id = generateId();
			report.map("schedule", oldId, id);
			const postingsPerRun = schedule.kind === ROLE_SEARCH ? schedule.postingsPerRun : null;
			const off = { enabled: false, aiProviderId: null };
			return [defined({ ...schedule, id, userId, applicationId: mapped, postingsPerRun, ...off })];
		});
		for (const part of chunks(scheduleRows)) await tx.insert(schema.careerSchedule).values(part);
		report.add("schedules", scheduleRows.length);
	});
	return report.result();
}

async function importCoach(userId: string, input: AreaInput<"coach">) {
	const report = new Report();
	const threads = readAll(report, "threads", records.threadRecord, input.threads);
	const messages = readAll(report, "messages", records.messageRecord, input.messages);
	const transcripts = readAll(report, "transcripts", records.transcriptRecord, input.transcripts);

	let removed: string[] = [];
	await db.transaction(async (tx) => {
		await lockUser(tx, userId);
		if (input.mode === "replace") {
			removed = (
				await tx
					.update(schema.agentThread)
					.set({ status: "deleted", deletedAt: new Date() })
					.where(and(eq(schema.agentThread.userId, userId), isNull(schema.agentThread.deletedAt)))
					.returning({ id: schema.agentThread.id })
			).map((row) => row.id);
			await tx.delete(schema.agentAttachment).where(eq(schema.agentAttachment.userId, userId));
			await tx.delete(schema.careerTranscript).where(eq(schema.careerTranscript.userId, userId));
		}
		const known = flattenIds(await verifiedIds(tx, userId, input.ids, ["resume", "letter", "application"]));
		const relink = (value: string | null) => (value ? (known.get(value) ?? null) : null);

		const threadRows = threads.flatMap(({ id: oldId, applicationId, ...thread }) => {
			if (thread.deletedAt || thread.status === "deleted") return [];
			const mapped = applicationId ? known.get(applicationId) : null;
			if (mapped === undefined) {
				report.skip("threads", "unlinked");
				return [];
			}
			const id = generateId();
			report.map("thread", oldId, id);
			const now = new Date();
			return [
				defined({
					...thread,
					lastMessageAt: thread.lastMessageAt ?? now,
					lastReadAt: thread.lastMessageAt ?? now,
					id,
					userId,
					applicationId: mapped,
					sourceResumeId: relink(thread.sourceResumeId),
					workingResumeId: relink(thread.workingResumeId),
					coverLetterId: relink(thread.coverLetterId),
					procedure: thread.scope === "career" ? thread.procedure : null,
					aiProviderId: null,
				}),
			];
		});
		// One live conversation per application, resume and letter, and one for the AI search. The insert keeps it even
		// against a start running at the same time: a live row the indexes refuse comes in archived, so the account's own
		// and then the newest stay live.
		const newestFirst = threadRows.toSorted(
			(a, b) => (b.lastMessageAt?.getTime() ?? 0) - (a.lastMessageAt?.getTime() ?? 0),
		);
		for (const part of chunks(newestFirst)) {
			const added = new Set(
				(
					await tx
						.insert(schema.agentThread)
						.values(part)
						.onConflictDoNothing()
						.returning({ id: schema.agentThread.id })
				).map((row) => row.id),
			);
			const refused = part.filter((row) => !added.has(row.id));
			if (refused.length > 0)
				await tx
					.insert(schema.agentThread)
					.values(refused.map((row) => ({ ...row, status: "archived", archivedAt: new Date() })));
		}
		report.add("threads", threadRows.length);

		const threadIds = flattenIds({ thread: report.ids.thread ?? {} });
		const messageRows = messages.flatMap(({ threadId, ...message }) => {
			const mapped = threadIds.get(threadId);
			if (!mapped) return [];
			const status = message.status === "completed" || message.status === "error" ? message.status : "completed";
			return [defined({ ...message, status, threadId: mapped, userId })];
		});
		for (const part of chunks(messageRows, 100)) await tx.insert(schema.agentMessage).values(part);
		report.add("messages", messageRows.length);

		const transcriptRows = transcripts.flatMap(({ applicationId, ...transcript }) => {
			const mapped = applicationId ? known.get(applicationId) : null;
			if (mapped === undefined) {
				report.skip("transcripts", "unlinked");
				return [];
			}
			return [defined({ ...transcript, userId, applicationId: mapped })];
		});
		for (const part of chunks(transcriptRows)) await tx.insert(schema.careerTranscript).values(part);
		report.add("transcripts", transcriptRows.length);
	});

	if (removed.length > 0) {
		const storage = getStorageService();
		await Promise.allSettled(removed.map((id) => storage.delete(`uploads/${userId}/agent/${id}`)));
	}
	return report.result();
}

async function importSettings(userId: string, input: AreaInput<"settings">) {
	const report = new Report();
	const image = records.fileUrl.parse(input.preferences?.image);
	const picture = image && replaceUploadAddress(image, importedFiles(userId, input.ids));
	if (input.preferences) {
		const pages = resumePagesSchema.safeParse(input.preferences.resumePages);
		const days = noReplyDaysSchema.safeParse(input.preferences.noReplyDays);
		const stalled = stalledDaysSchema.safeParse(input.preferences.stalledDays);
		const reminders = input.preferences.interviewReminders;
		const postingChecks = input.preferences.postingChecks;
		const layout = applicationsLayoutSchema.safeParse(input.preferences.applicationsLayout);
		const changes = {
			...(pages.success ? { resumePages: pages.data } : {}),
			...(days.success ? { noReplyDays: days.data } : {}),
			...(stalled.success ? { stalledDays: stalled.data } : {}),
			...(typeof reminders === "boolean" ? { interviewReminders: reminders } : {}),
			...(typeof postingChecks === "boolean" ? { postingChecks } : {}),
			...(layout.success ? { applicationsLayout: layout.data } : {}),
		};
		if (Object.keys(changes).length > 0) {
			await db.update(schema.user).set(changes).where(eq(schema.user.id, userId));
			report.add("preferences");
		} else if (!picture) report.skip("preferences", "unreadable");
	}
	if (input.aiLimits) {
		const limits = aiLimitsSchema.partial().safeParse(input.aiLimits);
		if (limits.success) {
			await careerService.saveAiLimits(userId, aiLimitsSchema.parse(limits.data));
			report.add("aiLimits");
		} else report.skip("aiLimits", "unreadable");
	}
	if (input.resumeRules) {
		const rules = resumeRulesSchema.safeParse(input.resumeRules);
		if (rules.success) {
			// The base resume follows to its imported copy; without one it stays only if it's already this account's. One
			// in Trash can't be the base, and saving it would fail the import, so it's left out.
			const resumes = flattenIds(await verifiedIds(db, userId, input.ids, ["resume"]));
			const { baseResumeId } = rules.data;
			const live = async (id: string | undefined) => (id && (await isLiveResume(db, userId, id)) ? id : null);
			const base = baseResumeId ? ((await live(resumes.get(baseResumeId))) ?? (await live(baseResumeId))) : null;
			await careerService.saveResumeRules(userId, { ...rules.data, baseResumeId: base });
			report.add("resumeRules");
		} else report.skip("resumeRules", "unreadable");
	}
	if (input.profile) {
		const profile = careerProfileDataSchema.safeParse(input.profile);
		if (profile.success) {
			await careerService.saveProfile(userId, profile.data);
			report.add("profile");
		} else report.skip("profile", "unreadable");
	}
	if (input.applicationProfile) {
		const profile = records.applicationProfileRecord.safeParse(input.applicationProfile);
		if (profile.success) {
			// Only for an account without one: the import never changes saved answers.
			const added = await db
				.insert(schema.applicationProfile)
				.values({ ...profile.data, userId, revision: generateId() })
				.onConflictDoNothing()
				.returning({ userId: schema.applicationProfile.userId });
			if (added.length > 0) report.add("applicationProfile");
			else report.skip("applicationProfile", "exists");
		} else report.skip("applicationProfile", "unreadable");
	}
	// Last, so nothing after it can fail: the browser deletes the stored file when this request fails.
	if (picture) {
		// Only for an account without one: the import never replaces a picture.
		const added = await db
			.update(schema.user)
			.set({ image: picture })
			.where(and(eq(schema.user.id, userId), or(isNull(schema.user.image), eq(schema.user.image, ""))))
			.returning({ id: schema.user.id });
		if (added.length > 0) report.add("picture");
		else report.skip("picture", "exists");
	}
	return report.result();
}

const total = (rows: Array<{ value: number }>) => rows[0]?.value ?? 0;

export const accountImportService = {
	preview: async (userId: string): Promise<z.infer<typeof accountImportDto.preview.output>> => {
		const owned = (column: Parameters<typeof eq>[0]) => eq(column, userId);
		const [resumes, locked, letters, applications, facts, scopedFacts, stories, scopedStories, groups] =
			await Promise.all([
				db.select({ value: count() }).from(schema.resume).where(owned(schema.resume.userId)),
				db
					.select({ value: count() })
					.from(schema.resume)
					.where(and(owned(schema.resume.userId), eq(schema.resume.isLocked, true))),
				db.select({ value: count() }).from(schema.coverLetter).where(owned(schema.coverLetter.userId)),
				db.select({ value: count() }).from(schema.application).where(owned(schema.application.userId)),
				db
					.select({ value: count() })
					.from(schema.careerFact)
					.where(and(owned(schema.careerFact.userId), ne(schema.careerFact.status, "forgotten"))),
				db
					.select({ value: count() })
					.from(schema.careerFact)
					.where(and(owned(schema.careerFact.userId), isNotNull(schema.careerFact.applicationId))),
				db.select({ value: count() }).from(schema.careerStory).where(owned(schema.careerStory.userId)),
				db
					.select({ value: count() })
					.from(schema.careerStory)
					.where(and(owned(schema.careerStory.userId), isNotNull(schema.careerStory.applicationId))),
				db.select({ value: count() }).from(schema.careerFactGroup).where(owned(schema.careerFactGroup.userId)),
			]);
		const [opportunities, schedules, scopedSchedules, threads, scopedThreads, scopedArtifacts] = await Promise.all([
			db.select({ value: count() }).from(schema.careerOpportunity).where(owned(schema.careerOpportunity.userId)),
			db.select({ value: count() }).from(schema.careerSchedule).where(owned(schema.careerSchedule.userId)),
			db
				.select({ value: count() })
				.from(schema.careerSchedule)
				.where(and(owned(schema.careerSchedule.userId), isNotNull(schema.careerSchedule.applicationId))),
			db
				.select({ value: count() })
				.from(schema.agentThread)
				.where(and(owned(schema.agentThread.userId), isNull(schema.agentThread.deletedAt))),
			db
				.select({ value: count() })
				.from(schema.agentThread)
				.where(
					and(
						owned(schema.agentThread.userId),
						isNull(schema.agentThread.deletedAt),
						isNotNull(schema.agentThread.applicationId),
					),
				),
			db
				.select({ value: count() })
				.from(schema.careerArtifact)
				.where(and(owned(schema.careerArtifact.userId), isNotNull(schema.careerArtifact.applicationId))),
		]);
		const [companies, contacts, views, boards, stages] = await Promise.all([
			db.select({ value: count() }).from(schema.company).where(owned(schema.company.userId)),
			db.select({ value: count() }).from(schema.contact).where(owned(schema.contact.userId)),
			db.select({ value: count() }).from(schema.applicationView).where(owned(schema.applicationView.userId)),
			db.select({ value: count() }).from(schema.companyBoard).where(owned(schema.companyBoard.userId)),
			db
				.select({ value: count() })
				.from(schema.applicationLane)
				.where(
					and(
						owned(schema.applicationLane.userId),
						isNull(schema.applicationLane.systemKey),
						isNull(schema.applicationLane.retiredAt),
					),
				),
		]);
		return {
			directory: { companies: total(companies), contacts: total(contacts), boards: total(boards) },
			documents: { resumes: total(resumes), letters: total(letters), locked: total(locked) },
			applications: {
				applications: total(applications),
				linked:
					total(scopedFacts) +
					total(scopedStories) +
					total(scopedArtifacts) +
					total(scopedSchedules) +
					total(scopedThreads),
				views: total(views),
				stages: total(stages),
			},
			knowledge: { facts: total(facts), stories: total(stories), groups: total(groups) },
			jobSearch: { opportunities: total(opportunities), schedules: total(schedules) },
			coach: { threads: total(threads) },
		};
	},

	run: (userId: string, input: Input): Promise<AccountImportResult> => {
		switch (input.area) {
			case "files":
				return importFiles(userId, input);
			case "documents":
				return importDocuments(userId, input);
			case "directory":
				return importDirectory(userId, input);
			case "applications":
				return importApplications(userId, input);
			case "versions":
				return importVersions(userId, input);
			case "knowledge":
				return importKnowledge(userId, input);
			case "jobSearch":
				return importJobSearch(userId, input);
			case "coach":
				return importCoach(userId, input);
			case "settings":
				return importSettings(userId, input);
		}
	},
};
