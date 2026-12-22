// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const auth = vi.hoisted(() => ({
	updateUser: vi.fn(),
	noReplyDays: 10,
	stalledDays: 21,
	interviewReminders: true,
	postingChecks: true,
}));
const router = vi.hoisted(() => ({ invalidate: vi.fn() }));

vi.mock("@/libs/auth/client", () => ({ authClient: { updateUser: auth.updateUser } }));
vi.mock("@tanstack/react-router", () => ({
	useRouter: () => router,
	useRouteContext: () => ({
		session: {
			user: {
				noReplyDays: auth.noReplyDays,
				stalledDays: auth.stalledDays,
				interviewReminders: auth.interviewReminders,
				postingChecks: auth.postingChecks,
			},
		},
	}),
}));
vi.mock("@reactive-resume/ui/components/toast", () => ({ toast: { add: vi.fn(), close: vi.fn() } }));

i18n.loadAndActivate({ locale: "en", messages: {} });

const { RemindersSection } = await import("./reminders");

function renderSection() {
	const client = new QueryClient();
	const section = () => (
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={client}>
				<RemindersSection />
			</QueryClientProvider>
		</I18nProvider>
	);
	const { rerender } = render(section());
	return {
		/** Shows the account's days as they are now, as a saved change does. */
		refresh: () => rerender(section()),
		nudges: screen.getByRole("switch", { name: "Follow-up nudges" }),
		days: screen.getByLabelText("Days without a reply") as HTMLInputElement,
		stalled: screen.getByRole("switch", { name: "Stalled applications" }),
		stalledDays: screen.getByLabelText("Days until stalled") as HTMLInputElement,
		interview: screen.getByRole("switch", { name: "Next interview" }),
		postings: screen.getByRole("switch", { name: "Check saved postings" }),
	};
}

describe("Reminders", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		auth.noReplyDays = 10;
		auth.stalledDays = 21;
		auth.interviewReminders = true;
		auth.postingChecks = true;
		auth.updateUser.mockResolvedValue({ error: null });
	});

	it("turns the follow-up nudge off by saving 0 days", async () => {
		const { nudges } = renderSection();
		fireEvent.click(nudges);
		await waitFor(() => expect(auth.updateUser).toHaveBeenCalledWith({ noReplyDays: 0 }));
		expect(router.invalidate).toHaveBeenCalled();
	});

	it("turns it back on at the default when it was off", async () => {
		auth.noReplyDays = 0;
		const { nudges, days } = renderSection();
		expect(days.disabled).toBe(true);
		fireEvent.click(nudges);
		await waitFor(() => expect(auth.updateUser).toHaveBeenCalledWith({ noReplyDays: 10 }));
	});

	it("saves a new number of days on blur and refuses ones out of range", async () => {
		const { days } = renderSection();
		for (const value of ["0", "91", "2.5", ""]) {
			fireEvent.change(days, { target: { value } });
			fireEvent.blur(days);
			expect(screen.getByText("Enter a whole number of days from 1 to 90.")).toBeTruthy();
		}
		expect(auth.updateUser).not.toHaveBeenCalled();

		fireEvent.change(days, { target: { value: "21" } });
		fireEvent.blur(days);
		await waitFor(() => expect(auth.updateUser).toHaveBeenCalledWith({ noReplyDays: 21 }));
	});

	it.each([true, false])("saves the posting checks switch from %s", async (on) => {
		auth.postingChecks = on;
		const { postings } = renderSection();
		expect(postings.getAttribute("aria-checked")).toBe(String(on));
		fireEvent.click(postings);
		await waitFor(() => expect(auth.updateUser).toHaveBeenCalledExactlyOnceWith({ postingChecks: !on }));
	});

	it("turns the stalled mark off by saving 0 days, and back on at the default", async () => {
		fireEvent.click(renderSection().stalled);
		await waitFor(() => expect(auth.updateUser).toHaveBeenCalledWith({ stalledDays: 0 }));
		cleanup();
		auth.stalledDays = 0;
		const { stalled, stalledDays } = renderSection();
		expect(stalledDays.disabled).toBe(true);
		fireEvent.click(stalled);
		await waitFor(() => expect(auth.updateUser).toHaveBeenCalledWith({ stalledDays: 21 }));
	});

	it("saves the days until stalled up to 180 and names the field with a wrong number", async () => {
		const { days, stalledDays } = renderSection();
		for (const value of ["0", "181", "2.5", ""]) {
			fireEvent.change(stalledDays, { target: { value } });
			fireEvent.blur(stalledDays);
			const error = screen.getByText("Enter a whole number of days from 1 to 180.");
			expect(stalledDays.getAttribute("aria-describedby")).toBe(error.id);
			expect(days.getAttribute("aria-invalid")).toBeNull();
		}
		expect(auth.updateUser).not.toHaveBeenCalled();

		fireEvent.change(stalledDays, { target: { value: "40" } });
		fireEvent.blur(stalledDays);
		await waitFor(() => expect(auth.updateUser).toHaveBeenCalledExactlyOnceWith({ stalledDays: 40 }));
	});

	it("puts the days back when saving fails", async () => {
		auth.updateUser.mockResolvedValue({ error: { message: "no" } });
		const { stalled, stalledDays, refresh } = renderSection();
		fireEvent.change(stalledDays, { target: { value: "40" } });
		fireEvent.blur(stalledDays);
		await waitFor(() => expect(stalledDays.value).toBe("21"));

		// Off and on again saves the days the field shows, not the ones that failed.
		auth.updateUser.mockResolvedValue({ error: null });
		fireEvent.click(stalled);
		await waitFor(() => expect(auth.updateUser).toHaveBeenLastCalledWith({ stalledDays: 0 }));
		auth.stalledDays = 0;
		refresh();
		fireEvent.click(stalled);
		await waitFor(() => expect(auth.updateUser).toHaveBeenLastCalledWith({ stalledDays: 21 }));
	});

	it("switches the next-interview card off", async () => {
		const { interview } = renderSection();
		fireEvent.click(interview);
		await waitFor(() => expect(auth.updateUser).toHaveBeenCalledWith({ interviewReminders: false }));
	});
});
