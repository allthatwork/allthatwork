import { describe, vi } from "vite-plus/test";
import { testProcedures } from "./procedures-test";

// Loaded first: the app's modules read their settings when they load.
await vi.hoisted(() => import("./environment"));

const databaseUrl = process.env.INTEGRATIONS_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("one account can't reach another's data through the API", { timeout: 60_000 }, () => {
	testProcedures("second");
});
