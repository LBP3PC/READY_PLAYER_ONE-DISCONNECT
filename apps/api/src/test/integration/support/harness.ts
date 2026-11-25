import { exports } from 'cloudflare:workers'
import { expect } from 'vitest'
import { adminSecretsStore, env } from 'cloudflare:test'
import { ACCOUNT_IP_SCHEMA_DDL, AUDIT_LOG_SCHEMA_DDL, IMAGE_SCHEMA_DDL, INVENTORY_INVENTION_SCHEMA_DDL, NOTIFICATION_SCHEMA_DDL, OUTFIT_SCHEMA_DDL, PRESENCE_SCHEMA_DDL, PROGRESSION_SCHEMA_DDL, RELATIONSHIP_SCHEMA_DDL, ROOM_INSTANCE_SCHEMA_DDL, ROOM_SCHEMA_DDL, seedRoomWithSubRooms, SUBROOM_SCHEMA_DDL } from '@repo/domain'
import '../../../api.app'
import { PLATFORM_SCHEMA_DDL } from '../../../../../auth/src/platform-db'
import { SCHEMA_DDL as MESSAGE_SCHEMA_DDL } from '../../../../../chat/src/message-db'
import { THREAD_SCHEMA_DDL } from '../../../../../chat/src/thread-db'
import { SCHEMA_DDL as CUSTOM_AVATAR_ITEM_SCHEMA_DDL } from '../../../custom-avatar-items-db'
import { SCHEMA_DDL as EVENTS_SCHEMA_DDL } from '../../../events-db'
import { SCHEMA_DDL as INVENTIONS_SCHEMA_DDL } from '../../../inventions-db'
import { SCHEMA_DDL as REPORTS_SCHEMA_DDL } from '../../../reports-db'
import { SCHEMA_DDL as REPUTATION_SCHEMA_DDL } from '../../../reputation-db'
import { SCHEMA_DDL as VOTES_SCHEMA_DDL } from '../../../votes-db'
import { SCHEMA_DDL as WARNINGS_SCHEMA_DDL } from '../../../warnings-db'
import type { Env } from '../../../context'

declare module 'cloudflare:test' {
	interface ProvidedEnv extends Env {}
}

export const ORIGIN = 'https://example.com'

/** The PNG signature — the least an upload route accepts as an image. */
export const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

// The rooms the role and kick routes read from the shared recflare D1: a public room, a room
// with roles (`/api/rooms/v1/verifyRole`), and the kick rooms (instant kick, `roomModKick`).
const TEST_ROOMS = [
	{
		RoomId: 2,
		Name: 'RecCenter',
		IsDorm: false,
		CreatorAccountId: 1,
		SubRooms: [{ SubRoomId: 2 }],
	},
	{
		// Owned by account 1; account 42 holds Role 30 (a co-owner) for verifyRole tests.
		RoomId: 3,
		Name: 'RoleRoom',
		IsDorm: false,
		CreatorAccountId: 1,
		SubRooms: [{ SubRoomId: 3 }],
		Roles: [{ AccountId: 42, Role: 30, LastChangedByAccountId: null, InvitedRole: 0 }],
	},
	{
		// The instant kick's room. Owned by account 42 (the default test token); 43 holds
		// Moderator (20) and 44 only Host (10) — the tier just below that gate. 45 is a
		// CoOwner (30), for `roomModKick`, which is gated on owners rather than moderators.
		RoomId: 4,
		Name: 'KickRoom',
		IsDorm: false,
		CreatorAccountId: 42,
		SubRooms: [{ SubRoomId: 4 }],
		Roles: [
			{ AccountId: 43, Role: 20, LastChangedByAccountId: null, InvitedRole: 0 },
			{ AccountId: 44, Role: 10, LastChangedByAccountId: null, InvitedRole: 0 },
			{ AccountId: 45, Role: 30, LastChangedByAccountId: null, InvitedRole: 0 },
		],
	},
]

/**
 * Build every table this worker's routes read, and the fixtures they expect, in THIS file's
 * isolate. Call it once per file (`beforeAll(setupSchema)`): the suite is split per area and
 * each file gets its own isolate, so the same schema is created once in each.
 */
export async function setupSchema(): Promise<void> {
	// Seed the shared JWT signing key into the local Secrets Store so .get() resolves.
	await adminSecretsStore(env.JWT_SECRET).create('test-signing-key')
	// Every address an account has been seen from (owned by auth) — the ban-evasion IP arm
	// reads it beside the blob's two fields.
	for (const stmt of ACCOUNT_IP_SCHEMA_DDL) await env.DB.prepare(stmt).run()
	// The rooms worker's schema (room + interaction) — reading a room aggregates its
	// cheer/favorite Stats from `interaction`, so both tables have to be here.
	for (const stmt of ROOM_SCHEMA_DDL) await env.DB.prepare(stmt).run()
	// Subrooms live in their own table now; getRoomById hydrates from it, so create it and
	// split each seeded room's subrooms into it (mirrors the rooms worker's 0007 migration).
	for (const stmt of SUBROOM_SCHEMA_DDL) await env.DB.prepare(stmt).run()
	for (const r of TEST_ROOMS) await seedRoomWithSubRooms(env.DB, r as Record<string, unknown>)

	// Accounts table (matching the auth worker's migration) — uploadsaved records
	// profile thumbnails on the account row. Seed the account the test token (sub
	// 42) authenticates as.
	await env.DB.prepare(
		`CREATE TABLE IF NOT EXISTS account (
			data TEXT NOT NULL,
			account_id INTEGER GENERATED ALWAYS AS (json_extract(data, '$.accountId')) VIRTUAL,
			username_lower TEXT GENERATED ALWAYS AS (lower(json_extract(data, '$.username'))) VIRTUAL
		)`
	).run()
	await env.DB.prepare('INSERT OR IGNORE INTO account (data) VALUES (?1)')
		.bind(
			JSON.stringify({ accountId: 42, username: 'Tester', profileImage: 'DefaultProfileImage.jpg' })
		)
		.run()

	// Images table (owned by the img worker) — uploadsaved records a row here.
	for (const stmt of IMAGE_SCHEMA_DDL) await env.DB.prepare(stmt).run()
	for (const stmt of AUDIT_LOG_SCHEMA_DDL) await env.DB.prepare(stmt).run()

	// Relationships table (owned by the api worker) — friendship endpoints use it.
	for (const stmt of RELATIONSHIP_SCHEMA_DDL) await env.DB.prepare(stmt).run()

	// Presence (owned by the rooms worker) — the online-friend count joins onto it.
	for (const stmt of PRESENCE_SCHEMA_DDL) await env.DB.prepare(stmt).run()

	// Room instances (owned by the rooms worker) — the instant kick resolves the game
	// session it is given to the room whose staff may kick from it.
	for (const stmt of ROOM_INSTANCE_SCHEMA_DDL) await env.DB.prepare(stmt).run()

	// Outfit table (owned by the econ worker) — /outfits/me reads and writes slot 0.
	for (const stmt of OUTFIT_SCHEMA_DDL) await env.DB.prepare(stmt).run()

	// Inventions table (owned by the api worker) — invention save/mine use it.
	for (const stmt of INVENTIONS_SCHEMA_DDL) await env.DB.prepare(stmt).run()

	// Bought-invention ownership (owned by the econ worker) — `v2/mine` folds it in.
	for (const stmt of INVENTORY_INVENTION_SCHEMA_DDL) await env.DB.prepare(stmt).run()
	for (const stmt of PROGRESSION_SCHEMA_DDL) await env.DB.prepare(stmt).run()

	// Reports table (owned by the api worker) — player reports are recorded here.
	for (const stmt of REPORTS_SCHEMA_DDL) await env.DB.prepare(stmt).run()
	// Vote-to-kick ballots (owned by the api worker) — one row per vote cast.
	for (const stmt of VOTES_SCHEMA_DDL) await env.DB.prepare(stmt).run()
	// Platform identity links (owned by the auth worker) — the sharp arm of the
	// ban-evasion resolution matches on them.
	for (const stmt of PLATFORM_SCHEMA_DDL) await env.DB.prepare(stmt).run()

	// Warnings table (owned by the api worker) — moderator-issued warnings land here.
	for (const stmt of WARNINGS_SCHEMA_DDL) await env.DB.prepare(stmt).run()

	// Player events table (owned by the api worker) — scheduled events live here.
	for (const stmt of EVENTS_SCHEMA_DDL) await env.DB.prepare(stmt).run()

	// Reputation + cheer credit (owned by the api worker) — cheering writes both.
	for (const stmt of REPUTATION_SCHEMA_DDL) await env.DB.prepare(stmt).run()

	// Custom avatar items (owned by the api worker).
	for (const stmt of CUSTOM_AVATAR_ITEM_SCHEMA_DDL) await env.DB.prepare(stmt).run()

	// The message store (owned by the api worker) — the inbox reads it and every send
	// writes to it.
	for (const stmt of NOTIFICATION_SCHEMA_DDL) await env.DB.prepare(stmt).run()

	// Chat messages and thread membership (owned by the chat worker) — a chat report reads
	// the reported player off the message, and gates on the reporter being in its thread.
	for (const stmt of MESSAGE_SCHEMA_DDL) await env.DB.prepare(stmt).run()
	for (const stmt of THREAD_SCHEMA_DDL) await env.DB.prepare(stmt).run()
}

// Mint a token the way the `auth` worker does, signing with the shared test key seeded into the JWT_SECRET store, so the
// api worker's validation accepts it. Kept inline to avoid a cross-package import.
const TEST_SECRET = 'test-signing-key'

function b64url(input: ArrayBuffer | string): string {
	const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input)
	let binary = ''
	for (const byte of bytes) binary += String.fromCharCode(byte)
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

// `roles` mints the `role` claim the auth worker stamps from an account's flags; left
// off, the token carries none, which is what a plain player's looks like to the
// role-gated routes. `version` mints the `rn.ver` claim auth stamps from the build the
// client posted at login; left off, the token carries none, like one issued before the
// claim existed. `plus` mints the `rn.plus` claim auth stamps from `account.hasPlus`.
export async function bearer(
	sub = '42',
	roles?: string[],
	version?: string,
	plus?: boolean
): Promise<Record<string, string>> {
	const now = Math.floor(Date.now() / 1000)
	const signingInput = `${b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64url(
		JSON.stringify({
			sub,
			exp: now + 3600,
			...(roles && { role: roles }),
			...(version && { 'rn.ver': version }),
			...(plus && { 'rn.plus': true }),
		})
	)}`
	const key = await crypto.subtle.importKey(
		'raw',
		new TextEncoder().encode(TEST_SECRET),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	)
	const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signingInput))
	return { Authorization: `Bearer ${signingInput}.${b64url(sig)}` }
}

/**
 * Create a custom avatar item through the public route and return it, so a test that only
 * needs *an* item — a report target, a bulk lookup — has something to name.
 */
export async function createCustomItem(
	creator: string,
	metadata: Record<string, unknown>
): Promise<{ CustomAvatarItemId: string; Name: string }> {
	const form = new FormData()
	form.set(
		'metadata',
		JSON.stringify({
			Name: 'bulk item',
			Description: '',
			Price: 0,
			BaseAvatarItemId: 2184,
			BaseAvatarItemColor: '#F55C1A',
			Accessibility: 1,
			...metadata,
		})
	)
	form.set('thumbnailImage', new File([PNG_BYTES], 'f.bin', { type: 'image/png' }))
	form.set('design', new File([PNG_BYTES], 'f.bin', { type: 'image/png' }))
	const res = await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1`, {
		method: 'POST',
		headers: await bearer(creator),
		body: form,
	})
	expect(res.status).toBe(200)
	return ((await res.json()) as { Value: { CustomAvatarItemId: string; Name: string } }).Value
}
