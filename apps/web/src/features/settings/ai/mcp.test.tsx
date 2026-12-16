// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";

const copy = vi.hoisted(() => vi.fn(async () => true));
vi.mock("usehooks-ts", () => ({ useCopyToClipboard: () => [null, copy] }));

const { McpSection } = await import("./mcp");

afterEach(cleanup);

it("gives the MCP address its own row on a phone, ends it in an ellipsis, and still copies all of it", () => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	render(
		<I18nProvider i18n={i18n}>
			<McpSection />
		</I18nProvider>,
	);
	const address = `${window.location.origin}/mcp`;
	const text = screen.getByText(address);
	expect(text.className).toContain("truncate");
	const field = text.parentElement as HTMLElement;
	expect(field.title).toBe(address);
	// Under 640px it takes the whole row, so Copy and Setup guide wrap below it.
	expect(field.className.split(" ")).toContain("max-sm:basis-full");
	fireEvent.click(screen.getByRole("button", { name: /Copy/ }));
	expect(copy).toHaveBeenCalledWith(address);
});
