import app, { apiLimiter, apiKeyMiddleware } from '../app.js';
import { 
	sha256, 
	toIntId, 
	normalizeBool, 
	cleanText 
} from '../utils/helpers.js';
import { 
	fetchCachedTranslationByHash, 
	fetchCachedTranslationById, 
	persistTranslation 
} from '../services/translation.js';
import { redis, getJob, enqueueJob, idempKey } from '../utils/queue.js';
import { sseClients } from '../worker/index.js';

app.post('/api/translate', apiKeyMiddleware, apiLimiter, async (req, res) => {
	const body       = req.body ?? {};
	const lrclibId   = toIntId(body.lrclib_id);
	const title      = typeof body.title      === 'string' ? body.title      : '';
	const artist     = typeof body.artist     === 'string' ? body.artist     : '';
	const lrcText    = typeof body.lrcText    === 'string' ? body.lrcText    : '';
	const syncedFlag  = normalizeBool(body.synced);
	const humanTr    = typeof body.humanTr    === 'string' ? body.humanTr    : '';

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

	const idempotencyKey = req.headers['idempotency-key'];
	if (idempotencyKey) {
		const storedJobId = await redis.get(idempKey(idempotencyKey)).catch(() => null);
		if (storedJobId) {
			const existing = await getJob(storedJobId);
			if (existing) {
				if (existing.status === 'done') {
					return res.json(existing.result);
				}
				return res.status(202).json({
					job_id:     storedJobId,
					status:     existing.status,
					stream_url: `/api/translate/jobs/${storedJobId}/stream`,
					message:    'Returning existing job for this Idempotency-Key.',
				});
			}
		}
		await redis.set(idempKey(idempotencyKey), jobId, 'EX', 86400).catch(() => null);
	}

	try {
		const cached = await fetchCachedTranslationByHash(textHash, syncedFlag);
		if (cached) {
			const response = await persistTranslation(lrclibId, textHash, syncedFlag, {
				rom:    cached.rom    ?? null,
				transl: cached.transl ?? null,
			});
			return res.json(response);
		}
	} catch (err) {
		console.error('[translate] Cache re-check failed:', err);
	}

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

	return res.status(202).json({
		job_id:     jobId,
		status:     job.status,
		stream_url: `/api/translate/jobs/${jobId}/stream`,
		message:    created ? 'Translation job queued.' : 'Job already in progress.',
	});
});

app.get('/api/translate/jobs/:job_id/stream', async (req, res) => {
	const { job_id: jobId } = req.params;

	res.setHeader('Content-Type',      'text/event-stream');
	res.setHeader('Cache-Control',     'no-cache');
	res.setHeader('Connection',        'keep-alive');
	res.setHeader('X-Accel-Buffering', 'no');
	res.flushHeaders();

	const send = (data) => {
		try { res.write(`data: ${JSON.stringify(data)}\n\n`); } catch { /* gone */ }
	};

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

	if (job.status === 'done') {
		send({ status: 'done', result: job.result });
		return res.end();
	}
	if (job.status === 'failed' || job.status === 'timed_out') {
		send(job);
		return res.end();
	}

	if (!sseClients.has(jobId)) sseClients.set(jobId, new Set());
	sseClients.get(jobId).add(res);

	send({ status: job.status, job_id: jobId });

	const heartbeat = setInterval(() => {
		try { res.write(': heartbeat\n\n'); } catch { clearInterval(heartbeat); }
	}, 15_000);

	req.on('close', () => {
		clearInterval(heartbeat);
		const clients = sseClients.get(jobId);
		if (clients) {
			clients.delete(res);
			if (clients.size === 0) sseClients.delete(jobId);
		}
	});
});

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
