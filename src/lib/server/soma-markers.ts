import { parseMarker, type Marker, type MarkerInput } from '$lib/viz/markers';

const table = 'screentime_markers';
const columns = ['id', 'date', 'title', 'deleted_at', 'updated_at', 'hub_at'];
const profileId = 'screentime-marker-editor-v1';
const policyId = 'screentime-marker-draft-v1';
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const markerId = /^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
type Revision = { updated_at: string; hub_at: string | null };

function validTimestamp(value: unknown): value is string {
	return typeof value === 'string' && timestamp.test(value);
}

function revisionOf(value: unknown): Revision {
	const { updated_at, hub_at } = (value ?? {}) as Partial<Revision>;
	if (!validTimestamp(updated_at) || (hub_at !== null && !validTimestamp(hub_at)))
		throw new Error('Invalid marker revision.');
	return { updated_at, hub_at };
}

function encodeRevision(value: unknown) {
	const revision = revisionOf(value);
	return `${revision.updated_at}/${revision.hub_at ?? ''}`;
}

export function somaMarkerIdentity(body: Record<string, unknown>) {
	const { id, revision } = body;
	if (typeof id !== 'string' || !markerId.test(id) || typeof revision !== 'string')
		throw new Error('Provide a valid marker id and revision.');
	const [updated_at, hub, ...rest] = revision.split('/');
	if (rest.length || hub === undefined) throw new Error('Provide a valid marker revision.');
	return { id, revision: revisionOf({ updated_at, hub_at: hub || null }) };
}

function liveMarker(row: Record<string, unknown>): Marker | null {
	if (typeof row.id !== 'string' || !markerId.test(row.id)) throw new Error('Invalid marker id.');
	if (row.deleted_at !== null) {
		if (validTimestamp(row.deleted_at)) return null;
		throw new Error('Invalid marker deletion.');
	}
	const { id, date, title } = row;
	const data = parseMarker({ date, title });
	return { ...data, id, revision: encodeRevision(row) };
}

function uuidV5(namespace: string, name: string) {
	const encoded = new TextEncoder().encode(name);
	const bytes = new Uint8Array(16 + encoded.length);
	for (let i = 0; i < 16; i++) bytes[i] = Number.parseInt(namespace.slice(i * 2, i * 2 + 2), 16);
	bytes.set(encoded, 16);
	return crypto.subtle.digest('SHA-1', bytes).then((hash) => {
		const value = new Uint8Array(hash).slice(0, 16);
		value[6] = (value[6] & 15) | 80;
		value[8] = (value[8] & 63) | 128;
		return [...value].map((byte) => byte.toString(16).padStart(2, '0')).join('');
	});
}

const namespace = () =>
	uuidV5('6ba7b8119dad11d180b400c04fd430c8', `https://soma.local/${policyId}`);
const sameMarker = (row: Marker | null, draft: MarkerInput): row is Marker =>
	row !== null && row.date === draft.date && row.title === draft.title;

export function somaMarkers(base: string | undefined, token: string | undefined) {
	if (!base) throw new Error('Marker storage is unavailable.');
	const hub = new URL(base);
	if (hub.protocol !== 'https:' || hub.username || hub.password || !token)
		throw new Error('Marker storage is unavailable.');
	const headers = {
		authorization: `Bearer ${token}`,
		'content-type': 'application/json',
		'user-agent': 'soma/0.2.0'
	};
	const request = (path: string, body?: Record<string, unknown>) =>
		fetch(new URL(path, hub), {
			headers,
			redirect: 'manual',
			signal: AbortSignal.timeout(10000),
			...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) })
		});
	const read = async (response: Response) => {
		if (!response.ok) throw new Error('Marker request failed.');
		return (await response.json()) as Record<string, unknown>;
	};
	async function pull(extra: Record<string, unknown> = {}) {
		const reply = await read(await request('/v1/rows/pull', { table, columns, ...extra }));
		if (!Array.isArray(reply.rows)) throw new Error('Invalid marker rows.');
		return { rows: reply.rows as Record<string, unknown>[], next: reply.next_cursor };
	}
	async function find(id: string) {
		const page = await pull({ where: { id }, limit: 1 });
		if (page.rows.some((row) => row.id !== id)) throw new Error('Unexpected marker.');
		return page.rows[0];
	}

	return {
		async list() {
			const markers: Marker[] = [];
			let after: string | undefined;
			do {
				const { rows, next } = await pull({ limit: 200, ...(after ? { after } : {}) });
				for (const row of rows) {
					const marker = liveMarker(row);
					if (marker) markers.push(marker);
				}
				if (next != null && (typeof next !== 'string' || !rows.length || next <= (after ?? '')))
					throw new Error('Invalid marker cursor.');
				after = (next as string | null) ?? undefined;
			} while (after);
			return markers.sort(
				(a, b) =>
					a.date.localeCompare(b.date) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id)
			);
		},
		async create(sourceId: string, values: MarkerInput) {
			// Legacy draft UUIDs survive the migration. Check them before deriving a new ID.
			const legacy = await find(sourceId);
			if (legacy) {
				const marker = liveMarker(legacy);
				return sameMarker(marker, values) ? { marker, created: false } : null;
			}
			const session = await read(await request('/v1/session'));
			const profile = session.enrollmentProfile as { id?: string } | undefined;
			const capabilities = session.capabilities as
				| {
						rowCreation?: { protocol?: string; policies?: { id: string; revision: string }[] };
				  }
				| undefined;
			const capability = capabilities?.rowCreation;
			const policy = capability?.policies?.find((candidate) => candidate.id === policyId);
			if (
				profile?.id !== profileId ||
				capability?.protocol !== 'atomic-origin-v1' ||
				!policy ||
				!/^[0-9a-f]{64}$/.test(policy.revision)
			)
				throw new Error('Marker creation unavailable.');
			const occurrenceKey = 'marker';
			const id = await uuidV5(
				await namespace(),
				JSON.stringify(['v1', 'manual', sourceId, occurrenceKey])
			);
			const result = await read(
				await request('/v1/rows/create', {
					policy,
					sourceId,
					occurrenceKey,
					target: { kind: 'generated', id },
					updatedAt: new Date().toISOString(),
					values
				})
			);
			const receipt = result.policy as { id?: string; revision?: string } | undefined;
			if (result.id !== id || receipt?.id !== policy.id || receipt.revision !== policy.revision)
				throw new Error('Invalid marker creation receipt.');
			if (result.kind === 'created')
				return {
					marker: { ...values, id, revision: encodeRevision(result.revision) },
					created: true
				};
			if (result.kind !== 'existing') throw new Error('Invalid marker creation receipt.');
			const existing = await find(id);
			const marker = existing ? liveMarker(existing) : null;
			return sameMarker(marker, values) ? { marker, created: false } : null;
		},
		async update(id: string, revision: Revision, values: MarkerInput) {
			const response = await request('/v1/rows/patch', {
				table,
				id,
				expected_revision: revision,
				values
			});
			if (response.status === 409) return null;
			const result = await read(response);
			if (result.id !== id) throw new Error('Invalid marker edit receipt.');
			return { ...values, id, revision: encodeRevision(result.revision) };
		},
		async remove(id: string, revision: Revision) {
			const response = await request('/v1/rows/delete', {
				table,
				id,
				expected_revision: revision,
				idempotency_key: `${id}:${revision.updated_at}:${revision.hub_at ?? 'none'}`.replace(
					/:/g,
					'-'
				)
			});
			if (response.status === 409) return false;
			const result = await read(response);
			if (result.id !== id || !validTimestamp(result.deleted_at))
				throw new Error('Invalid marker deletion receipt.');
			revisionOf(result.revision);
			return true;
		}
	};
}
