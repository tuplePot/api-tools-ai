import {
	createCipheriv,
	createDecipheriv,
	createHash,
	randomBytes,
} from "node:crypto";

/**
 * AES-256-GCM for provider API keys at rest. The key is derived from
 * AI_CONFIG_SECRET; without it, keys can't be stored (env keys still work).
 * Format: `v1:<iv>:<tag>:<ciphertext>` (base64 parts).
 */

function key(): Buffer | null {
	const secret = process.env.AI_CONFIG_SECRET;
	if (!secret || secret.length < 16) return null;
	return createHash("sha256").update(secret).digest();
}

export function canEncrypt(): boolean {
	return key() !== null;
}

export function encryptSecret(plain: string): string {
	const k = key();
	if (!k) throw new Error("AI_CONFIG_SECRET is not set");
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", k, iv);
	const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
	return [
		"v1",
		iv.toString("base64"),
		cipher.getAuthTag().toString("base64"),
		data.toString("base64"),
	].join(":");
}

/** null when the secret is missing/changed or the value is corrupt. */
export function decryptSecret(stored: string): string | null {
	const k = key();
	const [version, iv, tag, data] = stored.split(":");
	if (!k || version !== "v1" || !iv || !tag || !data) return null;
	try {
		const decipher = createDecipheriv(
			"aes-256-gcm",
			k,
			Buffer.from(iv, "base64"),
		);
		decipher.setAuthTag(Buffer.from(tag, "base64"));
		return Buffer.concat([
			decipher.update(Buffer.from(data, "base64")),
			decipher.final(),
		]).toString("utf8");
	} catch {
		return null;
	}
}
