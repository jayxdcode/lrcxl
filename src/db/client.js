let createClient;
try {
	const module = await import('@libsql/client');
	createClient = module.createClient;
} catch {
	const module = await import('@libsql/client/web');
	createClient = module.createClient;
}

if (!process.env.TURSO_DATABASE_URL || !process.env.TURSO_AUTH_TOKEN) {
	throw new Error('FATAL: TURSO_DATABASE_URL or TURSO_AUTH_TOKEN is not defined.');
}

export const db = createClient({
	url:       process.env.TURSO_DATABASE_URL,
	authToken: process.env.TURSO_AUTH_TOKEN,
});

export async function initSchema() {
	await db.execute(`
		CREATE TABLE IF NOT EXISTS translations (
			text_hash TEXT PRIMARY KEY,
			lrclib_id INTEGER,
			hasPlain  INTEGER NOT NULL DEFAULT 0,
			hasSynced INTEGER NOT NULL DEFAULT 0
		)
	`);
	await db.execute(`
		CREATE TABLE IF NOT EXISTS song_metadata (
			lrclib_id INTEGER PRIMARY KEY NOT NULL,
			text_hash TEXT NOT NULL
		)
	`);
	await db.execute(`
		CREATE TABLE IF NOT EXISTS plain_results (
			lrclib_id INTEGER PRIMARY KEY NOT NULL,
			rom       TEXT,
			transl    TEXT,
			createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
			updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
		)
	`);
	await db.execute(`
		CREATE TABLE IF NOT EXISTS synced_results (
			lrclib_id INTEGER PRIMARY KEY NOT NULL,
			rom       TEXT,
			transl    TEXT,
			createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
			updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
		)
	`);
	await db.execute(`
		CREATE INDEX IF NOT EXISTS idx_song_metadata_text_hash ON song_metadata(text_hash)
	`);
	await db.execute(`
		CREATE INDEX IF NOT EXISTS idx_translations_lrclib_id ON translations(lrclib_id)
	`);
}
