// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { defaultResumeData } from "@reactive-resume/schema/resume/default";

const harness = vi.hoisted(() => ({
	resume: { id: "r1", isLocked: false, resumePages: null as number | null },
	update: vi.fn(),
}));
vi.mock("@/features/resume/builder/draft", () => ({
	useResumeData: () => undefined,
	useUpdateResumeData: () => vi.fn(),
	useCurrentResume: () => harness.resume,
	// The real one runs the write through the autosave owner and mirrors the result into the store.
	saveResumeMetadata: async (_id: string, write: (expectedUpdatedAt: undefined, options: object) => Promise<unknown>) =>
		write(undefined, {}),
}));
// The orpc update returns the saved resume and the store mirrors it, so the mock keeps the resume current.
harness.update.mockImplementation(async (input: { resumePages: number | null }) => {
	harness.resume = { ...harness.resume, resumePages: input.resumePages };
	return harness.resume;
});
vi.mock("@/libs/orpc/client", () => ({ orpc: { resume: { update: { call: harness.update } } } }));
// The account's resume length (Settings → Preferences) for the placeholder.
vi.mock("./fit", () => ({ useResumePages: () => 2 }));
vi.mock("@reactive-resume/ui/components/toast", () => ({ toast: { add: vi.fn() } }));

import { ColorGroup, DesignSourceProvider, ResumeLengthField } from "./style-groups";

i18n.loadAndActivate({ locale: "en", messages: {} });

afterEach(cleanup);

it("checks the printed contrast of transparent accents and leaves opaque presets unselected", () => {
	const metadata = structuredClone(defaultResumeData.metadata);
	metadata.design.colors.primary = "rgba(47, 90, 138, 0.2)";
	render(
		<I18nProvider i18n={i18n}>
			<DesignSourceProvider value={{ metadata, write: vi.fn() }}>
				<ColorGroup />
			</DesignSourceProvider>
		</I18nProvider>,
	);
	expect(screen.getByText(/Too light for headings on white/)).toBeTruthy();
	const preset = screen.getByRole("radio", { name: "Ink blue" });
	expect(preset.getAttribute("aria-checked")).toBe("false");
	expect(preset.querySelector("[data-slot=icon]")).toBeNull();
});

describe("ResumeLengthField", () => {
	const renderField = () => {
		const field = () => (
			<I18nProvider i18n={i18n}>
				<ResumeLengthField />
			</I18nProvider>
		);
		const view = render(field());
		return {
			input: screen.getByLabelText("Resume length") as HTMLInputElement,
			// The real save merges the saved resume into the builder store, which re-renders the field;
			// the mock store doesn't subscribe, so the test mirrors that re-render after each save.
			sync: () => view.rerender(field()),
		};
	};

	beforeEach(() => {
		vi.clearAllMocks();
		harness.resume = { id: "r1", isLocked: false, resumePages: null };
		harness.update.mockImplementation(async (input: { resumePages: number | null }) => {
			harness.resume = { ...harness.resume, resumePages: input.resumePages };
			return harness.resume;
		});
	});

	it("stays empty while following the account's length, whose number is the placeholder", () => {
		const { input } = renderField();
		expect(input.value).toBe("");
		expect(input.placeholder).toBe("2");
		expect(screen.getByText("Uses your account's resume length.")).toBeTruthy();
		expect(harness.update).not.toHaveBeenCalled();
	});

	it("saves a new length on blur and on Enter, then keeps it", async () => {
		const { input, sync } = renderField();

		fireEvent.change(input, { target: { value: "3" } });
		fireEvent.blur(input);
		await waitFor(() =>
			expect(harness.update).toHaveBeenCalledWith({ id: "r1", resumePages: 3, expectedUpdatedAt: undefined }, {}),
		);
		// The saved number replaces the hint and offers the way back to the account's.
		await waitFor(() => {
			sync();
			expect(screen.getByRole("button", { name: "Use account setting" })).toBeTruthy();
		});
		expect(input.value).toBe("3");

		fireEvent.change(input, { target: { value: "4" } });
		fireEvent.keyDown(input, { key: "Enter" });
		await waitFor(() =>
			expect(harness.update).toHaveBeenCalledWith({ id: "r1", resumePages: 4, expectedUpdatedAt: undefined }, {}),
		);
	});

	it("clears with Use account setting, and by emptying the field", async () => {
		harness.resume = { id: "r1", isLocked: false, resumePages: 3 };
		const { input, sync } = renderField();
		expect(input.value).toBe("3");

		fireEvent.click(screen.getByRole("button", { name: "Use account setting" }));
		await waitFor(() =>
			expect(harness.update).toHaveBeenCalledWith({ id: "r1", resumePages: null, expectedUpdatedAt: undefined }, {}),
		);
		// The field follows the resume: once the store holds no number, it empties and the hint comes back.
		await waitFor(() => {
			sync();
			expect(screen.getByText("Uses your account's resume length.")).toBeTruthy();
		});
		expect(input.value).toBe("");

		fireEvent.change(input, { target: { value: "4" } });
		fireEvent.blur(input);
		await waitFor(() =>
			expect(harness.update).toHaveBeenCalledWith({ id: "r1", resumePages: 4, expectedUpdatedAt: undefined }, {}),
		);
		sync();
		fireEvent.change(input, { target: { value: "" } });
		fireEvent.blur(input);
		await waitFor(() => expect(harness.update).toHaveBeenCalledTimes(3));
		expect(harness.update).toHaveBeenLastCalledWith({ id: "r1", resumePages: null, expectedUpdatedAt: undefined }, {});
	});

	it("refuses lengths outside 1 to 99 and doesn't save them", () => {
		harness.resume = { id: "r1", isLocked: false, resumePages: 2 };
		const { input } = renderField();

		for (const value of ["0", "100", "1.5"]) {
			fireEvent.change(input, { target: { value } });
			fireEvent.blur(input);
			expect(screen.getByText("Enter a whole number from 1 to 99.")).toBeTruthy();
		}
		expect(harness.update).not.toHaveBeenCalled();
		expect(input.value).toBe("1.5");
	});

	it("is disabled on a locked resume", () => {
		harness.resume = { id: "r1", isLocked: true, resumePages: 2 };
		const { input } = renderField();
		expect(input.disabled).toBe(true);
		expect(screen.getByRole("button", { name: "Use account setting" }).hasAttribute("disabled")).toBe(true);
	});
});
