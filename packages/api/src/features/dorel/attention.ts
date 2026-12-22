import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "@reactive-resume/db/client";
import {
	agentThread as thread,
	application,
	careerRun as run,
	careerRunStep as step,
} from "@reactive-resume/db/schema";
import { BUILD_MODELS_LIST_MAX, THREAD_LIST_MAX } from "@reactive-resume/schema/career";
import { ATTENTION_RUNS_MAX } from "../agent/limits";
import { liveSearchThread } from "../agent/live";
import { activeApplications } from "../applications/access";
import { RESUME_PACKAGE } from "../build/procedure";
import { membersOf, pauseInfo } from "../runs/display";
import { failure, stepLabel } from "../runs/words";
import { ROLE_SEARCH } from "../search/procedure";

// The step a paused or failed run stopped at.
const stoppedStep = (id: AnyPgColumn, status: AnyPgColumn, pause: AnyPgColumn) =>
	db
		.select({ key: step.key, position: step.position })
		.from(step)
		.where(
			and(
				eq(step.runId, id),
				sql`(
					(${status} = 'paused' and ${step.key} = ${pause}->>'step')
					or (${status} = 'failed' and (
						${step.status} = 'failed' or (${step.key} = 'finish' and ${step.status} = 'done')
					))
				)`,
			),
		)
		.orderBy(step.position)
		.limit(1)
		.as("stopped");

// Pick the newest package before testing its status. An earlier failure stops counting on rebuild.
// Select just the stopped step and the last round's scores, never entire outputs or provider replies.
function latest(userId: string, ids?: string[], offset = 0) {
	const builds = db
		.selectDistinctOn([run.applicationId], {
			applicationId: run.applicationId,
			id: run.id,
			status: run.status,
			pause: run.pauseReason,
			error: run.error,
		})
		.from(run)
		.where(
			and(
				eq(run.userId, userId),
				eq(run.procedure, RESUME_PACKAGE),
				isNotNull(run.applicationId),
				ids ? inArray(run.applicationId, ids) : undefined,
			),
		)
		.orderBy(run.applicationId, desc(run.createdAt), desc(run.id))
		.as("builds");
	const stopped = stoppedStep(builds.id, builds.status, builds.pause);
	const conversation = db
		.select({ id: thread.id, at: thread.lastMessageAt })
		.from(thread)
		.where(
			and(
				eq(thread.userId, userId),
				eq(thread.scope, "application"),
				eq(thread.applicationId, builds.applicationId),
				isNull(thread.deletedAt),
				isNull(thread.archivedAt),
				sql`${thread.review} is not true`,
			),
		)
		.orderBy(desc(thread.lastMessageAt), desc(thread.id))
		.limit(1)
		.as("conversation");
	return db
		.select({
			build: {
				id: builds.id,
				applicationId: builds.applicationId,
				status: builds.status,
				pause: builds.pause,
				error: builds.error,
			},
			stopped: { key: stopped.key, position: stopped.position },
			reviews: sql<unknown[] | null>`case when ${builds.status} = 'completed' then (
				select (
					select jsonb_agg(jsonb_build_object('letter', r->'letter', 'status', r->'status', 'fit', r->'fit') order by n)
					from jsonb_array_elements(s.output->'reviewers') with ordinality as reviewers(r,n)
					where n <= ${BUILD_MODELS_LIST_MAX}
				)
				from career_run_step s
				where s.run_id = ${builds.id} and s.status = 'done' and s.key in ('review_1','review_2')
					and jsonb_typeof(s.output->'reviewers') = 'array'
				order by s.position desc limit 1
			) end`,
			threadId: conversation.id,
			applicationId: application.id,
			total: sql<number>`count(*) over()::int`,
			company: application.company,
			role: application.role,
		})
		.from(builds)
		.innerJoin(application, and(eq(application.id, builds.applicationId), activeApplications(userId)))
		.leftJoinLateral(conversation, sql`true`)
		.leftJoinLateral(stopped, sql`true`)
		.where(
			ids
				? undefined
				: sql`${builds.status}='failed' or (${builds.status}='paused' and ${builds.pause}->>'kind'='needs-input')`,
		)
		.orderBy(sql`${conversation.at} desc nulls last`, application.id)
		.limit(ids ? THREAD_LIST_MAX : ATTENTION_RUNS_MAX)
		.offset(offset);
}

type Row = Awaited<ReturnType<typeof latest>>[number];
type Stopped = { build: Pick<Row["build"], "id" | "status" | "pause" | "error">; stopped: Row["stopped"] };

function project({ build, stopped, reviews }: Stopped & Partial<Pick<Row, "reviews">>, procedure = RESUME_PACKAGE) {
	const { id, status } = build;
	const pause = status === "paused" && build.pause ? pauseInfo(build.pause, procedure === RESUME_PACKAGE) : null;
	const step = stopped ? stepLabel(stopped.key, stopped.position, procedure) : null;
	const stoppedAt = stopped?.position ?? null;
	const why = status === "failed" ? failure(build.error) : null;
	const scores = status === "completed" ? membersOf(reviews ?? []).flatMap(({ score }) => score ?? []) : [];
	const summary = () => {
		switch (status) {
			case "paused":
				return pause?.kind === "provider-limit"
					? `${pause.provider ?? "The provider"} hit its limit`
					: pause?.posting
						? "Needs the posting"
						: "Needs input";
			case "failed":
				return step && stoppedAt !== null ? `At step ${stoppedAt + 1}, ${step}` : failure(build.error).text;
			case "completed":
				return scores.length ? "Reviewers " + scores.map((score) => score + "%").join(", ") : "Resume package";
			case "running":
				return "Building the package";
			case "queued":
				return "Queued";
			case "canceled":
				return "Canceled";
		}
	};
	return {
		id,
		procedure,
		status,
		pause,
		stoppedAt,
		step,
		stepKey: stopped?.key ?? null,
		failureCode: why?.code ?? null,
		failureValues: why?.values ?? null,
		scores,
		summary: summary(),
	};
}

export async function conversationRuns(userId: string, ids: string[]) {
	const rows = ids.length ? await latest(userId, ids) : [];
	return new Map(rows.map((row) => [row.build.applicationId, project(row)]));
}

/**
 * The account's newest AI search while it is paused or failed, with the live conversation it reports in. A search has no
 * other place in the app to act on it, so archiving or deleting that conversation puts it away.
 */
export async function stoppedSearch(userId: string) {
	const newest = db
		.select({ id: run.id, status: run.status, pause: run.pauseReason, error: run.error })
		.from(run)
		.where(and(eq(run.userId, userId), eq(run.procedure, ROLE_SEARCH)))
		.orderBy(desc(run.createdAt), desc(run.id))
		.limit(1)
		.as("newest");
	const stopped = stoppedStep(newest.id, newest.status, newest.pause);
	const [row] = await db
		.select({
			build: { id: newest.id, status: newest.status, pause: newest.pause, error: newest.error },
			stopped: { key: stopped.key, position: stopped.position },
			threadId: thread.id,
		})
		.from(newest)
		.innerJoin(thread, liveSearchThread(userId))
		.leftJoinLateral(stopped, sql`true`)
		.where(inArray(newest.status, ["paused", "failed"]));
	return row ? { threadId: row.threadId, run: project(row, ROLE_SEARCH) } : null;
}

/** The builds that need the user, a page at a time, then a failed AI search. */
export async function waitingRuns(userId: string, offset = 0) {
	const [rows, search] = await Promise.all([latest(userId, undefined, offset), stoppedSearch(userId)]);
	const builds = rows[0]?.total ?? (offset ? (await latest(userId))[0]?.total : 0) ?? 0;
	const failed = search?.run.status === "failed" ? search : null;
	const runs = rows.map((row) => ({
		applicationId: row.applicationId,
		threadId: row.threadId,
		company: row.company,
		role: row.role,
		run: project(row),
	}));
	const last = offset + rows.length === builds && rows.length < ATTENTION_RUNS_MAX;
	return {
		total: builds + (failed ? 1 : 0),
		runs: failed && last ? [...runs, { applicationId: null, company: "", role: "", ...failed }] : runs,
	};
}
