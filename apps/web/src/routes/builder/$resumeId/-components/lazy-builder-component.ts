import type { ReactNode } from "react";
import { lazyRouteComponent } from "@tanstack/react-router";
import { lazy } from "react";

export function lazyBuilderComponent<Key extends string>(
	importer: () => Promise<Record<Key, () => ReactNode>>,
	name: Key,
) {
	// Let React suspend until TanStack has a component or an error. Its wrapper then handles
	// missing chunks at render time without switching from use() to no hooks on retry.
	const Component = lazyRouteComponent(importer, name);
	return lazy(async () => {
		await Component.preload?.();
		return { default: Component };
	});
}
