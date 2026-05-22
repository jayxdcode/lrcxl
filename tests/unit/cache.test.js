import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getCached, setCached } from '../../src/utils/cache.js';

describe('Cache Utility', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('should store and retrieve data', () => {
		setCached('test-key', { foo: 'bar' }, 1000);
		expect(getCached('test-key')).toEqual({ foo: 'bar' });
	});

	it('should return null for non-existent keys', () => {
		expect(getCached('missing')).toBe(null);
	});

	it('should expire entries after TTL', () => {
		setCached('expire-me', 'data', 1000);
		expect(getCached('expire-me')).toBe('data');

		// Advance time by 1001ms
		vi.advanceTimersByTime(1001);

		expect(getCached('expire-me')).toBe(null);
	});

	it('should overwrite existing keys', () => {
		setCached('key', 'first', 1000);
		setCached('key', 'second', 1000);
		expect(getCached('key')).toBe('second');
	});
});
