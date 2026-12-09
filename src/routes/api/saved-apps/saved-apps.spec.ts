import { afterEach, expect, it, vi } from 'vitest';
import { GET, PUT } from './+server';

const revision = {
	updated_at: '2026-12-01T00:00:00.000Z',
	hub_at: '2026-12-01T00:00:01.000Z'
};
const nextRevision = {
	updated_at: '2026-12-02T00:00:00.000Z',
	hub_at: '2026-12-02T00:00:01.000Z'
};
const url = 'https://example.test/api/saved-apps';
const platform = { env: { SOMA_HUB_URL: 'https://hub.example.test', SOMA_HUB_TOKEN: 'fixture' } };
const event = (body?: unknown) =>
	({
		platform,
		fetch: (...args: Parameters<typeof fetch>) => fetch(...args),
		request: new Request(
			url,
			body === undefined
				? undefined
				: {
						method: 'PUT',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify(body)
					}
		)
	}) as unknown as Parameters<typeof GET>[0];

afterEach(() => vi.unstubAllGlobals());

it('reads only the live preset row and prevents shared caching', async () => {
	const fetch = vi.fn(async (_url: string, init: RequestInit) => {
		expect(JSON.parse(String(init.body))).toEqual({
			table: 'screentime_saved_apps',
			columns: ['id', 'bundle_ids', 'updated_at', 'hub_at', 'deleted_at'],
			where: { id: 'saved-apps' },
			limit: 1
		});
		expect(new Headers(init.headers).get('Authorization')).toBe('Bearer fixture');
		return Response.json({
			rows: [
				{ id: 'saved-apps', deleted_at: null, bundle_ids: '["web:example.test"]', ...revision }
			]
		});
	});
	vi.stubGlobal('fetch', fetch);
	const response = await GET(event());
	expect(response.headers.get('cache-control')).toBe('private, no-store');
	expect(await response.json()).toEqual({ bundleIds: ['web:example.test'], revision });
	expect(String(fetch.mock.calls[0][0])).toBe('https://hub.example.test/v1/rows/pull');
});

it('updates the preset using its exact revision and surfaces a stale edit', async () => {
	let current = revision;
	const fetch = vi.fn(async (url: string, init: RequestInit) => {
		expect(String(url)).toBe('https://hub.example.test/v1/rows/patch');
		const body = JSON.parse(String(init.body));
		expect(body.id).toBe('saved-apps');
		expect(body.table).toBe('screentime_saved_apps');
		expect(body.values).toEqual({ bundle_ids: '["org.sample.editor","web:example.test"]' });
		if (body.expected_revision.updated_at !== current.updated_at) {
			return Response.json({ error: 'revision_conflict' }, { status: 409 });
		}
		expect(body.expected_revision).toEqual(current);
		current = nextRevision;
		return Response.json({ id: 'saved-apps', revision: current });
	});
	vi.stubGlobal('fetch', fetch);
	const data = { bundleIds: ['web:example.test', 'org.sample.editor'], revision };
	const response = await PUT(event(data));
	expect(await response.json()).toEqual({
		bundleIds: ['org.sample.editor', 'web:example.test'],
		revision: nextRevision
	});
	expect((await PUT(event(data))).status).toBe(409);
	expect(fetch).toHaveBeenCalledTimes(2);
});

it('rejects malformed input and distinguishes a missing row from an empty initialized list', async () => {
	const fetch = vi.fn(async () => Response.json({ rows: [] }));
	vi.stubGlobal('fetch', fetch);
	expect((await PUT(event({ bundleIds: [''], revision }))).status).toBe(400);
	expect(fetch).not.toHaveBeenCalled();
	expect((await GET(event())).status).toBe(503);
	fetch.mockResolvedValueOnce(
		Response.json({ rows: [{ id: 'saved-apps', deleted_at: null, bundle_ids: '[]', ...revision }] })
	);
	expect(await (await GET(event())).json()).toEqual({ bundleIds: [], revision });
});

it('leaves browser-local saves available for an archive-only enrollment', async () => {
	vi.stubGlobal(
		'fetch',
		vi.fn(async () => Response.json({ error: 'insufficient scope' }, { status: 403 }))
	);
	expect((await GET(event())).status).toBe(501);
});
