import { json, type RequestHandler } from '@sveltejs/kit';
import { parseMarker, type Marker, type MarkerInput } from '$lib/viz/markers';
import { somaMarkerIdentity, somaMarkers } from '$lib/server/soma-markers';
import { changeMarkerFence, markerFence, requireSealedMarkerFence } from '$lib/server/marker-fence';

const headers = { 'cache-control': 'no-store' };
const failure = (status: number, error: string) => json({ error }, { status, headers });
const badRequest = (error: string) => failure(400, error);
const unavailable = () => failure(503, 'Markers are unavailable. Try again later.');
const conflict = () => failure(409, 'Reload markers and verify this change before retrying.');
const validId = (id: unknown): id is string =>
	typeof id === 'string' &&
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

export const GET: RequestHandler = async ({ platform, url }) => {
	const env = platform?.env;
	try {
		if (url.searchParams.get('migration') === 'fence') {
			if (env?.SOMA_MARKER_CUTOVER !== 'enabled' || !env.DB) return failure(404, 'Not found.');
			return json(
				{ fence: await markerFence(env.DB), backend: env.SOMA_MARKER_BACKEND ?? 'd1' },
				{ headers }
			);
		}
		if (env?.SOMA_MARKER_BACKEND === 'soma' && url.searchParams.get('migration') !== 'source') {
			await requireSealedMarkerFence(env.DB);
			const markers = await somaMarkers(env.SOMA_HUB_URL, env.SOMA_MARKER_HUB_TOKEN).list();
			return json({ markers, storage: 'soma' }, { headers });
		}
		if (!env?.DB || (env.SOMA_MARKER_BACKEND && !['d1', 'soma'].includes(env.SOMA_MARKER_BACKEND)))
			return unavailable();
		const { results } = await env.DB.prepare(
			'SELECT id, date, title FROM markers ORDER BY date, title, id'
		).all<Marker>();
		return json({ markers: results }, { headers });
	} catch {
		return unavailable();
	}
};

const mutateSoma: RequestHandler = async ({ request, url, platform }) => {
	if (request.headers.get('origin') !== url.origin)
		return failure(403, 'This request must come from the dashboard.');
	if (request.headers.get('content-type')?.split(';')[0] !== 'application/json')
		return failure(415, 'Use JSON.');
	const text = await request.text();
	if (new TextEncoder().encode(text).length > 8192)
		return failure(413, 'Marker request is too large.');
	let draftId: string | undefined;
	let identity: ReturnType<typeof somaMarkerIdentity> | undefined;
	let marker: MarkerInput | undefined;
	try {
		const body = JSON.parse(text);
		if (!body || typeof body !== 'object' || Array.isArray(body))
			return badRequest('Invalid marker request.');
		const { id, revision, ...fields } = body;
		if (request.method === 'POST') {
			if (id === undefined) return conflict();
			if (!validId(id) || revision !== undefined) return badRequest('Invalid marker draft.');
			draftId = id;
		} else {
			if (revision === undefined) return conflict();
			identity = somaMarkerIdentity({ id, revision });
		}
		if (request.method !== 'DELETE') {
			if (Object.keys(fields).some((key) => key !== 'date' && key !== 'title'))
				return badRequest('Unexpected marker field.');
			marker = parseMarker(fields);
		} else if (Object.keys(fields).length) return badRequest('Unexpected marker field.');
	} catch (e) {
		return badRequest(e instanceof SyntaxError ? 'Invalid JSON.' : (e as Error).message);
	}
	try {
		const { SOMA_HUB_URL, SOMA_MARKER_HUB_TOKEN } = platform!.env;
		await requireSealedMarkerFence(platform?.env.DB);
		const store = somaMarkers(SOMA_HUB_URL, SOMA_MARKER_HUB_TOKEN);
		if (request.method === 'POST') {
			const result = await store.create(draftId!, marker!);
			return result
				? json(result.marker, { status: result.created ? 201 : 200, headers })
				: conflict();
		}
		if (request.method === 'PUT') {
			const row = await store.update(identity!.id, identity!.revision, marker!);
			return row ? json(row, { headers }) : conflict();
		}
		return (await store.remove(identity!.id, identity!.revision))
			? new Response(null, { status: 204, headers })
			: conflict();
	} catch {
		return unavailable();
	}
};

const mutateFence: RequestHandler = async ({ platform, request, url }) => {
	const env = platform?.env;
	if (
		request.method !== 'POST' ||
		env?.SOMA_MARKER_CUTOVER !== 'enabled' ||
		(env.SOMA_MARKER_BACKEND && env.SOMA_MARKER_BACKEND !== 'd1')
	)
		return failure(404, 'Not found.');
	if (request.headers.get('origin') !== url.origin)
		return failure(403, 'This request must come from the dashboard.');
	if (request.headers.get('content-type')?.split(';')[0] !== 'application/json')
		return failure(415, 'Use JSON.');
	const text = await request.text();
	if (new TextEncoder().encode(text).length > 8192)
		return failure(413, 'Marker request is too large.');
	try {
		const body = JSON.parse(text);
		const { action, id } = body ?? {};
		if (
			(action !== 'acquire' && action !== 'seal' && action !== 'release') ||
			!validId(id) ||
			Object.keys(body).length !== 2
		)
			return badRequest('Invalid marker fence request.');
		if (!env.DB) return unavailable();
		const fence = await changeMarkerFence(env.DB, action, id);
		return fence ? json({ fence }, { headers }) : failure(409, 'Marker fence changed.');
	} catch (error) {
		return error instanceof SyntaxError ? badRequest('Invalid JSON.') : unavailable();
	}
};

function withSoma(d1: RequestHandler): RequestHandler {
	return async (event) => {
		if (event.url.searchParams.get('migration') === 'fence') return mutateFence(event);
		const mode = event.platform?.env.SOMA_MARKER_BACKEND;
		if (mode === 'soma') return mutateSoma(event);
		if (mode && mode !== 'd1') return unavailable();
		return d1(event);
	};
}

const d1POST: RequestHandler = async ({ platform, request }) => {
	let input: MarkerInput;
	try {
		input = parseMarker(await request.json());
	} catch (e) {
		return badRequest(e instanceof SyntaxError ? 'Invalid JSON.' : (e as Error).message);
	}
	const marker = { id: crypto.randomUUID(), ...input };
	await platform!.env.DB.prepare('INSERT INTO markers (id, date, title) VALUES (?, ?, ?)')
		.bind(marker.id, marker.date, marker.title)
		.run();
	return json(marker, { status: 201, headers });
};

const d1PUT: RequestHandler = async ({ platform, request }) => {
	let input: MarkerInput;
	let id: unknown;
	try {
		const body = await request.json();
		input = parseMarker(body);
		id = (body as Record<string, unknown>).id;
	} catch (e) {
		return badRequest(e instanceof SyntaxError ? 'Invalid JSON.' : (e as Error).message);
	}
	if (!validId(id)) return badRequest('Provide a valid marker id.');
	const marker = await platform!.env.DB.prepare(
		'UPDATE markers SET date = ?, title = ? WHERE id = ? RETURNING id, date, title'
	)
		.bind(input.date, input.title, id)
		.first<Marker>();
	return marker
		? json(marker, { headers })
		: json({ error: 'Marker not found.' }, { status: 404, headers });
};

const d1DELETE: RequestHandler = async ({ platform, url }) => {
	const id = url.searchParams.get('id');
	if (!validId(id)) return badRequest('Provide a valid marker id.');
	const { meta } = await platform!.env.DB.prepare('DELETE FROM markers WHERE id = ?')
		.bind(id)
		.run();
	return meta.changes
		? new Response(null, { status: 204, headers })
		: json({ error: 'Marker not found.' }, { status: 404, headers });
};

export const POST = withSoma(d1POST);
export const PUT = withSoma(d1PUT);
export const DELETE = withSoma(d1DELETE);
