import { describe, it, expect, vi, beforeEach } from 'vitest';
import { 
	normalizeModelOutput, 
	buildPrompt, 
	toApiResponse 
} from '../../src/services/translation.js';

describe('Translation Service', () => {
	describe('normalizeModelOutput', () => {
		it('should correctly normalize valid model output', () => {
			const providerOutput = {
				model: 'test-model',
				parsed: { rom: 'romanized', transl: 'translated' },
				rawContent: '{}'
			};
			const result = normalizeModelOutput(providerOutput);
			expect(result).toEqual({ rom: 'romanized', transl: 'translated' });
		});

		it('should handle alternative field names like synced/plain', () => {
			const providerOutput = {
				model: 'test-model',
				parsed: { synced: 'rom-content', plain: 'transl-content' },
				rawContent: '{}'
			};
			const result = normalizeModelOutput(providerOutput);
			expect(result).toEqual({ rom: 'rom-content', transl: 'transl-content' });
		});

		it('should throw error if both rom and transl are missing', () => {
			const providerOutput = {
				model: 'test-model',
				parsed: {},
				rawContent: '{}'
			};
			expect(() => normalizeModelOutput(providerOutput)).toThrow('Model response missing rom/transl fields');
		});
	});

	describe('buildPrompt', () => {
		it('should include title and artist in the prompt', () => {
			const prompt = buildPrompt({ title: 'Song', artist: 'Artist', lrcText: 'LRC' });
			expect(prompt).toContain('Title: Song');
			expect(prompt).toContain('Artist: Artist');
			expect(prompt).toContain('LRC:\nLRC');
		});

		it('should include human translation if provided', () => {
			const prompt = buildPrompt({ title: 'T', artist: 'A', lrcText: 'L', humanTr: 'HT' });
			expect(prompt).toContain('Translation:\nHT');
		});
	});

	describe('toApiResponse', () => {
		it('should format synced response correctly', () => {
			const row = { rom: 'R', transl: 'T' };
			const result = toApiResponse(123, row, true);
			expect(result).toEqual({
				lrclib_id: 123,
				isPlain: false,
				plain: null,
				isSynced: true,
				synced: { rom: 'R', transl: 'T' }
			});
		});

		it('should format plain response correctly', () => {
			const row = { rom: 'R', transl: 'T' };
			const result = toApiResponse(123, row, false);
			expect(result).toEqual({
				lrclib_id: 123,
				isPlain: true,
				plain: { rom: 'R', transl: 'T' },
				isSynced: false,
				synced: null
			});
		});
	});
});
