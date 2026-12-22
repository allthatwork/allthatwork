import { describe, expect, it } from "vite-plus/test";
import { buildMcpServerCard } from "./mcp-server-card";

describe("buildMcpServerCard", () => {
	const card = buildMcpServerCard("1.2.3");

	it("declares a JSON Schema input for every tool", () => {
		for (const tool of card.tools) {
			expect(tool.inputSchema, tool.name).toBeDefined();
			expect(tool.annotations, tool.name).toBeDefined();
			expect(tool.title.length, tool.name).toBeGreaterThan(0);
			// Connector directories reject tools without annotations.title.
			expect(tool.annotations.title, tool.name).toBe(tool.title);
			expect(tool.description.length, tool.name).toBeGreaterThan(0);
		}
	});

	it("says where to create an API key", () => {
		expect(JSON.stringify(card)).toContain("Create a key under Settings → Developer → API keys.");
	});

	it("tells agents which application fields hold the user's notes and which hold search and targeting output", () => {
		for (const name of ["create_application", "update_application"]) {
			const properties = card.tools.find((tool) => tool.name === name)?.inputSchema.properties as
				| Record<string, { description?: string }>
				| undefined;
			expect(properties?.notes?.description, name).toBe(
				"The user's own notes. Search and targeting output has its own fields.",
			);
			for (const field of ["foundBy", "searchFit", "searchNotes", "targetingNotes", "targetingReviews"])
				expect(properties?.[field]?.description, `${name}.${field}`).toBeTruthy();
		}
	});
});
