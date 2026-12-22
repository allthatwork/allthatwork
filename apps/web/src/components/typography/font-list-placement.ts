type Edges = Pick<DOMRect, "top" | "bottom">;

/** Rows sit at this fixed height, so a long name is cut instead of wrapping. */
export const FONT_ROW_HEIGHT = 34;
/** The popup's borders, search box and count line, around the rows. */
export const FONT_LIST_CHROME = 74;
/** Between the field and the list. */
const FIELD_GAP = 6;
/** Between the list and the edge of the area it may cover. */
const AREA_GAP = 5;
const MIN_ROWS_HEIGHT = 4 * FONT_ROW_HEIGHT;

/**
 * On a phone the list opens under the field and fills the room down to the tab bar. With no room there for the search
 * box and four rows it opens above, unless that side is even smaller. `edge` is where the list starts, or ends when it
 * is above; it stays inside the area when the field has left it.
 */
export function placeFontListIn(area: Edges, field: Edges) {
	const start = Math.max(field.bottom + FIELD_GAP, area.top + AREA_GAP);
	const end = Math.min(field.top - FIELD_GAP, area.bottom - AREA_GAP);
	const under = area.bottom - AREA_GAP - start - FONT_LIST_CHROME;
	const over = end - area.top - AREA_GAP - FONT_LIST_CHROME;
	const above = under < MIN_ROWS_HEIGHT && under < over;
	return { above, edge: above ? end : start, rowsHeight: Math.max(FONT_ROW_HEIGHT, above ? over : under) };
}

/** What the list may cover on a phone: the editor between its bars, less anything the on-screen keyboard hides. */
export function fontListArea(field: HTMLElement): Edges {
	const main = field.closest("main")?.getBoundingClientRect();
	const viewport = window.visualViewport;
	const top = viewport?.offsetTop ?? 0;
	const bottom = top + (viewport?.height ?? window.innerHeight);
	return { top: Math.max(top, main?.top ?? top), bottom: Math.min(bottom, main?.bottom ?? bottom) };
}

export const placeFontList = (field: HTMLElement) =>
	placeFontListIn(fontListArea(field), field.getBoundingClientRect());

/** The same place as a distance from the field's bottom edge, for a list this tall. */
export function fontListOffset(field: HTMLElement, listHeight: number) {
	const { above, edge } = placeFontList(field);
	return edge - (above ? listHeight : 0) - field.getBoundingClientRect().bottom;
}
