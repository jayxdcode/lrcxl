import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';

const app = express();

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

export const apiLimiter = rateLimit({
	windowMs:        1 * 60 * 1000,
	limit:           10,
	standardHeaders: 'draft-7',
	legacyHeaders:   false,
	message:         'Too many requests from this IP. Current limits: 10 req/min',
});

const MASTER_API_KEY = process.env.SERVER_MASTER_API_KEY || '';
const CLIENT_API_KEYS = (process.env.SERVER_API_KEYS || '')
	.split(',').map(k => k.trim()).filter(Boolean);

export function apiKeyMiddleware(req, res, next) {
	const key = req.headers['x-api-key']
		|| req.headers['authorization']?.replace(/^Bearer\s+/i, '');
	if (!MASTER_API_KEY) return next();
	if (!key)            return res.status(401).json({ error: 'API key required' });
	if (key === MASTER_API_KEY || CLIENT_API_KEYS.includes(key)) return next();
	return res.status(403).json({ error: 'Invalid API key' });
}

export default app;
