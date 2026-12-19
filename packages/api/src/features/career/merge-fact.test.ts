import { expect, it, vi } from "vite-plus/test";
import { getTableName, type SQL, type Table } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import fc from "fast-check";
import * as tables from "@reactive-resume/db/schema";
import { careerService } from "./service";

const transaction = vi.hoisted(() => vi.fn());
vi.mock("@reactive-resume/db/client", () => ({ db: { transaction } }));

// Start with the expected order, then expand one reference into copies of either fact.
const references = fc
	.record({
		before: fc.uniqueArray(fc.nat(100), { maxLength: 4 }),
		after: fc.uniqueArray(fc.nat(100), { maxLength: 4 }),
		keptFirst: fc.boolean(),
		repeats: fc.array(fc.constantFrom("kept", "copy"), { maxLength: 5 }),
	})
	.map(({ before, after, keptFirst, repeats }) => {
		const left = before.map((id) => `left-${id}`);
		const right = after.map((id) => `right-${id}`);
		return {
			input: [...left, keptFirst ? "kept" : "copy", ...right, ...(keptFirst ? ["copy"] : []), ...repeats],
			expected: [...left, "kept", ...right],
		};
	});

it("merges story and artifact references once in first-seen order and archives only the discarded fact", async () => {
	const dialect = new PgDialect();
	await fc.assert(
		fc.asyncProperty(references, references, async (story, artifact) => {
			const facts = ["kept", "copy"].map((id) => ({ id, status: "active", group: null, applicationId: null }));
			const rows = new Map<Table, unknown[]>([
				[tables.user, [{ id: "owner" }]],
				[tables.careerFact, facts],
				[tables.careerStory, [{ id: "story", data: { title: "Migration", factIds: story.input } }]],
				[tables.careerArtifact, [{ id: "item", evidence: { storyIds: ["story"], factIds: artifact.input } }]],
				[tables.careerFactOverride, []],
				[tables.agentThread, []],
			]);
			// Supply the rows a transaction would read, and capture the service's writes by target ID.
			const writes: unknown[] = [];
			const tx = {
				select: () => ({
					from: (table: Table) => ({
						where: (predicate: SQL) => {
							if (table === tables.careerFact) {
								expect(dialect.sqlToQuery(predicate).params).toEqual(expect.arrayContaining(["owner", "copy", "kept"]));
							}
							const result = rows.get(table);
							if (!result) throw new Error("Unexpected table");
							return table === tables.user || table === tables.careerFact ? { for: () => result } : result;
						},
					}),
				}),
				update: (table: Table) => ({
					set: (values: unknown) => ({
						where: (predicate: SQL) => {
							writes.push({ table: getTableName(table), ids: dialect.sqlToQuery(predicate).params, values });
						},
					}),
				}),
			};
			transaction.mockImplementationOnce((run: (client: typeof tx) => unknown) => run(tx));
			await careerService.mergeFact("owner", { id: "copy", into: "kept" });
			expect(writes).toHaveLength(3);
			expect(writes).toEqual(
				expect.arrayContaining([
					{
						table: getTableName(tables.careerStory),
						ids: ["story"],
						values: { data: { title: "Migration", factIds: story.expected } },
					},
					{
						table: getTableName(tables.careerArtifact),
						ids: ["item"],
						values: { evidence: { storyIds: ["story"], factIds: artifact.expected } },
					},
					{ table: getTableName(tables.careerFact), ids: ["copy"], values: { status: "archived" } },
				]),
			);
		}),
	);
});
