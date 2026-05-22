import 'dotenv/config';
import app from './src/app.js';
import { initSchema, db } from './src/db/client.js';
import { connectRedis, subRedis, redis, workerRedis } from './src/utils/queue.js';
import { runWorker, deliverToSSEClients } from './src/worker/index.js';
import './src/routes/apiRoutes.js';

const port = Number(process.env.LRX_BACKEND_PORT || 3000);

// ─── Redis pub/sub fan-out ────────────────────────────────────────────────────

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

// ─── Boot ─────────────────────────────────────────────────────────────────────

await initSchema();

await connectRedis();
console.log('[redis] All clients connected.');

runWorker(); // background loop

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
