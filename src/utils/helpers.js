import crypto from 'crypto';

export function sha256(text) {
	return crypto.createHash('sha256').update(text).digest('hex');
}

export function normalizeBool(v) {
	return v === true || v === 'true' || v === 1 || v === '1';
}

export function toIntId(value) {
	if (value === null || value === undefined || value === '') return null;
	const n = Number(value);
	return Number.isInteger(n) ? n : null;
}

export function cleanText(value) {
	if (typeof value !== 'string') return '';
	return value.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}
