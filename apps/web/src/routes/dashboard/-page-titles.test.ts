import { expect, it, vi } from "vite-plus/test";
import { i18n } from "@lingui/core";

vi.mock("@tanstack/react-router", () => ({
	createFileRoute: () => (options: object) => ({ options }),
}));
vi.mock("@/features/directory/page", () => ({ DirectoryPage: () => null }));
vi.mock("@/features/settings/profile", () => ({ ProfileSettings: () => null }));

i18n.loadAndActivate({ locale: "en", messages: {} });

const title = async (load: () => Promise<{ Route: unknown }>) => {
	const { Route } = (await load()) as { Route: { options: { head: () => { meta: { title: string }[] } } } };
	return Route.options.head().meta[0]?.title;
};

it("titles Directory's tab, whichever of its two tabs is open", async () => {
	expect(await title(() => import("./directory/index"))).toBe("Directory | All That Work");
});

it("titles Application profile with the name the settings navigation uses", async () => {
	expect(await title(() => import("./settings/profile"))).toBe("Application profile | All That Work");
});
