import { openapi } from "@elysia/openapi";
import { Elysia } from "elysia";
import { aiConfigAdmin } from "./modules/ai-config";
import { authToken } from "./modules/auth/token";
import { models } from "./modules/models";
import { tools } from "./modules/tools";
import { Registry } from "./modules/tools/registry";
import { corsPlugin } from "./plugins/cors";
import { Db } from "./utils/db";

Registry.boot();
await Db.connect();

export function createApp() {
	return new Elysia()
		.use(corsPlugin)
		.use(openapi())
		.get("/health", () => ({ status: "ok" }))
		.use(authToken)
		.use(models)
		.use(aiConfigAdmin)
		.use(tools)
		.onError(({ error, code, set }) => {
			if (code === "NOT_FOUND" || code === "VALIDATION") return;
			console.error("[App]", code, error);
			set.status = 500;
			return { error: "Internal server error" };
		});
}

export default createApp();
