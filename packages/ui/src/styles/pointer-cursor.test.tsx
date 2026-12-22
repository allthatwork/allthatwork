// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { Checkbox } from "../components/checkbox";
import { RadioGroup, RadioGroupItem } from "../components/radio-group";
import { SegmentedControl, SegmentedControlItem } from "../components/segmented-control";
import { Switch } from "../components/switch";

const css = readFileSync(join(import.meta.dirname, "globals.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
/** Whether the global rule that shows the hand covers this element. */
const showsHand = (element: Element) => {
	const selector = /([^{};]+)\{\s*cursor: pointer;/.exec(css)?.[1];
	if (!selector) throw new Error("globals.css has no rule for the pointer cursor");
	return element.matches(selector.trim());
};

afterEach(cleanup);

describe("the pointer cursor", () => {
	it.each([false, true])("shows over controls that can be clicked (disabled: %s)", (disabled) => {
		render(
			<>
				<button type="button" disabled={disabled}>
					Button
				</button>
				<SegmentedControl aria-label="View" disabled={disabled}>
					<SegmentedControlItem value="board">Board</SegmentedControlItem>
				</SegmentedControl>
				<RadioGroup aria-label="Size" disabled={disabled}>
					<RadioGroupItem value="a4" aria-label="A4" />
				</RadioGroup>
				<Checkbox aria-label="Remote" disabled={disabled} />
				<Switch aria-label="Reminders" disabled={disabled} />
			</>,
		);

		const controls = [
			screen.getByRole("button", { name: "Button" }),
			screen.getByRole("radio", { name: "Board" }),
			screen.getByRole("radio", { name: "A4" }),
			screen.getByRole("checkbox", { name: "Remote" }),
			screen.getByRole("switch", { name: "Reminders" }),
		];
		for (const control of controls) expect(showsHand(control), control.outerHTML).toBe(!disabled);
	});
});
