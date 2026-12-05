// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const context = vi.hoisted(() => ({
	accountPages: 2,
	params: {} as { resumeId?: string },
}));
vi.mock("@tanstack/react-router", () => ({
	useRouteContext: () => ({ session: { user: { resumePages: context.accountPages } } }),
	useParams: () => context.params,
	useBlocker: () => ({ block: false, shouldBlock: false, proceed: () => {}, reset: () => {} }),
}));
vi.mock("@/libs/orpc/client", () => ({ orpc: {}, streamClient: {} }));
vi.mock("@reactive-resume/ui/components/toast", () => ({ toast: { add: vi.fn() } }));

const { useEffectiveResumePages } = await import("./fit");
const { useResumeStore } = await import("@/features/resume/builder/draft");

function Probe() {
	const pages = useEffectiveResumePages();
	return <span data-testid="pages">{pages}</span>;
}

const openResume = (resumePages?: number | null) => {
	useResumeStore.setState({
		resume: { id: "r1", resumePages, isLocked: false } as never,
	});
};

afterEach(cleanup);
beforeEach(() => {
	context.accountPages = 2;
	context.params = { resumeId: "r1" };
	useResumeStore.setState({ resume: undefined as never });
});

describe("useEffectiveResumePages", () => {
	it("uses the account's length while the open resume has none of its own", () => {
		openResume(null);
		render(<Probe />);
		expect(screen.getByTestId("pages").textContent).toBe("2");
	});

	it("treats a length the resume never set as the account's", () => {
		openResume(undefined);
		render(<Probe />);
		expect(screen.getByTestId("pages").textContent).toBe("2");
	});

	it("prefers the resume's own length over the account's", () => {
		openResume(3);
		render(<Probe />);
		expect(screen.getByTestId("pages").textContent).toBe("3");
	});

	it("follows the account's length when no resume is open, as on a letter", () => {
		context.params = {};
		render(<Probe />);
		expect(screen.getByTestId("pages").textContent).toBe("2");
	});
});
