/**
 * Writes Today's landscape (apps/web/src/features/career/today-scene-shapes.ts) from the geometry of the daily brief
 * mockup: the same seeded random sequence, run once here, so the app draws a fixed picture with no random work.
 * Colours are slot numbers, filled from the scene tokens in today-scene.css (one palette per time of day).
 *
 * Run: pnpm --filter @reactive-resume/tooling today-scene:build
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const OUT = fileURLToPath(new URL("../../apps/web/src/features/career/today-scene-shapes.ts", import.meta.url));

// The mockup's generator: a Park–Miller sequence seeded with 20.
let seed = 20;
const r = () => (seed = (seed * 16807) % 2147483647) / 2147483647;

// One decimal is finer than a device pixel at the hero's size.
const round = (d) => d.replace(/-?\d*\.?\d+(?:e-?\d+)?/g, (n) => String(Math.round(Number(n) * 10) / 10));

/** @type {{ slot: number | "sail"; d: string; opacity?: number; stroke?: boolean; width?: number; transform?: string }[]} */
const front = [];
const add = (shape) => front.push({ ...shape, d: round(shape.d) });

// Clouds (the mockup draws the sky and the sun before them; those are drawn by the component).
let clouds = "";
for (let i = 0; i < 16; i++) {
	const x = r() * 740;
	const y = 14 + r() * 76;
	clouds += `M${x} ${y}q16 -3 31 -2q12 -6 27 -2q18 -1 36 4Z`;
}
add({ slot: 9, opacity: 0.53, d: clouds });

function hills(pts, slot, rough, trees = 0) {
	let d = "";
	let p = 0;
	for (let x = 0; x <= 720; x += 2) {
		while (x > pts[p + 1][0]) p++;
		const [a, b] = pts[p];
		const [e, f] = pts[p + 1];
		const y =
			b + ((f - b) * (x - a)) / (e - a) + rough * (0.36 * Math.sin(x * 0.15) + 0.38 * Math.cos(x * 0.41) + r() - 0.5);
		d += (x ? "L" : "M") + x + " " + y.toFixed(1);
		if (trees && r() < 0.78) {
			const h = trees * (0.12 + r() * 0.93);
			const w = h * 0.19;
			d += `l-${w} 1l${w * 0.42} -${h * 0.39}h-${w * 0.18}l${w * 0.76} -${h * 0.65}l${w} ${h}L${x} ${y}`;
		}
	}
	add({ slot, d: `${d}V200H0Z` });
}

hills(
	[
		[0, 140],
		[165, 100],
		[208, 108],
		[296, 63],
		[327, 77],
		[353, 68],
		[412, 105],
		[494, 86],
		[552, 45],
		[585, 66],
		[607, 60],
		[673, 101],
		[720, 73],
	],
	3,
	4,
);
add({
	slot: 9,
	opacity: 0.95,
	d: "M504 80l48-36 34 24-27-12 9 12-17-10-14 10 6-10-24 18 8-11ZM256 86l40-24 30 16-25-7 5 9-13-10-17 14 4-9Z",
});
hills(
	[
		[0, 125],
		[140, 98],
		[215, 119],
		[258, 104],
		[300, 118],
		[359, 87],
		[425, 113],
		[501, 108],
		[572, 80],
		[593, 90],
		[642, 71],
		[720, 84],
	],
	4,
	3,
);
hills(
	[
		[0, 120],
		[155, 109],
		[229, 125],
		[292, 109],
		[373, 131],
		[440, 121],
		[487, 129],
		[553, 114],
		[644, 86],
		[720, 92],
	],
	5,
	2,
	5,
);
// The water is drawn by the component, with its gradient, before the ripples.
const WATER_AT = front.length;
let lightRipples = "";
let darkRipples = "";
for (let i = 0; i < 132; i++) {
	const x = r() * 720;
	const y = 134 + r() * 66;
	const ripple = `M${x} ${y}h${3 + r() * 42}`;
	if (i % 4) lightRipples += ripple;
	else darkRipples += ripple;
}
add({ slot: 9, stroke: true, opacity: 0.65, d: lightRipples });
add({ slot: 5, stroke: true, opacity: 0.65, d: darkRipples });
add({ slot: 6, d: "M720 92L537 134l-59 5h242ZM0 105l286 32 76 7H0Z" });
for (const [x, y, z] of [
	[428, 163, 1],
	[379, 151, 0.47],
]) {
	const transform = `translate(${x} ${y}) scale(${z})`;
	add({ slot: "sail", transform, d: "M0-30V-4h-13ZM3-24 11-4H3Z" });
	add({ slot: 8, transform, d: "M-15-2h29L9 2H-10ZM0-31h1v29H0Z" });
}
for (const [x, y, z] of [
	[368, 49, 1.3],
	[349, 39, 0.8],
	[329, 53, 0.7],
	[387, 33, 0.65],
])
	add({
		slot: 7,
		stroke: true,
		width: 1.45,
		transform: `translate(${x} ${y}) scale(${z})`,
		d: "M-7-2Q-2-2 0 2q2-5 7-5",
	});
hills(
	[
		[0, 135],
		[128, 130],
		[200, 146],
		[295, 169],
		[344, 193],
		[401, 205],
		[479, 200],
		[527, 171],
		[592, 149],
		[680, 102],
		[720, 96],
	],
	6,
	3,
	11,
);
hills(
	[
		[0, 155],
		[170, 151],
		[232, 172],
		[349, 208],
		[505, 215],
		[586, 171],
		[649, 150],
		[720, 124],
	],
	7,
	3,
	20,
);

function pine(x, y, h) {
	let a = `M${x} ${y - h}`;
	for (let i = 1; i <= 11; i++) {
		const w = i * h * 0.015 * (0.82 + r() * 0.33);
		a += `L${x - w} ${y - h + i * h * 0.084}l${w * 0.38} -${h * 0.019}`;
	}
	a += `L${x} ${y - h * 0.11}Z`;
	// The mirrored half, written out instead of a transform, so all the pines are one path.
	const mirrored = a.replace(/([ML])(-?[\d.]+) /g, (_, command, value) => `${command}${2 * x - Number(value)} `);
	const flipped = mirrored.replace(/l(-?[\d.]+) /g, (_, value) => `l${-Number(value)} `);
	return `${a}${flipped}M${x - 1} ${y}h2l-1 -${h}Z`;
}
let pines = "M532 200L720 151V200Z";
for (let i = 0; i < 48; i++) {
	const x = 545 + r() * 191;
	pines += pine(x, 206 - (x - 545) * 0.235, (x - 515) * (0.08 + r() * 0.27));
}
pines += pine(666, 188, 123) + pine(706, 174, 136) + pine(622, 199, 88);
add({ slot: 8, d: pines });

// The night sky: the mockup's sixty stars, as one path of small circles.
let stars = "";
for (let i = 0; i < 60; i++) {
	const cx = (i * 157) % 715;
	const cy = (i * 37) % 81;
	stars += `M${cx - 0.95} ${cy}a.95 .95 0 1 0 1.9 0a.95 .95 0 1 0 -1.9 0`;
}

const lines = [
	"// Generated by tooling/today-scene/build.mjs from the daily brief mockup's landscape (card 166). Don't edit by hand.",
	"",
	"/** A colour slot from today-scene.css (`--scene-N`), or the sails' own tint. */",
	'export type SceneSlot = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | "sail";',
	"",
	"export type SceneShape = {",
	"\tslot: SceneSlot;",
	"\td: string;",
	"\topacity?: number;",
	"\t/** Drawn as a line in the slot's colour, not filled. */",
	"\tstroke?: boolean;",
	"\twidth?: number;",
	"\ttransform?: string;",
	"};",
	"",
	"/** The viewBox the shapes are drawn in; the component stretches it to the hero. */",
	"export const SCENE_WIDTH = 720;",
	"export const SCENE_HEIGHT = 200;",
	"",
	"/** Where the sun or moon sits, as a share of the picture (the mockup's x 445 of 720). */",
	"export const SUN_X = 445 / 720;",
	"",
	"/** Shapes before the water: clouds, ridges, snow and the far hills, back to front. */",
	`export const SCENE_BEHIND_WATER: readonly SceneShape[] = ${JSON.stringify(front.slice(0, WATER_AT), null, "\t")};`,
	"",
	"/** Shapes on and after the water: ripples, shore, boats, birds, forest and pines, back to front. */",
	`export const SCENE_FRONT: readonly SceneShape[] = ${JSON.stringify(front.slice(WATER_AT), null, "\t")};`,
	"",
	"/** Night only: sixty small stars in the upper sky. */",
	`export const SCENE_STARS = ${JSON.stringify(round(stars))};`,
	"",
];
writeFileSync(OUT, lines.join("\n"));
// The repo's formatter writes the final layout, so a rebuild from the same geometry is byte-identical.
execFileSync("pnpm", ["exec", "vp", "fmt", OUT], { stdio: "inherit" });
console.log(`Wrote ${OUT}`);
