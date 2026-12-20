import { describe, expect, it } from "vite-plus/test";
import * as fc from "fast-check";
import { defaultResumeData } from "@reactive-resume/schema/resume/default";
import { applyResumePatches, describeResumePatchError, ResumePatchError } from "./patch";

const text = fc.string({ unit: "binary", maxLength: 24 });
const resume = fc
	.record({
		name: text,
		location: text,
		fields: fc.array(text, { maxLength: 6 }),
	})
	.map(({ name, location, fields }) => {
		const data = structuredClone(defaultResumeData);
		data.basics.name = name;
		data.basics.location = location;
		data.basics.customFields = fields.map((value, index) => ({
			id: String(index),
			icon: "phone",
			text: value,
			link: "",
		}));
		return data;
	});

describe("applyResumePatches", () => {
	it("applies ordered field edits without changing the input or any unrelated data", () => {
		fc.assert(
			fc.property(resume, text, text, fc.nat(6), (data, name, value, position) => {
				const original = structuredClone(data);
				const expected = structuredClone(data);
				const index = Math.min(position, data.basics.customFields.length);
				const field = { id: "new", icon: "phone", text: value, link: "" };
				expected.basics.name = name;
				expected.basics.customFields.splice(index, 0, { ...field });

				const result = applyResumePatches(data, [
					{ op: "replace", path: "/basics/name", value: name },
					{ op: "add", path: `/basics/customFields/${index}`, value: field },
					{ op: "test", path: `/basics/customFields/${index}/id`, value: "new" },
				]);

				expect(result).toStrictEqual(expected);
				expect(data).toStrictEqual(original);
			}),
		);
	});

	it("rejects missing array entries, failed tests and invalid writes without leaking earlier edits", () => {
		fc.assert(
			fc.property(resume, fc.nat(6), (data, offset) => {
				const original = structuredClone(data);
				const first = { op: "replace" as const, path: "/basics/name", value: data.basics.name + "!" };
				const missing = `/basics/customFields/${data.basics.customFields.length + offset}`;

				expect(() => applyResumePatches(data, [first, { op: "remove", path: missing }])).toThrow(
					expect.objectContaining({ code: "OPERATION_PATH_UNRESOLVABLE" }),
				);
				expect(() =>
					applyResumePatches(data, [first, { op: "test", path: first.path, value: original.basics.name }]),
				).toThrow(expect.objectContaining({ code: "TEST_OPERATION_FAILED", index: 1 }));
				expect(() =>
					applyResumePatches(data, [first, { op: "replace", path: "/basics/location", value: offset }]),
				).toThrow(/Patch produced invalid resume data/);
				expect(data).toStrictEqual(original);
			}),
		);
	});

	it("applies multiple ops in sequence", () => {
		const result = applyResumePatches(defaultResumeData, [
			{ op: "replace", path: "/basics/name", value: "Alice" },
			{ op: "replace", path: "/basics/email", value: "alice@example.com" },
		]);

		expect(result.basics.name).toBe("Alice");
		expect(result.basics.email).toBe("alice@example.com");
	});

	it("stops copies before they grow the resume past its size limit", () => {
		// Each copy doubles the document; forty of them would need terabytes.
		const operations = Array.from({ length: 40 }, (_, index) => ({
			op: "copy" as const,
			from: "",
			path: `/copy${index}`,
		}));
		expect(() => applyResumePatches(defaultResumeData, operations)).toThrow(
			expect.objectContaining({ code: "PATCH_TOO_LARGE" }),
		);
	});

	it("reports a copy from a missing path as OPERATION_FROM_UNRESOLVABLE", () => {
		expect(() =>
			applyResumePatches(defaultResumeData, [{ op: "copy", from: "/missing/nested", path: "/basics/name" }]),
		).toThrow(expect.objectContaining({ code: "OPERATION_FROM_UNRESOLVABLE", index: 0 }));
	});

	it("names the failing operation and path", () => {
		let caught: unknown;
		try {
			applyResumePatches(defaultResumeData, [{ op: "replace", path: "/basics/nope/x", value: "y" }]);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(ResumePatchError);
		expect(describeResumePatchError(caught as ResumePatchError)).toMatch(
			/^The replace operation at \/basics\/nope\/x failed: /,
		);
	});

	it("throws ResumePatchError for failed test op", () => {
		try {
			applyResumePatches(defaultResumeData, [{ op: "test", path: "/basics/name", value: "wrong-value" }]);
			expect.unreachable();
		} catch (error) {
			expect(error).toBeInstanceOf(ResumePatchError);
			const patchError = error as ResumePatchError;
			expect(patchError.code).toBe("TEST_OPERATION_FAILED");
			expect(patchError.index).toBe(0);
			expect(patchError.message).toContain("Test operation failed");
			expect(patchError.operation).toEqual({ op: "test", path: "/basics/name", value: "wrong-value" });
		}
	});

	it("rolls back if patched document fails schema validation", () => {
		// The tolerant read-time parser would silently replace an unknown template with "onyx";
		// a write must reject it instead (#3413).
		expect(() =>
			applyResumePatches(defaultResumeData, [{ op: "replace", path: "/metadata/template", value: "unknown-template" }]),
		).toThrow(/Patch produced invalid resume data/);
	});
});
