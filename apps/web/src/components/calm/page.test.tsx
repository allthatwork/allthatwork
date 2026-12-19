// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { DorelButtonPlaced, PageHeader, RootHeader } from "./page";

beforeAll(() => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
});
afterEach(cleanup);

const dorel = () => screen.queryAllByRole("button", { name: "Dorel" });

describe("page headers", () => {
	it("put the Dorel button first among their actions", () => {
		render(
			<I18nProvider i18n={i18n}>
				<RootHeader title="Documents" actions={<button type="button">New</button>} />
			</I18nProvider>,
		);
		expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Dorel", "New"]);
	});

	it("leave it out when asked, and inside a page whose own header has it", () => {
		render(
			<I18nProvider i18n={i18n}>
				<RootHeader title="Today" dorel={false} />
				<DorelButtonPlaced value>
					<PageHeader title="Fit" />
				</DorelButtonPlaced>
			</I18nProvider>,
		);
		expect(dorel()).toHaveLength(0);
	});

	it("show it on a page below a root too", () => {
		render(
			<I18nProvider i18n={i18n}>
				<PageHeader title="Schedules" />
			</I18nProvider>,
		);
		expect(dorel()).toHaveLength(1);
	});
});
