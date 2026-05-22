import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';

let createClient;
try {
	const module = await import('@libsql/client');
	createClient = module.createClient;
} catch {
	const module = await import('@libsql/client/web');
	createClient = module.createClient;
}

import { getCached, setCached } from './cache.js';
import { callProviders, getProviderModels } from './lib/googleAI.js';
import {
	redis,
	workerRedis,
	subRedis,
	connectRedis,
	JOB_QUEUE_KEY,
	JOB_TIMEOUT_MS,
	getJob,
	enqueueJob,
	updateJobStatus,
	persistAndPublish,
	idempKey,
} from './queue.js';

const app  = express();
const port = Number(process.env.LRX_BACKEND_PORT || 3000);

// ─── Server config ────────────────────────────────────────────────────────────

const serverConfig = {
	defaultIns: `
You are an LRC romanizer and translator.
Your response must be a single valid JSON object with exactly two keys: "rom" and "transl". Each value is a string of properly formatted LRC lines. Output only the JSON object, no markdown or any extra formatting.
Rules:

1. Preserve every timestamp (e.g. [00:05.00]) exactly.
2. For any line whose lyrics are entirely in English or any other Latin-alphabet script: In "rom" and "transl", output only the timestamp (e.g. "[00:12.34]") with no text following.
3. If there were absolutely no need for romanization and/or translation for the whole thing, just put an empty string for "rom" and/or "transl".
4. For any instrumental or musical marker lines: Output only the timestamp in both "rom" and "transl".
5. For non-English or generally non-Latin scripts: In "rom", romanize as sung (performance-style phonetics).
6. For non-English lines: In "transl", provide a natural, human-sounding English translation.
7. Mixed Latin + non-Latin on the same line: romanize every syllable (leave Latin words unchanged but remember to just return the timestamp if it is fully English or generally Latin script alphabet).
8. Escape newlines inside JSON strings as "\\n".
9. Do not add any explanation — return only the raw JSON object.
NOTE: If a line is mixed English and other language, do romanize and translate it.
Example output: {"rom":"[00:01.00] konnichiwa\\n[00:02.00]","transl":"[00:01.00] Hello\\n[00:02.00]"}
--
Handling a purely English line (as long as it doesnt conflict with rule number 3):
Original: [00:10.00] 
rom: [00:10.00]
transl: [00:10.00]

Expected output for rule number 3 cases:
{"rom":"","transl":""}
--
Also check the title as it may be present in the translation of non English songs that has English title. (Unless it would sound unnatural)
`.trim(),

	humanTrIns: `
You are an expert LRC file formatter. You will be given an original LRC file and a pre-existing English translation.
Your task is to combine these into a single valid JSON object with two keys: "rom" (romanization) and "transl" (the provided translation, aligned).
Your response must be a single valid JSON object. Output only the JSON object, no markdown or any extra formatting.

Rules for "rom" (Romanization):
1. From the original LRC, romanize any non-Latin script lyrics as they are sung (performance-style phonetics).
2. If a line in the original LRC is entirely in English or other Latin script, output only the timestamp for that line (e.g., "[00:12.34]").
3. If there were absolutely no need for romanization and/or translation, just put an empty string for "rom" and/or "transl".
4. For mixed Latin + non-Latin lines, romanize the non-Latin parts and keep the Latin parts as they are.
5. For instrumental lines, output only the timestamp.

Rules for "transl" (Translation Alignment):
1. Use the "Pre-existing English Translation" provided below. Your main job is to ALIGN its phrases with the timestamps from the original LRC.
2. If a line in the original LRC has no translatable content (e.g., it's instrumental or already English), output only the timestamp for that line in "transl".
3. If there were absolutely no need for romanization and/or translation for the whole thing, just put an empty string for "rom" and/or "transl".


General Rules:
- Escape newlines inside JSON strings as "\\n".
- Do not add any explanation — return only the raw JSON object.

Example output: {"rom":"[00:01.00] konnichiwa\\n[00:02.00]","transl":"[00:01.00] Hello\\n[00:02.00]"}                                                                             --
Handling a purely English line (as long as it doesnt conflict with rule number 3):
Original: [00:10.00]
rom: [00:10.00]
transl: [00:10.00]

Expected output for rule number 3 cases:
{"rom":"","transl":""}                                                                   --
`.trim(),
};

// ─── Trust proxy ──────────────────────────────────────────────────────────────

const tp = process.env.TRUST_PROXY;
if (tp !== undefined) {
	if (tp === 'true')                  app.set('trust proxy', true);
	else if (tp === 'false')            app.set('trust proxy', false);
	else if (!Number.isNaN(Number(tp))) app.set('trust proxy', Number(tp));
	else                                app.set('trust proxy', tp);
} else {
	app.set('trust proxy', true);
}

app.use(helmet());
app.use(cors());
app.use(express.json({ limit: '50kb' }));

// ─── Database ─────────────────────────────────────────────────────────────────

if (!process.env.TURSO_DATABASE_URL || !process.env.TURSO_AUTH_TOKEN) {
	throw new Error('FATAL: TURSO_DATABASE_URL or TURSO_AUTH_TOKEN is not defined.');
}

const db = createClient({
	url:       process.env.TURSO_DATABASE_URL,
	authToken: process.env.TURSO_AUTH_TOKEN,
});

// ─── Models / keys ────────────────────────────────────────────────────────────

const translationModels = process.env.MODEL_FALLBACK
	? process.env.MODEL_FALLBACK.split(',').map(s => s.trim()).filter(Boolean)
	: getProviderModels();

const MASTER_API_KEY = process.env.SERVER_MASTER_API_KEY || '';
const CLIENT_API_KEYS = (process.env.SERVER_API_KEYS || '')
	.split(',').map(k => k.trim()).filter(Boolean);


// ─── Middleware ───────────────────────────────────────────────────────────────

const apiLimiter = rateLimit({
	windowMs:        1 * 60 * 1000,
	limit:           10,
	standardHeaders: 'draft-7',
	legacyHeaders:   false,
	message:         'Too many requests from this IP. Current limits: 10 req/min',
});

function apiKeyMiddleware(req, res, next) {
	const key = req.headers['x-api-key']
		|| req.headers['authorization']?.replace(/^Bearer\s+/i, '');
	if (!MASTER_API_KEY) return next();
	if (!key)            return res.status(401).json({ error: 'API key required' });
	if (key === MASTER_API_KEY || CLIENT_API_KEYS.includes(key)) return next();
	return res.status(403).json({ error: 'Invalid API key' });
}

// ─── Misc helpers ─────────────────────────────────────────────────────────────

const responseCacheTtlMs = Number(process.env.TRANSLATION_CACHE_TTL_MS || 15 * 60 * 1000);

const TABLES = { plain: 'plain_results', synced: 'synced_results' };

function sha256(text) {
	return crypto.createHash('sha256').update(text).digest('hex');
}

function normalizeBool(v) {
	return v === true || v === 'true' || v === 1 || v === '1';
}

function toIntId(value) {
	const n = Number(value);
	return Number.isInteger(n) ? n : null;
}

function cleanText(value) {
	if (typeof value !== 'string') return '';
	return value.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function normalizeModelOutput(providerOutput) {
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

function buildPrompt({ title, artist, lrcText, humanTr }) {
	const prefix = humanTr ? serverConfig.humanTrIns : serverConfig.defaultIns;
	const parts  = [
		`Title: ${title || ''}`,
		`Artist: ${artist || ''}`,
		`LRC:\n${lrcText}`,
	];
	if (humanTr) parts.push(`Translation:\n${humanTr}`);
	return `${prefix}\n\n${parts.join('\n')}`;
}

/**
 * Build the canonical API response shape.
 *
 * {
 *   lrclib_id: number,
 *   isPlain:   boolean,
 *   plain:     { rom, transl } | null,
 *   isSynced:  boolean,
 *   synced:    { rom, transl } | null,
 * }
 *
 * A single translate/worker call only ever produces one type (plain XOR synced).
 * The /api/cached endpoint may return both if the DB has both; that is built
 * separately in fetchCachedTranslationById.
 */
function toApiResponse(lrclibId, row, syncedFlag) {
	const rom    = row?.rom    ?? null;
	const transl = row?.transl ?? null;
	return syncedFlag
		? { lrclib_id: lrclibId, isPlain: false, plain:  null,            isSynced: true,  synced: { rom, transl } }
		: { lrclib_id: lrclibId, isPlain: true,  plain:  { rom, transl }, isSynced: false, synced: null };
}

// ─── DB schema ────────────────────────────────────────────────────────────────

async function initSchema() {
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

// ─── DB helpers ───────────────────────────────────────────────────────────────

async function upsertTranslationIndex(textHash, lrclibId, syncedFlag) {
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

async function upsertSongMetadata(lrclibId, textHash) {
	await db.execute({
		sql:  `
			INSERT INTO song_metadata (lrclib_id, text_hash)
			VALUES (?, ?)
			ON CONFLICT(lrclib_id) DO UPDATE SET text_hash = excluded.text_hash
		`,
		args: [lrclibId, textHash],
	});
}

async function storeContentRow(lrclibId, syncedFlag, row) {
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

async function fetchContentRowById(lrclibId, syncedFlag) {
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

async function fetchAnySourceRowByHash(textHash, syncedFlag) {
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

async function fetchCachedTranslationByHash(textHash, syncedFlag) {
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

	// Cache and return the raw content row.
	// Callers (translate route + worker) read .rom and .transl directly;
	// they are NOT expecting the API response shape here.
	setCached(hotKey, sourceRow, responseCacheTtlMs);
	return sourceRow; // { lrclib_id, rom, transl }
}

async function fetchCachedTranslationById(lrclibId) {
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
		fetchContentRowById(lrclibId, true),
		fetchContentRowById(lrclibId, false),
	]);
	if (!plainRow && !syncedRow) return null;

	const payload = {
		lrclib_id: Number(lrclibId),
		isPlain:   !!plainRow,
		plain:     plainRow  ? { rom: plainRow.rom,  transl: plainRow.transl  } : null,
		isSynced:  !!syncedRow,
		synced:    syncedRow ? { rom: syncedRow.rom, transl: syncedRow.transl } : null,
	};
	// Cache under both keys — either one is a valid hot-path entry
	setCached(`id:plain:${lrclibId}`,  payload, responseCacheTtlMs);
	setCached(`id:synced:${lrclibId}`, payload, responseCacheTtlMs);
	return payload;
}

// ─── Translation helpers ──────────────────────────────────────────────────────

async function translateWithModel({ title, artist, lrcText, humanTr }) {
	const prompt     = buildPrompt({ title, artist, lrcText, humanTr });
	const providerOutput = await callProviders({
		prompt,
		modelFallbackList: translationModels,
		maxRetries:        Number(process.env.MODEL_MAX_RETRIES || 2),
	});
	return normalizeModelOutput(providerOutput); // pass the whole provider response for logging if error occurs
}

/**
 * Persist a finished translation to Turso + in-memory cache.
 * Shared by both the instant-cache-hit path (route) and the worker.
 */
async function persistTranslation(lrclibId, textHash, syncedFlag, storedRow) {
	await upsertSongMetadata(lrclibId, textHash);
	await upsertTranslationIndex(textHash, lrclibId, syncedFlag);
	await storeContentRow(lrclibId, syncedFlag, storedRow);

	const response = toApiResponse(lrclibId, storedRow, syncedFlag);
	const mode     = syncedFlag ? 'plain' : 'synced';

	// Store the raw content row under the hash key so that concurrent translate
	// requests can short-circuit without hitting the AI again.
	// We do NOT write to the id:* cache here — fetchCachedTranslationById owns
	// that key and builds the correct merged shape (with both plain+synced) from DB.
	setCached(`hash:${mode}:${textHash}`, { lrclib_id: lrclibId, ...storedRow }, responseCacheTtlMs);

	return response;
}

// ─── SSE client registry ──────────────────────────────────────────────────────
//
// Active SSE connections are stored here keyed by jobId.
// When a job finishes (either from the worker in this process or via Redis
// pub/sub from another instance), we push the final event and close each res.

/** @type {Map<string, Set<import('express').Response>>} */
const sseClients = new Map();

function deliverToSSEClients(jobId, data) {
	const clients = sseClients.get(jobId);
	if (!clients || clients.size === 0) return;
	const frame = `data: ${JSON.stringify(data)}\n\n`;
	for (const res of clients) {
		try { res.write(frame); res.end(); } catch { /* client already gone */ }
	}
	sseClients.delete(jobId);
}

// ─── Worker ───────────────────────────────────────────────────────────────────

async function processJob(jobId) {
	const job = await getJob(jobId);

	// Guard against duplicate dequeues or stale entries
	if (!job || job.status !== 'queued') return;

	await updateJobStatus(jobId, { status: 'processing' });

	let timedOut = false;

	const timeoutHandle = setTimeout(async () => {
		timedOut = true;
		console.warn(`[worker] Job ${jobId} timed out after ${JOB_TIMEOUT_MS} ms`);
		const update = await persistAndPublish(jobId, { status: 'timed_out' });
		deliverToSSEClients(jobId, update);
	}, JOB_TIMEOUT_MS);

	try {
		const { lrclibId, textHash, lrcText, title, artist, humanTr, syncedFlag } = job.payload;

		// Re-check DB cache — another request may have completed while we were queued
		const cached = await fetchCachedTranslationByHash(textHash, syncedFlag);
		let storedRow;

		if (cached) {
			storedRow = { rom: cached.rom ?? null, transl: cached.transl ?? null };
		} else {
			const translated = await translateWithModel({ title, artist, lrcText, humanTr });
			storedRow = {
				rom:    cleanText(translated.rom),
				transl: cleanText(translated.transl),
			};
		}

		if (timedOut) return; // timeout handler already ran; don't double-publish
		clearTimeout(timeoutHandle);

		const response = await persistTranslation(lrclibId, textHash, syncedFlag, storedRow);
		const update   = await persistAndPublish(jobId, { status: 'done', result: response });
		deliverToSSEClients(jobId, update);
		console.log(`[worker] Job ${jobId} done.`);

	} catch (err) {
		if (timedOut) return;
		clearTimeout(timeoutHandle);
		console.error(`[worker] Job ${jobId} failed:`, err.message);
		const update = await persistAndPublish(jobId, { status: 'failed', error: err.message });
		deliverToSSEClients(jobId, update);
	}
}

async function runWorker() {
	console.log('[worker] Ready, waiting for jobs...');
	while (true) {
		try {
			// BLPOP blocks until a job appears (second arg 0 = no timeout)
			const result = await workerRedis.blpop(JOB_QUEUE_KEY, 0);
			if (!result) continue;
			const [, jobId] = result;
			console.log(`[worker] Dequeued: ${jobId}`);
			// Fire-and-forget so the loop immediately re-blocks for the next job
			processJob(jobId).catch(err =>
				console.error(`[worker] Unhandled error for ${jobId}:`, err)
			);
		} catch (err) {
			console.error('[worker] Loop error:', err);
			await new Promise(r => setTimeout(r, 1000)); // back off before retrying
		}
	}
}

// ─── Redis pub/sub fan-out ────────────────────────────────────────────────────
//
// The worker calls deliverToSSEClients directly (same process). This subscriber
// handles the multi-instance case: job completes on instance A, SSE client is
// on instance B. Both paths ultimately converge on deliverToSSEClients.

subRedis.on('ready', () => {
	subRedis.psubscribe('lrc:job:done:*', (err) => {
		if (err) console.error('[sub] psubscribe error:', err);
		else     console.log('[sub] Subscribed to lrc:job:done:*');
	});
});

subRedis.on('pmessage', (_pattern, channel, message) => {
	const jobId = channel.slice('lrc:job:done:'.length);
	let data;
	try { data = JSON.parse(message); } catch { return; }
	deliverToSSEClients(jobId, data);
});

// ─── Routes ───────────────────────────────────────────────────────────────────

/**
 * POST /api/translate
 *
 * Flow:
 *   1. Validate input fields.
 *   2. Handle Idempotency-Key dedup.
 *   3. Re-check DB cache (may have been populated by a concurrent request).
 *      → 200 if hit.
 *   4. Enqueue job.
 *      → 202 Accepted { job_id, status, stream_url }
 */
app.post('/api/translate', apiKeyMiddleware, apiLimiter, async (req, res) => {
	const body       = req.body ?? {};
	const lrclibId   = toIntId(body.lrclib_id);
	const title      = typeof body.title      === 'string' ? body.title      : '';
	const artist     = typeof body.artist     === 'string' ? body.artist     : '';
	const lrcText    = typeof body.lrcText    === 'string' ? body.lrcText    : '';
	const syncedFlag  = normalizeBool(body.synced);
	const humanTr    = typeof body.humanTr    === 'string' ? body.humanTr    : '';

	// ── Input validation ──────────────────────────────────────────────────────

	if (lrclibId === null) {
		return res.status(400).json({
			error: 'lrclib_id is required and must be an integer.',
		});
	}
	if (!lrcText) {
		return res.status(400).json({ error: 'lrcText is required.' });
	}

	const normalizedLrc = cleanText(lrcText);
	const textHash      = sha256(normalizedLrc);
	const mode          = syncedFlag ? 'synced' : 'plain';
	const jobId         = `${mode}:${textHash}`;

	// ── Idempotency-Key dedup ─────────────────────────────────────────────────
	// Prevents the same slow AI job from being queued more than once if the
	// client retries before receiving the 202 response.

	const idempotencyKey = req.headers['idempotency-key'];
	if (idempotencyKey) {
		const storedJobId = await redis.get(idempKey(idempotencyKey)).catch(() => null);
		if (storedJobId) {
			const existing = await getJob(storedJobId);
			if (existing) {
				if (existing.status === 'done') {
					// Job already finished — return the result immediately
					return res.json(existing.result); // 200
				}
				return res.status(202).json({
					job_id:     storedJobId,
					status:     existing.status,
					stream_url: `/api/translate/jobs/${storedJobId}/stream`,
					message:    'Returning existing job for this Idempotency-Key.',
				});
			}
		}
		// Store jobId → idempotencyKey mapping for 24 h
		await redis.set(idempKey(idempotencyKey), jobId, 'EX', 86400).catch(() => null);
	}

	// ── Instant cache hit ─────────────────────────────────────────────────────
	// The client confirmed a miss moments ago via GET /api/cached, but a
	// concurrent request may have completed in the meantime.

	try {
		const cached = await fetchCachedTranslationByHash(textHash, syncedFlag);
		if (cached) {
			const response = await persistTranslation(lrclibId, textHash, syncedFlag, {
				rom:    cached.rom    ?? null,
				transl: cached.transl ?? null,
			});
			return res.json(response); // 200 — lucky concurrent hit
		}
	} catch (err) {
		console.error('[translate] Cache re-check failed:', err);
	}

	// ── Enqueue ───────────────────────────────────────────────────────────────

	let enqueueResult;
	try {
		enqueueResult = await enqueueJob(jobId, {
			lrclibId,
			textHash,
			lrcText: normalizedLrc,
			title,
			artist,
			humanTr,
			syncedFlag,
		});
	} catch (err) {
		console.error('[translate] Enqueue error:', err);
		return res.status(500).json({ error: 'Failed to queue translation job.' });
	}

	const { created, job } = enqueueResult;

	// 202 Accepted — the client should open stream_url to receive the result.
	return res.status(202).json({
		job_id:     jobId,
		status:     job.status,
		stream_url: `/api/translate/jobs/${jobId}/stream`,
		message:    created ? 'Translation job queued.' : 'Job already in progress.',
	});
});

/**
 * GET /api/translate/jobs/:job_id/stream
 *
 * Server-Sent Events endpoint. Client opens this after receiving a 202.
 * Emits a single "data" event with the job result (or error/timed_out state),
 * then closes the connection. A heartbeat comment keeps proxies from timing out.
 *
 * Event shapes:
 *   { status: 'queued' | 'processing', job_id }   ← initial ack
 *   { status: 'done', result: { rom, transl, … } } ← success
 *   { status: 'failed',    error: string }          ← AI error
 *   { status: 'timed_out' }                         ← worker timeout
 *   { status: 'not_found' }                         ← unknown job_id
 */
app.get('/api/translate/jobs/:job_id/stream', async (req, res) => {
	const { job_id: jobId } = req.params;

	res.setHeader('Content-Type',      'text/event-stream');
	res.setHeader('Cache-Control',     'no-cache');
	res.setHeader('Connection',        'keep-alive');
	res.setHeader('X-Accel-Buffering', 'no'); // disable nginx/Vercel proxy buffering
	res.flushHeaders();

	const send = (data) => {
		try { res.write(`data: ${JSON.stringify(data)}\n\n`); } catch { /* gone */ }
	};

	// ── Look up current state ─────────────────────────────────────────────────

	let job;
	try {
		job = await getJob(jobId);
	} catch {
		send({ status: 'error', error: 'Failed to look up job.' });
		return res.end();
	}

	if (!job) {
		send({ status: 'not_found' });
		return res.end();
	}

	// ── Already terminal — respond immediately ────────────────────────────────

	if (job.status === 'done') {
		send({ status: 'done', result: job.result });
		return res.end();
	}
	if (job.status === 'failed' || job.status === 'timed_out') {
		send(job);
		return res.end();
	}

	// ── Register for push notification ────────────────────────────────────────

	if (!sseClients.has(jobId)) sseClients.set(jobId, new Set());
	sseClients.get(jobId).add(res);

	// Acknowledge the connection and tell the client the current status
	send({ status: job.status, job_id: jobId });

	// Keep the connection alive through idle proxies
	const heartbeat = setInterval(() => {
		try { res.write(': heartbeat\n\n'); } catch { clearInterval(heartbeat); }
	}, 15_000);

	// Cleanup when the client disconnects early
	req.on('close', () => {
		clearInterval(heartbeat);
		const clients = sseClients.get(jobId);
		if (clients) {
			clients.delete(res);
			if (clients.size === 0) sseClients.delete(jobId);
		}
	});
});

/**
 * GET /api/cached/:lrclib_id
 * GET /cached/:lrclib_id
 *
 * Returns the cached translation when available.
 *
 * Responses:
 *   200 { ...translation, cached: true }
 *   404 {                 cached: false }
 */
async function cachedHandler(req, res) {
	const lrclibId = toIntId(req.params.lrclib_id);
	if (lrclibId === null) return res.sendStatus(400);

	try {
		const cached = await fetchCachedTranslationById(lrclibId);
		if (!cached) {
			return res.status(404).json({ cached: false });
		}
		return res.json({ ...cached, cached: true });
	} catch (err) {
		console.error('[cached] Lookup failed:', err);
		return res.status(500).json({ error: 'Failed to fetch cached translation' });
	}
}

app.get('/api/cached/:lrclib_id', cachedHandler);
app.get('/cached/:lrclib_id',     cachedHandler);

app.get('/status', (_req, res) => res.json({
	status:   'ok',
	uptime:   process.uptime(),
	memory:   process.memoryUsage(),
	database: 'Turso',
}));

app.get('/api/debug-ip', (req, res) => res.json({
	'your-real-ip':         req.ip,
	'forwarded-for-header': req.headers['x-forwarded-for'],
}));

app.get('/', (_req, res) => res.send('LRC Proxy & Translation Server'));

// ─── Boot ─────────────────────────────────────────────────────────────────────

await initSchema();

await connectRedis();
console.log('[redis] All clients connected.');

runWorker(); // background loop — intentionally not awaited

const server = app.listen(port, () => {
	console.log(`Server running on port ${port}`);
	console.log('Connected to Turso DB.');
});

process.on('SIGINT', () => {
	console.log('\nShutting down...');
	server.close(() => {
		db.close();
		redis.quit();
		workerRedis.quit();
		subRedis.quit();
		process.exit(0);
	});
});
