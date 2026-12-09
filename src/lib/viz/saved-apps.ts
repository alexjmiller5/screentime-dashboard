import { appName } from './format';

export function readSavedApps(saved: unknown, picked: unknown): string[] {
	const valid = (value: unknown): value is string[] =>
		Array.isArray(value) && value.every((v) => typeof v === 'string' && v.length > 0);
	return [...new Set(valid(saved) ? saved : valid(picked) ? picked : [])];
}

export function isSavedAppsActive(
	picked: string[],
	saved: string[],
	excludedDevices: string[],
	bucket: string
): boolean {
	return (
		saved.length > 0 &&
		picked.length === saved.length &&
		saved.every((app) => picked.includes(app)) &&
		excludedDevices.length === 0 &&
		bucket === 'day'
	);
}

export interface SavedAppsRevision {
	updated_at: string;
	hub_at: string | null;
}

export interface SavedAppsPreset {
	bundleIds: string[];
	revision: SavedAppsRevision;
}

export function parseBundleIds(value: unknown): string[] | null {
	if (
		!Array.isArray(value) ||
		value.length > 2000 ||
		!value.every((id) => typeof id === 'string' && /^[^\s\u0000-\u001f\u007f]{1,255}$/u.test(id))
	)
		return null;
	return [...new Set<string>(value)].sort();
}

export function resolveSavedApps(keys: string[], historyBundleIds: Iterable<string>) {
	const groups = new Map(keys.map((key) => [key, new Set<string>()]));
	for (const id of historyBundleIds) groups.get(appName(id))?.add(id);
	return {
		bundleIds: [...new Set([...groups.values()].flatMap((ids) => [...ids]))].sort(),
		grouped: keys.filter((key) => groups.get(key)!.size > 1),
		unmatched: keys.filter((key) => groups.get(key)!.size === 0)
	};
}

export function selectedAppName(bundleId: string, exact: ReadonlySet<string> | null): string {
	return exact && !exact.has(bundleId) ? '' : appName(bundleId);
}
