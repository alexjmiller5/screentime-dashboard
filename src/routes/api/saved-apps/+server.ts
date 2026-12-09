// Cloudflare Access protects this route. The existing dashboard credential
// carries only its archive grants and the preset's read and conditional edit grants.
import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { env as privateEnv } from '$env/dynamic/private';
import { parseBundleIds, type SavedAppsRevision } from '$lib/viz/saved-apps';

const table = 'screentime_saved_apps';
const id = 'saved-apps';
const headers = { 'cache-control': 'private, no-store' };
const unavailable = () => json({ error: 'Saved apps are unavailable.' }, { status: 503, headers });

function readRevision(value: unknown): SavedAppsRevision | null {
	const validDate = (date: unknown): date is string =>
		typeof date === 'string' &&
		/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(date) &&
		Number.isFinite(Date.parse(date));
	if (!value || typeof value !== 'object') return null;
	const { updated_at, hub_at } = value as Partial<SavedAppsRevision>;
	return validDate(updated_at) && (hub_at === null || validDate(hub_at))
		? { updated_at, hub_at }
		: null;
}

const somaRequest = (
	platform: App.Platform | undefined,
	fetchFn: typeof fetch,
	path: string,
	body: object
) => {
	const env = { ...privateEnv, ...platform?.env } as {
		SOMA_HUB_URL?: string;
		SOMA_HUB_TOKEN?: string;
	};
	if (!env.SOMA_HUB_URL || !env.SOMA_HUB_TOKEN) return null;
	return fetchFn(new URL('/v1/rows/' + path, env.SOMA_HUB_URL).href, {
		method: 'POST',
		headers: {
			authorization: `Bearer ${env.SOMA_HUB_TOKEN}`,
			'content-type': 'application/json',
			'user-agent': 'screentime-dashboard/1.0'
		},
		body: JSON.stringify(body),
		redirect: 'manual',
		signal: AbortSignal.timeout(5000)
	});
};

export const GET: RequestHandler = async ({ platform, fetch }) => {
	try {
		const response = await somaRequest(platform, fetch, 'pull', {
			table,
			columns: ['id', 'bundle_ids', 'updated_at', 'hub_at', 'deleted_at'],
			where: { id },
			limit: 1
		});
		// Archive-only enrollments and local installations retain the local preset.
		if (!response || response.status === 403)
			return json({ error: 'Soma Saved Apps is not configured.' }, { status: 501, headers });
		if (!response.ok) {
			console.warn('Soma Saved Apps read returned HTTP', response.status);
			return unavailable();
		}
		const { rows } = (await response.json()) as { rows?: Record<string, unknown>[] };
		const row = rows?.[0];
		if (row?.id !== id || row.deleted_at !== null) return unavailable();
		const bundleIds =
			typeof row.bundle_ids === 'string' && parseBundleIds(JSON.parse(row.bundle_ids));
		const revision = readRevision(row);
		return bundleIds && revision ? json({ bundleIds, revision }, { headers }) : unavailable();
	} catch (error) {
		console.warn('Soma Saved Apps request failed', error instanceof Error ? error.name : 'unknown');
		return unavailable();
	}
};

export const PUT: RequestHandler = async ({ platform, request, fetch }) => {
	const input = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	const bundleIds = parseBundleIds(input?.bundleIds);
	const revision = readRevision(input?.revision);
	if (!bundleIds?.length || !revision)
		return json({ error: 'Choose valid apps and sites.' }, { status: 400, headers });
	try {
		const response = await somaRequest(platform, fetch, 'patch', {
			table,
			id,
			values: { bundle_ids: JSON.stringify(bundleIds) },
			expected_revision: revision
		});
		if (response?.status === 409)
			return json({ error: 'Saved apps changed on another device.' }, { status: 409, headers });
		if (!response?.ok) return unavailable();
		const result = (await response.json()) as Record<string, unknown>;
		const savedRevision = readRevision(result.revision);
		return result.id === id && savedRevision
			? json({ bundleIds, revision: savedRevision }, { headers })
			: unavailable();
	} catch (error) {
		console.warn('Soma Saved Apps request failed', error instanceof Error ? error.name : 'unknown');
		return unavailable();
	}
};
