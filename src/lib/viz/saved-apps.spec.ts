import { describe, expect, it } from 'vitest';
import { readSavedApps, isSavedAppsActive, resolveSavedApps, selectedAppName } from './saved-apps';

describe('saved app selection', () => {
	it('captures an existing selection and validates saved preferences', () => {
		expect(readSavedApps(undefined, ['app-a', 'site.example'])).toEqual(['app-a', 'site.example']);
		expect(readSavedApps(['app-a', 'app-a'], [])).toEqual(['app-a']);
		expect(readSavedApps([42], ['app-b'])).toEqual(['app-b']);
	});
	it('is active only for the exact selection, all devices, and daily buckets', () => {
		expect(isSavedAppsActive(['b', 'a'], ['a', 'b'], [], 'day')).toBe(true);
		expect(isSavedAppsActive(['a'], ['a', 'b'], [], 'day')).toBe(false);
		expect(isSavedAppsActive(['a'], ['a'], ['device'], 'day')).toBe(false);
		expect(isSavedAppsActive(['a'], ['a'], [], 'week')).toBe(false);
		expect(isSavedAppsActive([], [], [], 'day')).toBe(false);
	});
});

it('resolves every raw ID from a shared picker group and leaves unknown keys visible', () => {
	expect(
		resolveSavedApps(
			['Chrome', 'docs.example', 'Missing'],
			['com.google.chrome.ios', 'web:docs.example', 'com.google.chrome', 'com.google.chrome']
		)
	).toEqual({
		bundleIds: ['com.google.chrome', 'com.google.chrome.ios', 'web:docs.example'],
		grouped: ['Chrome'],
		unmatched: ['Missing']
	});
});

it('recalls by exact ID even when another installed app has the same display key', () => {
	const exact = new Set(['org.alpha.editor']);
	expect(selectedAppName('org.alpha.editor', exact)).toBe('Editor');
	expect(selectedAppName('org.beta.editor', exact)).toBe('');
	expect(selectedAppName('org.beta.editor', null)).toBe('Editor');
});
