import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { paletteColor, paletteThemeColor } from "@/libs/theme";
// @vitest-environment happy-dom

const css = readFileSync(join(import.meta.dirname, "palette-colors.css"), "utf8");

const tokens = new Map([...css.matchAll(/(--palette-[\w-]+):\s*([^;]+);/g)].map((match) => [match[1], match[2]]));

describe("palette colors", () => {
	afterEach(() => document.documentElement.removeAttribute("style"));

	it("keeps each palette's colors as the tiles and the browser bar had them", () => {
		const expected = {
			cobalt: {
				light: ["#F6F8FA", "#EEF1F4", "#D1D9E0", "#1F2328", "#59636E", "#0969DA"],
				dark: ["#0D1117", "#010409", "#30363D", "#F0F6FC", "#9198A1", "#1F6FEB"],
			},
			original: {
				light: ["#F8F7F3", "#F0EFEB", "#DFDEDA", "#1C1B15", "#6D6C65", "#0067E0"],
				dark: ["#100F0C", "#0B0A08", "#2C2B27", "#EFEEEB", "#979590", "#4D9FFF"],
			},
		} as const;
		const names = ["bg", "sunken", "line", "ink", "ink-3", "accent"] as const;
		for (const palette of ["cobalt", "original"] as const) {
			for (const mode of ["light", "dark"] as const) {
				const actual = names.map((name) => tokens.get(paletteColor(palette, mode, name))?.toUpperCase());
				expect(actual).toEqual(expected[palette][mode]);
			}
		}
		expect(tokens.size).toBe(24);
	});

	it("reads the browser bar color from the palette's bg token", () => {
		document.documentElement.style.setProperty(paletteColor("original", "dark", "bg"), "#100F0C");
		expect(paletteThemeColor("original", "dark")).toBe("#100F0C");
		expect(paletteThemeColor("cobalt", "light")).toBe("");
	});
});
