type Fence = { id: string | null; expiresAt: number | null };
type Action = 'acquire' | 'seal' | 'release';
const leaseSeconds = 300;
const fenceSelect =
	'SELECT holder AS id, expires_at AS expiresAt FROM marker_writer_fence WHERE singleton = 1';
const liveLease = '(expires_at IS NULL OR expires_at > unixepoch())';

export async function markerFence(db: D1Database): Promise<Fence | null> {
	const exists = await db
		.prepare("SELECT name FROM sqlite_schema WHERE name='marker_writer_fence' AND type='table'")
		.first();
	if (!exists) return null;
	return await db.prepare(fenceSelect).first<Fence>();
}

export async function changeMarkerFence(
	db: D1Database,
	action: Action,
	id: string
): Promise<Fence | null> {
	if (action === 'acquire') {
		const triggers = ['markers'].flatMap((table) =>
			['INSERT', 'UPDATE', 'DELETE'].map((verb) =>
				db.prepare(
					`CREATE TRIGGER IF NOT EXISTS marker_fence_${table}_${verb.toLowerCase()}
				 BEFORE ${verb} ON ${table}
				 WHEN EXISTS (SELECT 1 FROM marker_writer_fence WHERE holder IS NOT NULL AND ${liveLease})
				 BEGIN SELECT RAISE(ABORT, 'marker writer fenced'); END`
				)
			)
		);
		await db.batch([
			db.prepare(`CREATE TABLE IF NOT EXISTS marker_writer_fence (
				singleton INTEGER PRIMARY KEY CHECK (singleton = 1), holder TEXT, expires_at INTEGER
			)`),
			db.prepare('INSERT OR IGNORE INTO marker_writer_fence (singleton) VALUES (1)'),
			...triggers,
			db
				.prepare(
					`UPDATE marker_writer_fence SET holder = ?, expires_at = unixepoch() + ?
				WHERE singleton = 1 AND (holder IS NULL OR expires_at <= unixepoch())`
				)
				.bind(id, leaseSeconds)
		]);
	} else {
		const current = await markerFence(db);
		if (!current || current.id !== id) {
			return action === 'release' && current?.id === null ? current : null;
		}
		if (action === 'seal') {
			await db
				.prepare(
					`UPDATE marker_writer_fence SET expires_at = NULL
				WHERE singleton = 1 AND holder = ? AND ${liveLease}`
				)
				.bind(id)
				.run();
		} else {
			await db
				.prepare(
					'UPDATE marker_writer_fence SET holder = NULL, expires_at = NULL WHERE singleton = 1 AND holder = ?'
				)
				.bind(id)
				.run();
		}
	}

	const result = await db.prepare(fenceSelect).first<Fence>();
	if (!result) return null;
	if (action === 'release') return result.id === null ? result : null;
	if (
		result.id !== id ||
		(action === 'seal' && result.expiresAt !== null) ||
		(result.expiresAt !== null && result.expiresAt <= Math.floor(Date.now() / 1000))
	)
		return null;
	return result;
}

export async function requireSealedMarkerFence(db: D1Database | undefined) {
	const fence = await db?.prepare(fenceSelect).first<Fence>();
	if (!fence?.id || fence.expiresAt !== null)
		throw new Error('The D1 marker fence must be sealed.');
}
