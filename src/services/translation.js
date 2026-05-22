import { db } from '../db/client.js';
import { getCached, setCached } from '../utils/cache.js';
import { sha256, toIntId, normalizeBool, cleanText } from '../utils/helpers.js';
import { callProviders, getProviderModels } from '../services/gemini.js';
import serverConfig from '../config/prompts.js';

const responseCacheTtlMs = Number(process.env.TRANSLATION_CACHE_TTL_MS || 15 * 60 * 1000);
const TABLES = { plain: 'plain_results', synced: 'synced_results' };

export function normalizeModelOutput(providerOutput) {
	const { model, parsed, rawContent } = providerOutput;
	const rom = typeof parsed?.rom === 'string'
		? parsed.rom
		: typeof parsed?.synced === 'string' ? parsed.synced : '';
	const transl = typeof parsed?.transl === 'string'
		? parsed.transl
		: typeof parsed?.plain === 'string' ? parsed.plain : '';
	if (!rom && !transl) {
		console.warn(`\n\n[warn] An error is about to occur. Model used: ${model}`);
		console.warn(`\n[warn] rawContent:\n`, JSON.stringify(rawContent, null, 2));
		console.warn(`\n\n[warn] parsed content from the model:\n`, JSON.stringify(parsed, null, 2));
		throw new Error('Model response missing rom/transl fields');
	}
	return { rom, transl };
}

export function buildPrompt({ title, artist, lrcText, humanTr }) {
	const prefix = humanTr ? serverConfig.humanTrIns : serverConfig.defaultIns;
	const parts  = [
		`Title: ${title || ''}`,
		`Artist: ${artist || ''}`,
		`LRC:\n${lrcText}`,
	];
	if (humanTr) parts.push(`Translation:\n${humanTr}`);
	return `${prefix}\n\n${parts.join('\n')}`;
}

export function toApiResponse(lrclibId, row, syncedFlag) {
	const rom    = row?.rom    ?? null;
	const transl = row?.transl ?? null;
	return syncedFlag
		? { lrclib_id: lrclibId, isPlain: false, plain:  null,            isSynced: true,  synced: { rom, transl } }
		: { lrclib_id: lrclibId, isPlain: true,  plain:  { rom, transl }, isSynced: false, synced: null };
}

export async function upsertTranslationIndex(textHash, lrclibId, syncedFlag) {
	const hasPlain  = syncedFlag ? 0 : 1;
	const hasSynced = syncedFlag ? 1 : 0;
	await db.execute({
		sql: `
			INSERT INTO translations (text_hash, lrclib_id, hasPlain, hasSynced)
			VALUES (?, ?, ?, ?)
			ON CONFLICT(text_hash) DO UPDATE SET
				lrclib_id = excluded.lrclib_id,
				hasPlain  = CASE WHEN excluded.hasPlain  = 1 THEN 1 ELSE translations.hasPlain  END,
				hasSynced = CASE WHEN excluded.hasSynced = 1 THEN 1 ELSE translations.hasSynced END
		`,
		args: [textHash, lrclibId, hasPlain, hasSynced],
	});
}

export async function upsertSongMetadata(lrclibId, textHash) {
	await db.execute({
		sql:  `
			INSERT INTO song_metadata (lrclib_id, text_hash)
			VALUES (?, ?)
			ON CONFLICT(lrclib_id) DO UPDATE SET text_hash = excluded.text_hash
		`,
		args: [lrclibId, textHash],
	});
}

export async function storeContentRow(lrclibId, syncedFlag, row) {
	const table = syncedFlag ? TABLES.synced : TABLES.plain;
	await db.execute({
		sql: `
			INSERT INTO ${table} (lrclib_id, rom, transl)
			VALUES (?, ?, ?)
			ON CONFLICT(lrclib_id) DO UPDATE SET
				rom = excluded.rom, transl = excluded.transl, updatedAt = CURRENT_TIMESTAMP
		`,
		args: [lrclibId, row.rom ?? null, row.transl ?? null],
	});
}

export async function fetchContentRowById(lrclibId, syncedFlag) {
	const table  = syncedFlag ? TABLES.synced : TABLES.plain;
	const result = await db.execute({
		sql:  `SELECT lrclib_id, rom, transl FROM ${table} WHERE lrclib_id = ? LIMIT 1`,
		args: [lrclibId],
	});
	if (!result.rows.length) return null;
	return {
		lrclib_id: Number(result.rows[0].lrclib_id),
		rom:       result.rows[0].rom    ?? null,
		transl:    result.rows[0].transl ?? null,
	};
}

export async function fetchAnySourceRowByHash(textHash, syncedFlag) {
	const table       = syncedFlag ? TABLES.synced : TABLES.plain;
	const indexResult = await db.execute({
		sql:  `SELECT lrclib_id FROM song_metadata WHERE text_hash = ? ORDER BY lrclib_id ASC`,
		args: [textHash],
	});
	for (const metaRow of indexResult.rows) {
		const candidateId = Number(metaRow.lrclib_id);
		if (!Number.isInteger(candidateId)) continue;
		const row = await fetchContentRowById(candidateId, syncedFlag);
		if (row) return row;
	}
	const directResult = await db.execute({
		sql: `
			SELECT lrclib_id, rom, transl FROM ${table}
			WHERE lrclib_id = (
				SELECT lrclib_id FROM translations WHERE text_hash = ? LIMIT 1
			) LIMIT 1
		`,
		args: [textHash],
	});
	if (!directResult.rows.length) return null;
	return {
		lrclib_id: Number(directResult.rows[0].lrclib_id),
		rom:       directResult.rows[0].rom    ?? null,
		transl:    directResult.rows[0].transl ?? null,
	};
}

export async function fetchCachedTranslationByHash(textHash, syncedFlag) {
	const mode   = syncedFlag ? 'synced' :  'plain';
	const hotKey = `hash:${mode}:${textHash}`;
	const hot    = getCached(hotKey);
	if (hot) return hot;

	const result = await db.execute({
		sql:  `SELECT text_hash, lrclib_id, hasPlain, hasSynced FROM translations WHERE text_hash = ? LIMIT 1`,
		args: [textHash],
	});
	if (!result.rows.length) return null;

	const row     = result.rows[0];
	const hasType = syncedFlag ? Number(row.hasSynced) === 1 : Number(row.hasPlain) === 1;
	if (!hasType) return null;

	const sourceRow = await fetchAnySourceRowByHash(textHash, syncedFlag);
	if (!sourceRow) return null;

	setCached(hotKey, sourceRow, responseCacheTtlMs);
	return sourceRow;
}

export async function fetchCachedTranslationById(lrclibId) {
	const plainHot = getCached(`id:plain:${lrclibId}`);
	if (plainHot) return plainHot;
	const syncedHot = getCached(`id:synced:${lrclibId}`);
	if (syncedHot) return syncedHot;

	const meta = await db.execute({
		sql:  `SELECT text_hash FROM song_metadata WHERE lrclib_id = ? LIMIT 1`,
		args: [lrclibId],
	});
	if (!meta.rows.length) return null;

	const [plainRow, syncedRow] = await Promise.all([
		fetchContentRowById(lrclibId, false), // plain
		fetchContentRowById(lrclibId, true),  // synced
	]);
	if (!plainRow && !syncedRow) return null;

	const payload = {
		lrclib_id: Number(lrclibId),
		isPlain:   !!plainRow,
		plain:     plainRow  ? { rom: plainRow.rom,  transl: plainRow.transl  } : null,
		isSynced:  !!syncedRow,
		synced:    syncedRow ? { rom: syncedRow.rom, transl: syncedRow.transl } : null,
	};
	setCached(`id:plain:${lrclibId}`,  payload, responseCacheTtlMs);
	setCached(`id:synced:${lrclibId}`, payload, responseCacheTtlMs);
	return payload;
}

const translationModels = process.env.MODEL_FALLBACK
	? process.env.MODEL_FALLBACK.split(',').map(s => s.trim()).filter(Boolean)
	: getProviderModels();

export async function translateWithModel({ title, artist, lrcText, humanTr }) {
	const prompt     = buildPrompt({ title, artist, lrcText, humanTr });
	const providerOutput = await callProviders({
		prompt,
		modelFallbackList: translationModels,
		maxRetries:        Number(process.env.MODEL_MAX_RETRIES || 2),
	});
	return normalizeModelOutput(providerOutput);
}

export async function persistTranslation(lrclibId, textHash, syncedFlag, storedRow) {
	await upsertSongMetadata(lrclibId, textHash);
	await upsertTranslationIndex(textHash, lrclibId, syncedFlag);
	await storeContentRow(lrclibId, syncedFlag, storedRow);

	const response = toApiResponse(lrclibId, storedRow, syncedFlag);
	const mode     = syncedFlag ? 'synced' : 'plain';

	setCached(`hash:${mode}:${textHash}`, { lrclib_id: lrclibId, ...storedRow }, responseCacheTtlMs);

	return response;
}
