// @vitest-environment happy-dom
import type { ReactNode } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const navigate = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("@reactive-resume/ui/components/toast", () => ({ toast: { add: vi.fn() } }));
vi.mock("@/libs/orpc/client", () => ({
	client: {
		documents: { list: async () => [], linkApplication: async () => undefined },
		resume: { patch: async () => undefined },
	},
	orpc: {
		documents: { key: () => ["documents"] },
		applications: { key: () => ["applications"] },
		resume: { create: { mutationOptions: () => ({ mutationFn: async () => "resume-1" }) } },
		coverLetters: { create: { mutationOptions: () => ({ mutationFn: async () => ({ id: "letter-1" }) }) } },
	},
}));

const { useStartDocument } = await import("./use-start-document");

function start(applicationId?: string) {
	const client = new QueryClient();
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={client}>{children}</QueryClientProvider>
	);
	return renderHook(() => useStartDocument(applicationId), { wrapper }).result.current;
}

afterEach(cleanup);
beforeEach(() => {
	navigate.mockClear();
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
});

it("opens a letter or resume created from a job with the job in the address, so Back returns to it", async () => {
	const fromJob = start("job-1");
	await act(() => fromJob.newLetter());
	expect(navigate).toHaveBeenLastCalledWith({
		to: "/builder/letter/$coverLetterId",
		params: { coverLetterId: "letter-1" },
		search: { applicationId: "job-1" },
	});
	await act(() => fromJob.startBlank());
	expect(navigate).toHaveBeenLastCalledWith({
		to: "/builder/$resumeId",
		params: { resumeId: "resume-1" },
		search: { applicationId: "job-1" },
	});
});

it("opens a document created anywhere else without a job in the address", async () => {
	const elsewhere = start();
	await act(() => elsewhere.newLetter(null, null, { applicationId: "chosen-in-dialog" }));
	expect(navigate).toHaveBeenLastCalledWith({
		to: "/builder/letter/$coverLetterId",
		params: { coverLetterId: "letter-1" },
		search: {},
	});
});

it("opens a letter made for another job than the one it was started from without a job in the address", async () => {
	const fromJob = start("job-1");
	await act(() => fromJob.newLetter(null, null, { applicationId: "job-2" }));
	expect(navigate).toHaveBeenLastCalledWith({
		to: "/builder/letter/$coverLetterId",
		params: { coverLetterId: "letter-1" },
		search: {},
	});
});
