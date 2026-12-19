import { randomBytes } from "node:crypto";
import { bearer } from "@elysia/bearer";
import { jwt } from "@elysia/jwt";
import { Elysia } from "elysia";

/**
 * Admin guard for config endpoints: accepts the user's Josh Vault login token,
 * issued by api-auth (HS256, shared secret — the same way the other vault APIs
 * verify it). The tool-run key shipped in the browser bundle can't reach these.
 *
 * Env: AUTH_JWT_SECRET (= api-auth's JWT_SECRET), optional AUTH_JWT_ISSUER /
 * AUTH_JWT_AUDIENCE (checked when set), AI_ADMIN_ROLES (default "admin").
 */
const configured = Boolean(process.env.AUTH_JWT_SECRET);

export const AdminAuth = new Elysia({ name: "Auth.Admin" })
	.use(
		jwt({
			name: "authJwt",
			// Unconfigured → a random secret, so no token can ever verify.
			secret: process.env.AUTH_JWT_SECRET ?? randomBytes(32).toString("hex"),
		}),
	)
	.use(bearer())
	.macro({
		isAdmin: {
			async resolve({ bearer, authJwt, status }) {
				if (!configured)
					return status(
						503,
						"Admin access is not configured: set AUTH_JWT_SECRET on the AI Tools API.",
					);
				if (!bearer) return status(401, "Unauthorized");
				const payload = await authJwt.verify(bearer);
				if (!payload) return status(401, "Unauthorized");

				const { iss, aud, role, sub } = payload as Record<string, unknown>;
				const issuer = process.env.AUTH_JWT_ISSUER;
				const audience = process.env.AUTH_JWT_AUDIENCE;
				if (issuer && iss !== issuer) return status(401, "Unauthorized");
				if (
					audience &&
					!(Array.isArray(aud) ? aud.includes(audience) : aud === audience)
				)
					return status(401, "Unauthorized");

				const roles = (process.env.AI_ADMIN_ROLES ?? "admin")
					.split(",")
					.map((r) => r.trim())
					.filter(Boolean);
				if (typeof role !== "string" || !roles.includes(role))
					return status(403, "Only admins can change AI settings");

				return { admin: { sub: typeof sub === "string" ? sub : "unknown" } };
			},
		},
	});
