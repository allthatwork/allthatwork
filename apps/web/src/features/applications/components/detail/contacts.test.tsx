// @vitest-environment happy-dom
import type { Application } from "../../types";
import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Contacts } from "./contacts";

vi.mock("@tanstack/react-router", () => ({
	useRouteContext: () => ({}),
	Link: ({
		children,
		params,
		search,
		"aria-label": label,
	}: {
		children: ReactNode;
		params?: { tab: string };
		search: { reach?: string };
		"aria-label"?: string;
	}) => (
		<a aria-label={label} href={`#${params?.tab}/${search.reach}`}>
			{children}
		</a>
	),
}));
vi.mock("@/libs/orpc/client", () => ({ client: {}, orpc: {}, prepareRpc: vi.fn() }));
vi.mock("@/features/directory/contact-picker", () => ({ ContactPicker: () => null }));
afterEach(cleanup);

const mount = (status: Application["status"]) => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	const person = { role: "", type: "", email: "", phone: "" };
	render(
		<I18nProvider i18n={i18n}>
			<QueryClientProvider client={new QueryClient()}>
				<Contacts
					inline
					disabled={false}
					onChange={vi.fn()}
					application={{
						id: "job",
						status,
						contacts: [
							{ ...person, contactId: "nadia", name: "Nadia Amsel" },
							{ ...person, name: "Only typed in" },
						],
					}}
				/>
			</QueryClientProvider>
		</I18nProvider>,
	);
};

it("offers a message to each contact who is in the Directory", () => {
	mount("applied");
	expect(screen.getAllByRole("link", { name: /^Reach out to/ })).toHaveLength(1);
	expect(screen.getByRole("link", { name: "Reach out to Nadia Amsel" })).toHaveAttribute("href", "#messages/nadia");
	expect(screen.getAllByRole("button", { name: /^Edit/ })).toHaveLength(2);
});

it("offers none on a closed application", () => {
	mount("closed");
	expect(screen.queryByRole("link", { name: /^Reach out to/ })).toBeNull();
});
