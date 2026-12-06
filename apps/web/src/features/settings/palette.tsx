import type { Palette, ResolvedTheme } from "@/libs/theme";
import { t } from "@lingui/core/macro";
import { useLingui } from "@lingui/react";
import { cn } from "@reactive-resume/utils/style";
import { useTheme } from "@/features/theme/provider";
import { paletteColor, paletteMap } from "@/libs/theme";

const PALETTES: Palette[] = ["cobalt", "original"];

/** Cobalt and Original as two tiles with a small preview in the current appearance; the choice applies at once. */
export function PaletteTiles() {
	const { i18n } = useLingui();
	const { palette, setPalette, resolvedTheme } = useTheme();

	return (
		<fieldset className="mt-3 grid gap-3 sm:grid-cols-2">
			<legend className="sr-only">{t`Palette`}</legend>
			{PALETTES.map((option) => {
				const checked = palette === option;

				return (
					<label
						key={option}
						className={cn(
							// The theme tiles' look (Calm): a raised tile with an inset hairline, accent-soft with a 2px ring when chosen.
							"grid cursor-pointer gap-2.5 rounded-lg bg-raised p-3 shadow-[inset_0_0_0_1px_var(--line-2)] transition-[background-color,box-shadow] duration-quick hover:bg-hover has-focus-visible:outline-2 has-focus-visible:outline-accent",
							checked && "bg-accent-soft shadow-[inset_0_0_0_2px_var(--accent)] hover:bg-accent-soft",
						)}
					>
						<input
							type="radio"
							name="palette"
							value={option}
							className="sr-only"
							checked={checked}
							onChange={() => setPalette(option)}
						/>
						<PalettePreview palette={option} mode={resolvedTheme} />
						<span className="grid gap-0.5 px-0.5">
							<span className="text-sm/5 font-semibold text-ink">{i18n.t(paletteMap[option].name)}</span>
							<span className="text-[13px]/[18px] text-ink-3">{i18n.t(paletteMap[option].description)}</span>
						</span>
					</label>
				);
			})}
		</fieldset>
	);
}

type PalettePreviewProps = { palette: Palette; mode: ResolvedTheme };

/** A sidebar, two lines of text and a button, drawn in the palette's colors. */
function PalettePreview({ palette, mode }: PalettePreviewProps) {
	const color = (name: Parameters<typeof paletteColor>[2]) => `var(${paletteColor(palette, mode, name)})`;
	return (
		<span
			aria-hidden="true"
			className="flex h-16 overflow-hidden rounded-md border"
			style={{ backgroundColor: color("bg"), borderColor: color("line") }}
		>
			<span className="w-1/5 border-e" style={{ backgroundColor: color("sunken"), borderColor: color("line") }} />
			<span className="flex flex-1 flex-col gap-1.5 p-2.5">
				<span className="h-1.5 w-1/3 rounded-full" style={{ backgroundColor: color("ink") }} />
				<span className="h-1.5 w-1/2 rounded-full opacity-70" style={{ backgroundColor: color("ink-3") }} />
				<span className="mt-auto h-3.5 w-10 self-end rounded-full" style={{ backgroundColor: color("accent") }} />
			</span>
		</span>
	);
}
