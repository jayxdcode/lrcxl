import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import app from '../../src/app.js';

// Mock the middleware directly on the app if possible, or mock the module
vi.mock('../../src/app.js', async () => {
	const actual = await vi.importActual('../../src/app.js');
	return {
		...actual,
		apiKeyMiddleware: vi.fn((req, res, next) => next()),
	};
});

// Mock dependencies that are imported in apiRoutes.js
vi.mock('../../src/utils/queue.js', () => ({
	redis: {
		get: vi.fn(),
		set: vi.fn(),
	},
	getJob: vi.fn(),
	enqueueJob: vi.fn(),
	idempKey: vi.fn(k => `idemp:${k}`),
}));

vi.mock('../../src/services/translation.js', () => ({
	fetchCachedTranslationByHash: vi.fn(),
	fetchCachedTranslationById: vi.fn(),
	persistTranslation: vi.fn(),
}));

vi.mock('../../src/worker/index.js', () => ({
	sseClients: new Map(),
}));

// We need to import the routes so they are registered on the app
import '../../src/routes/apiRoutes.js';

describe('API Routes', () => {
	describe('GET /', () => {
		it('should return welcome message', async () => {
			const res = await request(app).get('/');
			expect(res.status).toBe(200);
			expect(res.text).toBe('LRC Proxy & Translation Server');
		});
	});

	describe('GET /status', () => {
		it('should return 200 and ok status', async () => {
			const res = await request(app).get('/status');
			expect(res.status).toBe(200);
			expect(res.body.status).toBe('ok');
			expect(res.body).toHaveProperty('uptime');
		});
	});

	describe('GET /api/debug-ip', () => {
		it('should return IP information', async () => {
			const res = await request(app).get('/api/debug-ip');
			expect(res.status).toBe(200);
			expect(res.body).toHaveProperty('your-real-ip');
		});
	});

	describe('POST /api/translate', () => {
		it('should return 400 if lrclib_id is missing', async () => {
			const res = await request(app)
				.post('/api/translate')
				.send({ lrcText: 'test' });
			expect(res.status).toBe(400);
			expect(res.body.error).toContain('lrclib_id');
		});
	});

	describe('GET /api/cached/:id', () => {
		it('should return 404 if not found', async () => {
			const { fetchCachedTranslationById } = await import('../../src/services/translation.js');
			fetchCachedTranslationById.mockResolvedValue(null);

			const res = await request(app).get('/api/cached/123');
			expect(res.status).toBe(404);
			expect(res.body.cached).toBe(false);
		});

		it('should return 200 if found', async () => {
			const { fetchCachedTranslationById } = await import('../../src/services/translation.js');
			fetchCachedTranslationById.mockResolvedValue({ lrclib_id: 123, cached: true });

			const res = await request(app).get('/api/cached/123');
			expect(res.status).toBe(200);
			expect(res.body.lrclib_id).toBe(123);
			expect(res.body.cached).toBe(true);
		});
	});
});
