import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vite-plus/test";
// @vitest-environment happy-dom
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { Combobox } from "./combobox";

it("keeps the caller's accessible name and description on the keyboard trigger", async () => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	render(
		<I18nProvider i18n={i18n}>
			<p id="language-help">Interface only</p>
			<Combobox
				aria-label="Interface language"
				aria-describedby="language-help"
				defaultValue="en"
				options={[
					{ value: "en", label: "English" },
					{ value: "de", label: "Deutsch" },
				]}
			/>
		</I18nProvider>,
	);
	const trigger = screen.getByLabelText("Interface language");
	expect(trigger).toHaveAccessibleName("Interface language");
	expect(trigger).toHaveAccessibleDescription("Interface only");
	const user = userEvent.setup();
	await user.click(trigger);
	expect(await screen.findByRole("option", { name: "Deutsch" })).toBeVisible();
	await user.keyboard("{Escape}");
	expect(trigger).toHaveFocus();
});

it("closes and returns focus when its footer action is chosen", async () => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	render(
		<I18nProvider i18n={i18n}>
			<Combobox
				aria-label="Timezone"
				options={[{ value: "Europe/Lisbon", label: "Europe/Lisbon" }]}
				footer={<button type="button">Use device timezone</button>}
			/>
		</I18nProvider>,
	);
	const user = userEvent.setup();
	const trigger = screen.getByLabelText("Timezone");
	await user.click(trigger);
	await user.click(await screen.findByRole("button", { name: "Use device timezone" }));
	await waitFor(() => expect(screen.queryByRole("option")).toBeNull());
	expect(trigger).toHaveFocus();
});

it("shows a long option with no spaces whole, and picks it by click or keyboard", async () => {
	i18n.loadAndActivate({ locale: "en-US", messages: {} });
	const long = "accounts/example/models/writer-large-instruct-preview-202612";
	expect(long).toHaveLength(60);
	const onValueChange = vi.fn();
	render(
		<I18nProvider i18n={i18n}>
			<Combobox
				aria-label="Model"
				defaultValue="small"
				onValueChange={onValueChange}
				options={[
					{ value: "small", label: "writer-small" },
					{ value: long, label: long },
				]}
			/>
		</I18nProvider>,
	);
	const user = userEvent.setup();
	const trigger = screen.getByLabelText("Model");
	const option = (name: string) => screen.findByRole("option", { name });
	const check = "[data-slot=icon]";

	await user.click(trigger);
	const unpicked = await option(long);
	expect(unpicked).toHaveTextContent(long);
	expect(unpicked).toHaveClass("[overflow-wrap:anywhere]", "pe-9");
	expect(unpicked).not.toHaveClass("truncate");
	expect(unpicked.querySelector(check)).toBeNull();
	await user.click(unpicked);
	expect(onValueChange).toHaveBeenLastCalledWith(long);

	await user.click(trigger);
	expect((await option(long)).querySelector(check)).not.toBeNull();
	await user.click(await option("writer-small"));
	expect(onValueChange).toHaveBeenLastCalledWith("small");

	await user.click(trigger);
	await option(long);
	await user.keyboard("instruct{ArrowDown}{Enter}");
	expect(onValueChange).toHaveBeenLastCalledWith(long);
	await user.click(trigger);
	expect((await option(long)).querySelector(check)).not.toBeNull();
});
