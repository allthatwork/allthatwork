export const SEARCH_MIN_WIDTH = 300;
export const TOOLBAR_GAP = 8;
export const FILTER_GAP = 8;

export type ToolbarWidths = {
	toolbar: number;
	filters: readonly number[];
	end: number;
};

export const filterGroupWidth = (filters: readonly number[]) =>
	filters.length === 0 ? 0 : filters.reduce((sum, width) => sum + width, 0) + FILTER_GAP * (filters.length - 1);

export function toolbarFitsOneLine({ toolbar, filters, end }: ToolbarWidths): boolean {
	const group = filterGroupWidth(filters);
	const need = SEARCH_MIN_WIDTH + (group > 0 ? TOOLBAR_GAP + group : 0) + (end > 0 ? TOOLBAR_GAP + end : 0);
	return Math.ceil(need) <= toolbar;
}
