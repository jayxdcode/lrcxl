import { describe, it, expect } from 'vitest';
import { sha256, normalizeBool, toIntId, cleanText } from '../../src/utils/helpers.js';

describe('Helpers Utility', () => {
	describe('sha256', () => {
		it('should generate a valid sha256 hash', () => {
			const text = 'hello world';
			const hash = sha256(text);
			expect(hash).toBe('b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9');
		});

		it('should return different hashes for different inputs', () => {
			expect(sha256('a')).not.toBe(sha256('b'));
		});
	});

	describe('normalizeBool', () => {
		it('should return true for truthy values', () => {
			expect(normalizeBool(true)).toBe(true);
			expect(normalizeBool('true')).toBe(true);
			expect(normalizeBool(1)).toBe(true);
			expect(normalizeBool('1')).toBe(true);
		});

		it('should return false for falsy values', () => {
			expect(normalizeBool(false)).toBe(false);
			expect(normalizeBool('false')).toBe(false);
			expect(normalizeBool(0)).toBe(false);
			expect(normalizeBool('0')).toBe(false);
			expect(normalizeBool(null)).toBe(false);
			expect(normalizeBool(undefined)).toBe(false);
		});
	});

	describe('toIntId', () => {
		it('should convert valid integers', () => {
			expect(toIntId(123)).toBe(123);
			expect(toIntId('456')).toBe(456);
		});

		it('should return null for invalid integers', () => {
			expect(toIntId('abc')).toBe(null);
			expect(toIntId(12.34)).toBe(null);
			expect(toIntId(null)).toBe(null);
		});
	});

	describe('cleanText', () => {
		it('should normalize line endings to \n', () => {
			const input = 'line1\r\nline2\rline3';
			expect(cleanText(input)).toBe('line1\nline2\nline3');
		});

		it('should handle empty strings', () => {
			expect(cleanText('')).toBe('');
			expect(cleanText(null)).toBe('');
		});
	});
});
