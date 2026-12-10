import { afterEach, expect, it, vi } from 'vitest';
import { DELETE, GET, POST, PUT } from './+server';

const original = {
	id: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
	date: '2030-01-15',
	title: 'Example event'
};
const generated = '84083cdfb3ed5d61b921a005213757d8';
const revision = { updated_at: '2030-01-15T00:00:00.000Z', hub_at: '2030-01-15T00:00:00.001Z' };
const later = { updated_at: '2030-01-16T00:00:00.000Z', hub_at: '2030-01-16T00:00:00.001Z' };
const revisionString = `${revision.updated_at}/${revision.hub_at}`;
const event = (method: string, body?: unknown) =>
	({
		platform: {
			env: {
				SOMA_HUB_URL: 'https://soma.example',
				SOMA_MARKER_HUB_TOKEN: 'fixture-marker-token',
				SOMA_HUB_TOKEN: 'fixture-read-token',
				SOMA_MARKER_BACKEND: 'soma',
				DB: { prepare: () => ({ first: async () => ({ id: original.id, expiresAt: null }) }) }
			}
		},
		url: new URL('https://dashboard.example/api/markers'),
		request: new Request('https://dashboard.example/api/markers', {
			method,
			headers: { origin: 'https://dashboard.example', 'content-type': 'application/json' },
			...(body ? { body: JSON.stringify(body) } : {})
		})
	}) as unknown as Parameters<typeof GET>[0];

const fakeHub = (reply: (route: string, body: Record<string, unknown>) => Response) => {
	const fetch = vi.fn(async (input: URL, init: RequestInit) => {
		expect(input.origin).toBe('https://soma.example');
		expect(init.redirect).toBe('manual');
		expect(new Headers(init.headers).get('authorization')).toBe('Bearer fixture-marker-token');
		return reply(input.pathname, init.body ? JSON.parse(String(init.body)) : {});
	});
	vi.stubGlobal('fetch', fetch);
	return fetch;
};

afterEach(() => vi.unstubAllGlobals());

it('reads only Screentime marker columns and hides consumed IDs', async () => {
	fakeHub((route, body) => {
		expect(route).toBe('/v1/rows/pull');
		expect(body.table).toBe('screentime_markers');
		expect(body.columns).toEqual(['id', 'date', 'title', 'deleted_at', 'updated_at', 'hub_at']);
		return Response.json({
			rows: [
				{ ...original, ...revision, deleted_at: null },
				{ id: generated, ...revision, deleted_at: later.updated_at }
			],
			next_cursor: null
		});
	});
	const response = await GET(event('GET'));
	expect(await response.json()).toEqual({
		markers: [{ ...original, revision: revisionString }],
		storage: 'soma'
	});
});

it('protects legacy deleted IDs before creating a new Soma marker', async () => {
	const fetch = fakeHub((route, body) => {
		expect(route).toBe('/v1/rows/pull');
		expect(body.where).toEqual({ id: original.id });
		return Response.json({
			rows: [{ id: original.id, ...revision, deleted_at: later.updated_at }]
		});
	});
	expect((await POST(event('POST', original))).status).toBe(409);
	expect(fetch).toHaveBeenCalledTimes(1);
});

it('creates with a stable draft identity and rejects a conflicting replay', async () => {
	const policy = { id: 'screentime-marker-draft-v1', revision: 'a'.repeat(64) };
	let created: Record<string, unknown> | undefined;
	fakeHub((route, body) => {
		if (route === '/v1/session')
			return Response.json({
				enrollmentProfile: { id: 'screentime-marker-editor-v1' },
				capabilities: { rowCreation: { protocol: 'atomic-origin-v1', policies: [policy] } }
			});
		if (route === '/v1/rows/pull') {
			const { id } = body.where as { id: string };
			return Response.json({ rows: id === created?.id ? [created] : [] });
		}
		expect(route).toBe('/v1/rows/create');
		expect(body.policy).toEqual(policy);
		expect(body.sourceId).toBe(original.id);
		expect(body.occurrenceKey).toBe('marker');
		const target = body.target as { kind: string; id: string };
		expect(target).toEqual({ kind: 'generated', id: '8c158c01a015548b882b5f7e9039fe49' });
		if (created) {
			expect(target.id).toBe(created.id);
			return Response.json({ kind: 'existing', policy, id: target.id });
		}
		created = { ...(body.values as object), id: target.id, ...revision, deleted_at: null };
		return Response.json({ kind: 'created', policy, id: target.id, revision });
	});
	expect((await POST(event('POST', original))).status).toBe(201);
	expect((await POST(event('POST', original))).status).toBe(200);
	expect((await POST(event('POST', { ...original, title: 'Changed draft' }))).status).toBe(409);
});

it('passes both revision clocks to edits and makes delete retries use the same key', async () => {
	let key: unknown;
	fakeHub((route, body) => {
		expect(body.table).toBe('screentime_markers');
		expect(body.id).toBe(original.id);
		expect(body.expected_revision).toEqual(revision);
		if (route === '/v1/rows/patch') return Response.json({ id: original.id, revision: later });
		expect(route).toBe('/v1/rows/delete');
		expect(typeof body.idempotency_key).toBe('string');
		if (key === undefined) key = body.idempotency_key;
		expect(body.idempotency_key).toBe(key);
		return Response.json({ id: original.id, revision: later, deleted_at: later.updated_at });
	});
	const edited = await PUT(
		event('PUT', { ...original, title: 'Edited', revision: revisionString })
	);
	expect(await edited.json()).toMatchObject({
		title: 'Edited',
		revision: `${later.updated_at}/${later.hub_at}`
	});
	const body = { id: original.id, revision: revisionString };
	expect((await DELETE(event('DELETE', body))).status).toBe(204);
	expect((await DELETE(event('DELETE', body))).status).toBe(204);
	expect((await DELETE(event('DELETE', { id: original.id }))).status).toBe(409);
});

it('rejects a stale pre-cutover create before reaching Soma', async () => {
	const fetch = fakeHub(() => {
		throw new Error('Missing a stable draft ID');
	});
	expect((await POST(event('POST', { date: original.date, title: original.title }))).status).toBe(
		409
	);
	expect(fetch).not.toHaveBeenCalled();
});

it('holds the Soma writer until the D1 fence is sealed', async () => {
	const fetch = fakeHub(() => {
		throw new Error('Soma must remain unavailable');
	});
	const mutation = event('POST', original);
	mutation.platform!.env.DB = {
		prepare: () => ({ first: async () => ({ id: original.id, expiresAt: 3000000000 }) })
	} as unknown as D1Database;
	expect((await POST(mutation)).status).toBe(503);
	expect(fetch).not.toHaveBeenCalled();
});
