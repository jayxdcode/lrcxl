import { 
	getJob, 
	updateJobStatus, 
	persistAndPublish, 
	workerRedis, 
	JOB_QUEUE_KEY, 
	JOB_TIMEOUT_MS 
} from '../utils/queue.js';
import { 
	fetchCachedTranslationByHash, 
	translateWithModel, 
	persistTranslation 
} from '../services/translation.js';
import { cleanText } from '../utils/helpers.js';

const sseClients = new Map();

export function deliverToSSEClients(jobId, data) {
	const clients = sseClients.get(jobId);
	if (!clients || clients.size === 0) return;
	const frame = `data: ${JSON.stringify(data)}\n\n`;
	for (const res of clients) {
		try { res.write(frame); res.end(); } catch { /* client already gone */ }
	}
	sseClients.delete(jobId);
}

export { sseClients };

async function processJob(jobId) {
	const job = await getJob(jobId);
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

		if (timedOut) return;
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

export async function runWorker() {
	console.log('[worker] Ready, waiting for jobs...');
	while (true) {
		try {
			const result = await workerRedis.blpop(JOB_QUEUE_KEY, 0);
			if (!result) continue;
			const [, jobId] = result;
			console.log(`[worker] Dequeued: ${jobId}`);
			processJob(jobId).catch(err =>
				console.error(`[worker] Unhandled error for ${jobId}:`, err)
			);
		} catch (err) {
			console.error('[worker] Loop error:', err);
			await new Promise(r => setTimeout(r, 1000));
		}
	}
}
