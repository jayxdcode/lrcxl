import Redis from 'ioredis';

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';

const redisOptions = {
	lazyConnect: true,
	enableReadyCheck: true,
	retryStrategy: (times) => Math.min(times * 200, 2000),
};

/**
 * Main client — get/set/rpush/publish/etc.
 * Do NOT use for blocking commands (BLPOP) or subscriptions.
 */
export const redis = new Redis(REDIS_URL, redisOptions);

/**
 * Dedicated client for BLPOP inside the worker loop.
 * Blocking commands must not share a connection with regular ops.
 */
export const workerRedis = new Redis(REDIS_URL, {
	...redisOptions,
	maxRetriesPerRequest: null, // retry forever — worker must not give up
});

/**
 * Dedicated client for PSUBSCRIBE (SSE fan-out).
 * A connection in subscriber mode can only issue (p)subscribe commands.
 */
export const subRedis = new Redis(REDIS_URL, {
	...redisOptions,
	maxRetriesPerRequest: null,
});

// ─── Constants ────────────────────────────────────────────────────────────────

export const JOB_QUEUE_KEY   = 'lrc:jobs:queue';
export const JOB_TTL_SECONDS = Number(process.env.JOB_TTL_SECONDS  || 3600);  // 1 h
export const JOB_TIMEOUT_MS  = Number(process.env.JOB_TIMEOUT_MS   || 60000); // 60 s

// ─── Key / channel helpers ────────────────────────────────────────────────────

export const jobKey      = (jobId) => `lrc:job:${jobId}`;
export const jobChannel  = (jobId) => `lrc:job:done:${jobId}`;
export const idempKey    = (key)   => `lrc:idempotency:${key}`;

// ─── Job CRUD ─────────────────────────────────────────────────────────────────

/** @returns {Promise<object|null>} */
export async function getJob(jobId) {
	const raw = await redis.get(jobKey(jobId));
	if (!raw) return null;
	try { return JSON.parse(raw); } catch { return null; }
}

/** @returns {Promise<void>} */
export async function setJob(jobId, data) {
	await redis.set(jobKey(jobId), JSON.stringify(data), 'EX', JOB_TTL_SECONDS);
}

/**
 * Merge a patch into the stored job record.
 * @returns {Promise<object>} The updated record.
 */
export async function updateJobStatus(jobId, patch) {
	const job = await getJob(jobId);
	const updated = { ...(job ?? {}), ...patch, updatedAt: Date.now() };
	await setJob(jobId, updated);
	return updated;
}

// ─── Queue operations ─────────────────────────────────────────────────────────

/**
 * Attempt to enqueue a job. Idempotent: if a job with the same `jobId` is
 * already queued or processing, it is NOT re-queued.
 *
 * @param {string}  jobId
 * @param {object}  payload   — arbitrary data the worker needs
 * @returns {Promise<{ created: boolean, job: object }>}
 */
export async function enqueueJob(jobId, payload) {
	const existing = await getJob(jobId);

	if (existing && (existing.status === 'queued' || existing.status === 'processing')) {
		return { created: false, job: existing };
	}

	const job = {
		jobId,
		status:    'queued',
		payload,
		createdAt: Date.now(),
		updatedAt: Date.now(),
	};

	await setJob(jobId, job);
	await redis.rpush(JOB_QUEUE_KEY, jobId);
	return { created: true, job };
}

// ─── Pub/sub helpers ──────────────────────────────────────────────────────────

/**
 * Persist `update` into the job record *and* publish it on the job channel.
 * Used by the worker so SSE subscribers get the final state.
 */
export async function persistAndPublish(jobId, patch) {
	const updated = await updateJobStatus(jobId, patch);
	await redis.publish(jobChannel(jobId), JSON.stringify(updated));
	return updated;
}

// ─── Connect ─────────────────────────────────────────────────────────────────

/** Call once at startup to open all three connections. */
export async function connectRedis() {
	await Promise.all([
		redis.connect(),
		workerRedis.connect(),
		subRedis.connect(),
	]);
}
