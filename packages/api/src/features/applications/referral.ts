import type { ReferralContact } from "@reactive-resume/schema/applications/next-step";
import { sql } from "drizzle-orm";

// Spelled out: Drizzle leaves a one-table select's columns unqualified, which a subquery would misread.
const worksThere = sql`("contact"."user_id" = "application"."user_id" and "contact"."company_id" = "application"."company_id")`;
const isLinked = sql`("contact"."user_id" = "application"."user_id" and "application"."contacts" @> jsonb_build_array(jsonb_build_object('contactId', "contact"."id")))`;

/** Everyone a message about the application can go to: people at its company and those linked to it. */
export const canReachOut = sql`(${worksThere} or ${isLinked})`;

/**
 * Who comes first: people at the company, then the one linked to the application, the one contacted last, the newest
 * connection, and the first by name as the Directory files them.
 */
export const reachOutOrder = sql`${worksThere} desc nulls last, ${isLinked} desc,
	"contact"."last_contacted_at" desc nulls last, "contact"."connected_on" desc nulls last,
	lower(coalesce(nullif("contact"."last_name", ''), "contact"."name")), lower("contact"."name"), "contact"."id"`;

/**
 * The person a Saved application suggests asking for a referral, for a select from `application`. Nobody once a message
 * about the job was marked as sent, to anyone: the timeline keeps that when the Library record is deleted.
 */
export const referralContact = sql<ReferralContact | null>`case when "application"."status" = 'saved'
	and not "application"."activity" @> '[{"outreach": true}]'::jsonb
	and not exists (select 1 from "career_artifact" as sent where sent."application_id" = "application"."id"
		and sent."data"->>'kind' = 'outreach' and sent."data"->'sent' <> 'null'::jsonb)
	then (select jsonb_build_object('id', "contact"."id", 'name', "contact"."name", 'position', "contact"."position",
			'connectedOn', "contact"."connected_on")
		from "contact" where ${worksThere} order by ${reachOutOrder} limit 1) end`;
