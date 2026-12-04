export interface User {
	id: string;
	name: string;
	avatar: string | null;
}

interface UserRow {
	id: string;
	name: string;
	avatar: string | null;
}

function toUser(row: UserRow): User {
	return {
		id: row.id,
		name: row.name,
		avatar: row.avatar,
	};
}

export async function getUser(
	db: D1Database,
	id: string,
): Promise<User | null> {
	const row = await db
		.prepare("SELECT id, name, avatar FROM users WHERE id = ?")
		.bind(id)
		.first<UserRow>();
	return row ? toUser(row) : null;
}

export async function listUsers(db: D1Database): Promise<User[]> {
	const { results } = await db
		.prepare("SELECT id, name, avatar FROM users ORDER BY created_at")
		.all<UserRow>();
	return results.map(toUser);
}

/** ログインしたときに、ユーザーを作るか、表示名とアイコンを新しくする */
export async function upsertUser(
	db: D1Database,
	user: { id: string; name: string; avatar: string | null },
	now = Date.now(),
): Promise<void> {
	await db
		.prepare(
			`INSERT INTO users (id, name, avatar, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)
			 ON CONFLICT (id) DO UPDATE SET name = ?2, avatar = ?3, updated_at = ?4`,
		)
		.bind(user.id, user.name, user.avatar, now)
		.run();
}
