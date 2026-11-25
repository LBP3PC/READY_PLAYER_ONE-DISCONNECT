import { env } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { grantInvention } from '@repo/domain'
import '../../api.app'
import { createThread, postMessage, SYSTEM_SENDER_ID } from '../../../../chat/src/thread-db'
import inventionPriceCapSql from '../../../migrations/0033_invention_price_cap.sql?raw'
import { MAX_INVENTION_PRICE } from '../../inventions-db'
import type {
	InventionSaveResult,
	InventionSaveV9Result,
	SavedInvention,
} from '../../inventions-db'
import { beforeAll, describe, expect, test } from 'vitest'
import { ORIGIN, bearer, createCustomItem, setupSchema } from './support/harness'

// Base64 SHA-256 — the form an invention version's `BlobHash` takes. Only this file needs
// it, so it stays here rather than in the shared harness.
async function base64Sha256(bytes: Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', bytes)
	return btoa(String.fromCharCode(...new Uint8Array(digest)))
}

beforeAll(setupSchema)

describe('public endpoints: invention reads, reports and feeds', () => {
	test('POST /api/customAvatarItems/v1/:id/report files a report against the item’s creator', async () => {
		// 205 makes an item; 42 reports it. The creator is derived FROM the item — the client
		// sends `ReportedPlayerId: null` because it does not know who made it.
		const item = await createCustomItem('205', { Name: 'Reportable Hat' })

		const res = await exports.default.fetch(
			`${ORIGIN}/api/customAvatarItems/v1/${item.CustomAvatarItemId}/report`,
			{
				method: 'POST',
				headers: { ...(await bearer('42')), 'Content-Type': 'application/json' },
				body: JSON.stringify({
					ReportCategory: 2,
					Details: 'tesfsfsdf',
					ReportedPlayerId: null,
				}),
			}
		)
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ success: true, error: '' })

		// One row in the shared report table, marked as an item report by `custom_avatar_item_id`.
		// `room_id` stays null — an item isn't tied to one room the way an event is — and the
		// other two id columns stay null, which is what tells the kinds apart.
		const row = await env.DB.prepare('SELECT * FROM report WHERE custom_avatar_item_id = ?1')
			.bind(item.CustomAvatarItemId)
			.first<Record<string, unknown>>()
		expect(row).toMatchObject({
			reporter_player_id: 42,
			reported_player_id: 205, // the item's creator
			report_category: 2,
			details: 'tesfsfsdf',
			custom_avatar_item_id: item.CustomAvatarItemId,
			invention_id: null,
			event_id: null,
			room_id: null,
			banned: 0, // filed unbanned, like any report
		})

		// A body naming SOMEONE ELSE is ignored: the reported player is read off the item either
		// way. Letting a client name who a report is against would let it point one at anybody.
		await exports.default.fetch(
			`${ORIGIN}/api/customAvatarItems/v1/${item.CustomAvatarItemId}/report`,
			{
				method: 'POST',
				headers: { ...(await bearer('42')), 'Content-Type': 'application/json' },
				body: JSON.stringify({ ReportCategory: 1, ReportedPlayerId: 999 }),
			}
		)
		const reported = await env.DB.prepare(
			'SELECT reported_player_id FROM report WHERE custom_avatar_item_id = ?1'
		)
			.bind(item.CustomAvatarItemId)
			.all<{ reported_player_id: number }>()
		// Nothing dedupes: two reports of the same item are two rows, both against the creator.
		expect(reported.results.map((r) => r.reported_player_id)).toEqual([205, 205])

		// An item that does not exist is refused rather than filed against nobody — the row's
		// reported player has to be someone.
		const unknown = await exports.default.fetch(
			`${ORIGIN}/api/customAvatarItems/v1/00000000-0000-0000-0000-000000000000/report`,
			{
				method: 'POST',
				headers: { ...(await bearer('42')), 'Content-Type': 'application/json' },
				body: JSON.stringify({ ReportCategory: 0 }),
			}
		)
		expect(unknown.status).toBe(404)
		expect(await unknown.json()).toEqual({ success: false, error: 'No such item' })

		// Auth-gated: the reporter comes from the token, so there is no filing one signed out.
		const anon = await exports.default.fetch(
			`${ORIGIN}/api/customAvatarItems/v1/${item.CustomAvatarItemId}/report`,
			{
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ ReportCategory: 0 }),
			}
		)
		expect(anon.status).toBe(401)
	})

	test('POST /api/inventions/v1/report files a report row against the invention', async () => {
		// 5150 saves an invention; 42 reports it. The creator is derived from the invention,
		// so the reporter never gets to name who the report is against.
		const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v6/save`, {
			method: 'POST',
			headers: { ...(await bearer('5150')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Reportable', inventionDataFilename: 'blob' }),
		})
		const inventionId = ((await save.json()) as InventionSaveResult).Invention.InventionId

		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v1/report`, {
			method: 'POST',
			headers: { ...(await bearer('42')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: inventionId, Details: 'test', ReportCategory: 0 }),
		})
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ success: true, error: '' })

		// One row in the shared report table, marked as an invention report by `invention_id`,
		// with the reported player filled in FROM the invention. `room_id` stays null: an
		// invention isn't tied to one room the way an event is, so there is nothing to read.
		const row = await env.DB.prepare('SELECT * FROM report WHERE invention_id = ?1')
			.bind(inventionId)
			.first<Record<string, unknown>>()
		expect(row).toMatchObject({
			reporter_player_id: 42,
			reported_player_id: 5150, // the invention's creator
			report_category: 0,
			details: 'test',
			invention_id: inventionId,
			event_id: null, // the two id columns are mutually exclusive
			room_id: null,
			banned: 0, // filed unbanned, like any report
		})

		// A body with no usable invention id, and one naming an invention that doesn't exist —
		// both answer the same envelope shape as the success branch.
		const noId = await exports.default.fetch(`${ORIGIN}/api/inventions/v1/report`, {
			method: 'POST',
			headers: { ...(await bearer('42')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ Details: 'x' }),
		})
		expect(noId.status).toBe(400)
		expect(await noId.json()).toEqual({ success: false, error: 'InventionId is required' })

		const unknown = await exports.default.fetch(`${ORIGIN}/api/inventions/v1/report`, {
			method: 'POST',
			headers: { ...(await bearer('42')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: 999999 }),
		})
		expect(unknown.status).toBe(404)
		expect(await unknown.json()).toEqual({ success: false, error: 'No such invention' })

		// Auth-gated: the reporter comes from the token, so there's no filing one signed out.
		const anon = await exports.default.fetch(`${ORIGIN}/api/inventions/v1/report`, {
			method: 'POST',
			body: JSON.stringify({ InventionId: inventionId }),
		})
		expect(anon.status).toBe(401)
	})

	test('POST /api/chatreport/createChatReport files a report row against the message sender', async () => {
		const url = `${ORIGIN}/api/chatreport/createChatReport`
		const post = async (sub: string, fields: Record<string, string>) =>
			exports.default.fetch(url, {
				method: 'POST',
				headers: await bearer(sub),
				body: new URLSearchParams(fields),
			})

		// 5150 says something in a DM with 42; 42 reports it. The body names no player — the
		// reported one is the message's sender.
		const threadId = await createThread(env.DB, [42, 5150])
		const message = await postMessage(env.DB, {
			chatThreadId: threadId,
			senderPlayerId: 5150,
			contents: '{"Type":0,"Version":1,"Data":"something awful"}',
		})
		const id = String(message.chatMessageId)

		// The body exactly as the client posts it: the category is a NAME, not a number.
		const res = await post('42', {
			ChatThreadId: String(threadId),
			ChatMessageId: id,
			ReportCategory: 'Discriminatory',
			ReportDescription: 'details',
		})
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ success: true, error: '' })

		const row = await env.DB.prepare('SELECT * FROM report WHERE chat_message_id = ?1')
			.bind(message.chatMessageId)
			.first<Record<string, unknown>>()
		expect(row).toMatchObject({
			reporter_player_id: 42,
			reported_player_id: 5150, // the message's sender
			report_category: 102, // `Discriminatory` → CoCDiscrimination
			details: 'details',
			chat_message_id: message.chatMessageId,
			event_id: null, // the id columns are mutually exclusive
			invention_id: null,
			custom_avatar_item_id: null,
			room_id: null,
			banned: 0, // filed unbanned, like any report
		})

		// The thread in the body is not what vouches for the message: a wrong one changes
		// nothing, and a category the server can't place is filed as 0 with its name kept.
		const odd = await post('42', {
			ChatThreadId: '999999',
			ChatMessageId: id,
			ReportCategory: 'SomethingNew',
			ReportDescription: 'why',
		})
		expect(odd.status).toBe(200)
		const oddRow = await env.DB.prepare(
			'SELECT report_category, details FROM report WHERE chat_message_id = ?1 ORDER BY id DESC'
		)
			.bind(message.chatMessageId)
			.first()
		expect(oddRow).toEqual({ report_category: 0, details: '[SomethingNew] why' })

		// Someone outside the thread can't report a message they can't read — and is told
		// exactly what they'd be told about a message that doesn't exist.
		const outsider = await post('777', { ChatMessageId: id, ReportCategory: 'Discriminatory' })
		expect(outsider.status).toBe(404)
		expect(await outsider.json()).toEqual({ success: false, error: 'No such message' })
		const unknown = await post('42', { ChatMessageId: '999999' })
		expect(unknown.status).toBe(404)
		expect(await unknown.json()).toEqual({ success: false, error: 'No such message' })

		// A system notice has no sender to file a report against.
		const notice = await postMessage(env.DB, {
			chatThreadId: threadId,
			senderPlayerId: SYSTEM_SENDER_ID,
			contents: '{"Type":1,"Version":1,"Data":"5150"}',
		})
		const system = await post('42', { ChatMessageId: String(notice.chatMessageId) })
		expect(system.status).toBe(400)

		const noId = await post('42', { ReportDescription: 'x' })
		expect(noId.status).toBe(400)
		expect(await noId.json()).toEqual({ success: false, error: 'ChatMessageId is required' })

		// Auth-gated: the reporter comes from the token, so there's no filing one signed out.
		const anon = await exports.default.fetch(url, {
			method: 'POST',
			body: new URLSearchParams({ ChatMessageId: id }),
		})
		expect(anon.status).toBe(401)

		// Only the two accepted reports were filed.
		const count = await env.DB.prepare(
			'SELECT COUNT(*) AS n FROM report WHERE chat_message_id IS NOT NULL'
		).first<{ n: number }>()
		expect(count?.n).toBe(2)
	})

	test('POST /api/inventions/v6/save 401s without a bearer token', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v6/save`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'x', inventionDataFilename: 'a.inv' }),
		})
		expect(res.status).toBe(401)
	})

	test('POST /api/inventions/v6/save 400s without the invention data blob', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v6/save`, {
			method: 'POST',
			headers: { ...(await bearer()), 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'no blob' }),
		})
		expect(res.status).toBe(400)
	})

	test('POST /api/inventions/v6/save defaults a missing name and description', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v6/save`, {
			method: 'POST',
			headers: { ...(await bearer('6161')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ inventionDataFilename: 'a.inv', name: '  ' }),
		})
		expect(res.status).toBe(200)
		expect(((await res.json()) as InventionSaveResult).Invention).toMatchObject({
			Name: 'Untitled',
			Description: 'No description yet',
		})
	})

	test('POST /api/inventions/v6/save enforces the name and description rules', async () => {
		const save = async (fields: Record<string, unknown>): Promise<Response> =>
			exports.default.fetch(`${ORIGIN}/api/inventions/v6/save`, {
				method: 'POST',
				headers: { ...(await bearer('6262')), 'Content-Type': 'application/json' },
				body: JSON.stringify({ inventionDataFilename: 'a.inv', ...fields }),
			})

		// A name is 3–40 characters of letters, digits, spaces, dashes and colons.
		expect((await save({ name: 'ab' })).status).toBe(400)
		expect((await save({ name: 'a'.repeat(41) })).status).toBe(400)
		expect((await save({ name: 'Rocket!' })).status).toBe(400)
		expect((await save({ name: 'Café Lamp' })).status).toBe(400)
		const ok = await save({ name: 'Rocket Sofa-Bed 2' })
		expect(ok.status).toBe(200)
		expect(((await ok.json()) as InventionSaveResult).Invention.Name).toBe('Rocket Sofa-Bed 2')

		// The rejection carries the player-facing sentence, not a code.
		const short = await save({ name: 'ab' })
		expect((await short.json()) as { error: string }).toEqual({
			error: 'Invention names must be at least 3 characters.',
		})

		// A description is prose: any characters, at most 512 of them.
		expect((await save({ name: 'Long Winded', description: 'x'.repeat(513) })).status).toBe(400)
		expect((await save({ name: 'Long Winded', description: 'x'.repeat(512) })).status).toBe(200)
		expect((await save({ name: 'Punctuated', description: 'Yes! It’s 100% good.' })).status).toBe(
			200
		)
	})

	test('POST /api/inventions/v6/save accepts the client’s auto-generated timestamp name', async () => {
		// The real client names an unnamed invention after the moment it was saved
		// (`071126 13:10:50`, captured from a live save), so the colon is in the allowed name
		// charset on purpose. Dropping it from the pattern would 400 every unnamed save the
		// game makes — this test is what would catch that.
		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v6/save`, {
			method: 'POST',
			headers: { ...(await bearer('6363')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ inventionDataFilename: 'a.inv', name: '071126 13:10:50' }),
		})
		expect(res.status).toBe(200)
		expect(((await res.json()) as InventionSaveResult).Invention.Name).toBe('071126 13:10:50')
	})

	test('GET /api/inventions/v1 404s for an unknown invention', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v1?inventionId=999999`)
		expect(res.status).toBe(404)
	})

	test('GET /api/inventions/v1/details returns the tag list; 404s on an unknown id', async () => {
		const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v6/save`, {
			method: 'POST',
			headers: { ...(await bearer('6060')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Tagless Sofabed', inventionDataFilename: 'a.inv' }),
		})
		const { Invention } = (await save.json()) as InventionSaveResult

		// A freshly saved invention is untagged until settags writes to it.
		const res = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1/details?inventionId=${Invention.InventionId}`
		)
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ Tags: [] })

		// Tags stored on the record are echoed back under `Tags`.
		const tagged = { ...Invention, InventionId: 5150, Tags: [{ Tag: 'medium', Type: 1 }] }
		await env.DB.prepare('INSERT INTO invention (data) VALUES (?1)')
			.bind(JSON.stringify(tagged))
			.run()
		const withTags = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1/details?inventionId=5150`
		)
		expect(await withTags.json()).toEqual({ Tags: [{ Tag: 'medium', Type: 1 }] })

		const unknown = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1/details?inventionId=999999`
		)
		expect(unknown.status).toBe(404)
	})

	test('POST /api/inventions/v1/settags tags the invention; details serves them back', async () => {
		const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v6/save`, {
			method: 'POST',
			headers: { ...(await bearer('4242')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Sofabed', inventionDataFilename: 'a.inv' }),
		})
		const { Invention } = (await save.json()) as InventionSaveResult
		const settags = async (body: unknown, sub = '4242'): Promise<Response> =>
			exports.default.fetch(`${ORIGIN}/api/inventions/v1/settags`, {
				method: 'POST',
				headers: { ...(await bearer(sub)), 'Content-Type': 'application/json' },
				body: JSON.stringify(body),
			})

		// Custom tags are Type 0, auto tags Type 2.
		const res = await settags({
			InventionId: Invention.InventionId,
			AutoTags: ['lowink'],
			CustomTags: ['blah'],
		})
		expect(res.status).toBe(200)
		// settags answers the flat list of tag *names*, auto first, then custom.
		expect(await res.json()).toEqual({ Result: 0, Tags: ['lowink', 'blah'] })

		// details serves the typed objects: custom is Type 0, auto is Type 2.
		const details = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1/details?inventionId=${Invention.InventionId}`
		)
		expect(await details.json()).toEqual({
			Tags: [
				{ Tag: 'lowink', Type: 2 },
				{ Tag: 'blah', Type: 0 },
			],
		})

		// Both lists are replaced wholesale, and tags are normalized + de-duplicated.
		const replaced = await settags({
			InventionId: Invention.InventionId,
			AutoTags: [],
			CustomTags: ['Modern', ' modern ', 'Bed'],
		})
		expect(await replaced.json()).toEqual({ Result: 0, Tags: ['modern', 'bed'] })

		// A tag is at most 15 letters once lowercased. One bad tag in either list fails the
		// whole call — nothing is dropped silently — and leaves the stored tags alone.
		const punctuated = await settags({
			InventionId: Invention.InventionId,
			CustomTags: ['racing', 'Cool Stuff!'],
		})
		expect(punctuated.status).toBe(400)
		expect((await punctuated.json()) as { error: string }).toEqual({
			error: 'Invention tags can only contain letters. (“cool stuff!”)',
		})
		expect(
			(await settags({ InventionId: Invention.InventionId, AutoTags: ['a'.repeat(16)] })).status
		).toBe(400)
		expect(
			(await settags({ InventionId: Invention.InventionId, CustomTags: ['tag2'] })).status
		).toBe(400)
		const stillThere = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1/details?inventionId=${Invention.InventionId}`
		)
		expect(await stillThere.json()).toEqual({
			Tags: [
				{ Tag: 'modern', Type: 0 },
				{ Tag: 'bed', Type: 0 },
			],
		})

		// Blank entries are skipped rather than rejected: the store already drops them.
		const padded = await settags({
			InventionId: Invention.InventionId,
			CustomTags: ['modern', '', '  '],
		})
		expect(await padded.json()).toEqual({ Result: 0, Tags: ['modern'] })

		// Only the creator may retag; unknown inventions 404; no token → 401.
		const notMine = await settags({ InventionId: Invention.InventionId, CustomTags: ['x'] }, '9999')
		expect(notMine.status).toBe(403)

		const unknown = await settags({ InventionId: 999999, CustomTags: ['x'] })
		expect(unknown.status).toBe(404)

		const anon = await exports.default.fetch(`${ORIGIN}/api/inventions/v1/settags`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: Invention.InventionId, CustomTags: ['x'] }),
		})
		expect(anon.status).toBe(401)
	})

	test('GET /api/inventions/v2/search returns published inventions, filtered by value', async () => {
		// Only published inventions are searchable, and nothing published exists via
		// the save path (a fresh save is private), so seed the rows directly.
		const published = (id: number, name: string, description: string): SavedInvention =>
			({
				InventionId: id,
				ReplicationId: crypto.randomUUID(),
				CreatorPlayerId: 8080,
				Name: name,
				Description: description,
				ImageName: '',
				CurrentVersionNumber: 1,
				CurrentVersion: { InventionId: id, VersionNumber: 1, BlobName: '' },
				IsPublished: true,
				HideFromPlayer: false,
				CreatedAt: `2026-07-0${id}T00:00:00Z`,
			}) as unknown as SavedInvention

		for (const inv of [
			published(101, 'Modern Sofabed', 'Stylistic modern bed'),
			published(102, 'Racing Game', 'A retro inspired TV gaming set'),
			// Unpublished + hidden rows must stay out of the results.
			{ ...published(103, 'Secret Sofabed', ''), IsPublished: false },
			{ ...published(104, 'Hidden Sofabed', ''), HideFromPlayer: true },
		]) {
			await env.DB.prepare('INSERT INTO invention (data) VALUES (?1)')
				.bind(JSON.stringify(inv))
				.run()
		}

		// No `value` → browse everything published, newest first.
		const all = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/search?skip=0&take=100`)
		expect(all.status).toBe(200)
		expect(((await all.json()) as SavedInvention[]).map((i) => i.InventionId)).toEqual([102, 101])

		// `value` matches name or description, case-insensitively.
		const hit = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v2/search?value=${encodeURIComponent('modern sofabed')}`
		)
		expect(((await hit.json()) as SavedInvention[]).map((i) => i.InventionId)).toEqual([101])

		// skip/take paginate the published set.
		const page = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/search?skip=1&take=1`)
		expect(((await page.json()) as SavedInvention[]).map((i) => i.InventionId)).toEqual([101])

		const miss = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/search?value=nomatch`)
		expect(await miss.json()).toEqual([])
	})

	test('GET /api/inventions/v2/search with `@username` lists that player’s published inventions', async () => {
		await env.DB.prepare('INSERT OR IGNORE INTO account (data) VALUES (?1)')
			.bind(JSON.stringify({ accountId: 8082, username: 'DJDevin' }))
			.run()
		const invention = (id: number, creator: number, name: string): SavedInvention =>
			({
				InventionId: id,
				ReplicationId: crypto.randomUUID(),
				CreatorPlayerId: creator,
				Name: name,
				Description: '',
				ImageName: '',
				CurrentVersionNumber: 1,
				CurrentVersion: { InventionId: id, VersionNumber: 1, BlobName: '' },
				IsPublished: true,
				HideFromPlayer: false,
				CreatedAt: `2026-07-${String(id - 100).padStart(2, '0')}T00:00:00Z`,
			}) as unknown as SavedInvention
		for (const inv of [
			invention(111, 8082, 'Devin Sofa'),
			invention(112, 8082, 'Devin Lamp'),
			// Another creator mentioning the name is NOT this player's invention.
			{ ...invention(113, 8083, 'Tribute to @djdevin'), Description: 'by @djdevin' },
			// Unpublished and hidden ones stay private, even to a search for the creator.
			{ ...invention(114, 8082, 'Devin Draft'), IsPublished: false },
			{ ...invention(115, 8082, 'Devin Hidden'), HideFromPlayer: true },
		]) {
			await env.DB.prepare('INSERT INTO invention (data) VALUES (?1)')
				.bind(JSON.stringify(inv))
				.run()
		}
		const ids = async (value: string): Promise<number[]> => {
			const res = await exports.default.fetch(
				`${ORIGIN}/api/inventions/v2/search?value=${encodeURIComponent(value)}&skip=0&take=100`
			)
			expect(res.status).toBe(200)
			return ((await res.json()) as SavedInvention[]).map((i) => i.InventionId)
		}

		// The player's published inventions, newest first; the username is case-insensitive.
		expect(await ids('@djdevin')).toEqual([112, 111])
		expect(await ids('@DJDevin')).toEqual([112, 111])
		// Further terms narrow within that player's inventions.
		expect(await ids('@djdevin lamp')).toEqual([112])
		// An unknown player is nothing — not a text search for the literal "@nobody".
		expect(await ids('@nobody')).toEqual([])
		expect(await ids('@')).toEqual([])
	})

	test('GET /api/inventions/v2/search filters and pages in SQL, and does not search tags', async () => {
		const published = (id: number, name: string, description: string, tags: string[]) =>
			({
				InventionId: id,
				ReplicationId: crypto.randomUUID(),
				CreatorPlayerId: 8081,
				Name: name,
				Description: description,
				ImageName: '',
				CurrentVersionNumber: 1,
				CurrentVersion: { InventionId: id, VersionNumber: 1, BlobName: '' },
				IsPublished: true,
				HideFromPlayer: false,
				CreatedAt: `2026-09-0${id - 200}T00:00:00Z`,
				Tags: tags.map((Tag) => ({ Tag, Type: 2 })),
			}) as unknown as SavedInvention

		for (const inv of [
			published(201, 'Devin Cube', 'i dont even know lol', ['small']),
			published(202, 'Devin Cube 2', 'No description yet', ['small', 'dormanchor']),
			published(203, 'Recflarian Flag', 'idk..... lol', ['medium']),
			published(204, 'Smallest Table', 'a small table', ['medium']),
			// Name holds LIKE metacharacters, for the escaping below.
			published(205, '100% Cube_Thing', '', []),
		]) {
			await env.DB.prepare('INSERT INTO invention (data) VALUES (?1)')
				.bind(JSON.stringify(inv))
				.run()
		}

		const ids = async (query: string) => {
			const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/search?${query}`)
			expect(res.status, query).toBe(200)
			return ((await res.json()) as SavedInvention[])
				.map((i) => i.InventionId)
				.filter((id) => id >= 201)
		}

		// Newest first, matched against name OR description, case-insensitively.
		expect(await ids('value=cube&skip=0&take=100')).toEqual([205, 202, 201])
		expect(await ids('value=CUBE&skip=0&take=100')).toEqual([205, 202, 201])
		expect(await ids('value=small&skip=0&take=100')).toEqual([204])
		expect(await ids('value=lol&skip=0&take=100')).toEqual([203, 201])

		// Terms are ANDed, so more words narrow rather than widen.
		expect(await ids(`value=${encodeURIComponent('devin cube')}&skip=0&take=100`)).toEqual([
			202, 201,
		])
		expect(await ids(`value=${encodeURIComponent('devin flag')}&skip=0&take=100`)).toEqual([])

		// LIKE metacharacters are escaped: unescaped, `%` would match everything and `_` any
		// single character, so searching for "100%" would return the whole catalogue.
		expect(await ids('value=%25&skip=0&take=100')).toEqual([205])
		expect(await ids('value=cube_thing&skip=0&take=100')).toEqual([205])

		// TAGS ARE NOT SEARCHED. The browse screen's chips send `#small`, and no name or
		// description contains it, so the term matches nothing — the tag is on 201 and 202, and a
		// tag search would have returned them. Deliberate for now: matching tags needs them out of
		// the JSON blob and into something indexable, and doing it in memory would mean reading
		// every row to answer one page.
		expect(await ids(`value=${encodeURIComponent('#small')}&skip=0&take=100`)).toEqual([])

		// Paged in SQL: consecutive pages neither repeat nor skip a row. The `id` tiebreak in the
		// ordering is what guarantees that when two inventions share a `CreatedAt`.
		const page1 = await ids('value=cube&skip=0&take=2')
		const page2 = await ids('value=cube&skip=2&take=2')
		expect(page1).toEqual([205, 202])
		expect(page2).toEqual([201])
		expect(page1.some((id) => page2.includes(id))).toBe(false)
		expect(await ids('value=cube&skip=99&take=10')).toEqual([])

		// Cleaned up: the feeds and the tag-filter chips are derived from EVERY published
		// invention, so rows left behind here would change what those tests see.
		await env.DB.prepare('DELETE FROM invention WHERE id >= 201 AND id <= 205').run()
	})

	test('GET /api/inventions/v1/tagfilters ranks the tags in use', async () => {
		// Two published inventions tagged `furniture`, one `bed` — plus a tagged draft,
		// whose tags must not leak into the public filter chips.
		const make = async (name: string, tags: string[], publish: boolean): Promise<void> => {
			const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v6/save`, {
				method: 'POST',
				headers: { ...(await bearer('9090')), 'Content-Type': 'application/json' },
				body: JSON.stringify({ name, inventionDataFilename: 'a.inv' }),
			})
			const { Invention } = (await save.json()) as InventionSaveResult
			await exports.default.fetch(`${ORIGIN}/api/inventions/v1/settags`, {
				method: 'POST',
				headers: { ...(await bearer('9090')), 'Content-Type': 'application/json' },
				body: JSON.stringify({ InventionId: Invention.InventionId, CustomTags: tags }),
			})
			if (publish) {
				await exports.default.fetch(
					`${ORIGIN}/api/inventions/v3/publish?inventionId=${Invention.InventionId}`,
					{ headers: await bearer('9090') }
				)
			}
		}
		await make('Filter Sofa', ['furniture', 'bed'], true)
		await make('Filter Chair', ['furniture'], true)
		await make('Filter Draft', ['secrettag'], false)

		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v1/tagfilters`)
		expect(res.status).toBe(200)
		const filters = (await res.json()) as {
			PinnedFilters: string[]
			PopularFilters: string[]
			TrendingFilters: null
		}
		// Most-used tag first, and the draft's tag is nowhere to be seen.
		expect(filters.PopularFilters.slice(0, 2)).toEqual(['furniture', 'bed'])
		expect(filters.PopularFilters).not.toContain('secrettag')
		expect(filters.PinnedFilters).toEqual(filters.PopularFilters.slice(0, 5))
		expect(filters.TrendingFilters).toBeNull()
	})

	test('GET /api/inventions/v2/batch returns the requested inventions', async () => {
		const save = async (name: string): Promise<SavedInvention> => {
			const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v6/save`, {
				method: 'POST',
				headers: { ...(await bearer('5566')), 'Content-Type': 'application/json' },
				body: JSON.stringify({ name, inventionDataFilename: 'a.inv' }),
			})
			return ((await res.json()) as InventionSaveResult).Invention
		}
		const batch = async (query: string, sub?: string): Promise<SavedInvention[]> => {
			const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/batch?${query}`, {
				headers: sub === undefined ? {} : await bearer(sub),
			})
			expect(res.status).toBe(200)
			return (await res.json()) as SavedInvention[]
		}

		const first = await save('Batch One')
		const draft = await save('Batch Draft')
		await exports.default.fetch(
			`${ORIGIN}/api/inventions/v3/publish?inventionId=${first.InventionId}`,
			{
				headers: await bearer('5566'),
			}
		)

		// Repeated ids and comma-separated ids both work, and order is preserved.
		const ids = await batch(`id=${first.InventionId}&id=${first.InventionId}`)
		expect(ids.map((i) => i.InventionId)).toEqual([first.InventionId, first.InventionId])
		const commaSeparated = await batch(`id=${first.InventionId},999999`)
		expect(commaSeparated.map((i) => i.InventionId)).toEqual([first.InventionId])

		// The draft is hidden from everyone but its creator.
		expect((await batch(`id=${draft.InventionId}`)).map((i) => i.InventionId)).toEqual([])
		expect((await batch(`id=${draft.InventionId}`, '9999')).map((i) => i.InventionId)).toEqual([])
		expect((await batch(`id=${draft.InventionId}`, '5566')).map((i) => i.InventionId)).toEqual([
			draft.InventionId,
		])

		// No ids at all → an empty list, not an error.
		expect(await batch('')).toEqual([])
	})

	test('POST /api/inventions/v2/batch reads the ids from a form body', async () => {
		const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v6/save`, {
			method: 'POST',
			headers: { ...(await bearer('5567')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Batch Form', inventionDataFilename: 'a.inv' }),
		})
		const { Invention } = (await save.json()) as InventionSaveResult
		await exports.default.fetch(
			`${ORIGIN}/api/inventions/v3/publish?inventionId=${Invention.InventionId}`,
			{ headers: await bearer('5567') }
		)

		// Official-game 64-bit ids have no local invention and are dropped.
		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/batch`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: `id=4984136863891873049&id=${Invention.InventionId}&id=9181913027670897186`,
		})
		expect(res.status).toBe(200)
		// The 2025 client's flat `RRInvention` keys, laid over the stored record.
		expect(await res.json()).toMatchObject([
			{
				InventionId: Invention.InventionId,
				UgcVersion: 1,
				LatestVersionNumber: Invention.CurrentVersionNumber,
				Accessibility: 1,
				ForceCannotPublish: false,
				IsRecRoomApproved: false,
				DisplayMetadataJson: null,
			},
		])

		const empty = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/batch`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: '',
		})
		expect(await empty.json()).toEqual([])

		await exports.default.fetch(`${ORIGIN}/api/inventions/v2/delete`, {
			method: 'POST',
			headers: { ...(await bearer('5567')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: Invention.InventionId }),
		})
	})

	test('GET /api/inventions/v1/fulllineageowner answers for the whole set of ids', async () => {
		const save = async (sub: string, name: string): Promise<SavedInvention> => {
			const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v6/save`, {
				method: 'POST',
				headers: { ...(await bearer(sub)), 'Content-Type': 'application/json' },
				body: JSON.stringify({ name, inventionDataFilename: 'a.inv' }),
			})
			expect(res.status).toBe(200)
			return ((await res.json()) as InventionSaveResult).Invention
		}
		const owns = async (query: string, sub: string): Promise<unknown> => {
			const res = await exports.default.fetch(
				`${ORIGIN}/api/inventions/v1/fulllineageowner?${query}`,
				{ headers: await bearer(sub) }
			)
			expect(res.status).toBe(200)
			return await res.json()
		}

		// 7301 makes two; 7302 makes one and buys one of 7301's.
		const own = await save('7301', 'Lineage Root')
		const nested = await save('7301', 'Lineage Nested')
		const others = await save('7302', 'Someone Elses')
		await grantInvention(env.DB, 7302, nested.InventionId)

		// The creator owns their own lineage; one invention that isn't theirs sinks it.
		expect(await owns(`id=${own.InventionId}&id=${nested.InventionId}`, '7301')).toBe(true)
		expect(
			await owns(`id=${own.InventionId}&id=${nested.InventionId}&id=${others.InventionId}`, '7301')
		).toBe(false)

		// Bought counts as owned, and comma-separated ids parse like the batch endpoint.
		expect(await owns(`id=${nested.InventionId},${others.InventionId}`, '7302')).toBe(true)
		expect(await owns(`id=${own.InventionId}`, '7302')).toBe(false)

		// An id with no invention behind it is not owned, whoever asks.
		expect(await owns(`id=${own.InventionId}&id=999999`, '7301')).toBe(false)
		// No ids at all: nothing in an empty lineage is unowned.
		expect(await owns('', '7301')).toBe(true)
	})

	test('GET /api/inventions/v1/fulllineageowner 401s without a bearer token', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v1/fulllineageowner?id=1`)
		expect(res.status).toBe(401)
	})

	test('GET /api/inventions/v1/room lists a room’s published inventions', async () => {
		// Two inventions created in room 76, one of them still a draft.
		const create = async (name: string, room: number): Promise<SavedInvention> => {
			const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v6/save`, {
				method: 'POST',
				headers: { ...(await bearer('8484')), 'Content-Type': 'application/json' },
				body: JSON.stringify({ name, creationRoomId: room, inventionDataFilename: 'a.inv' }),
			})
			return ((await res.json()) as InventionSaveResult).Invention
		}
		const publish = async (id: number): Promise<void> => {
			await exports.default.fetch(`${ORIGIN}/api/inventions/v3/publish?inventionId=${id}`, {
				headers: await bearer('8484'),
			})
		}

		const inRoom = await create('Room Lamp', 76)
		const draft = await create('Draft Lamp In Room', 76)
		const otherRoom = await create('Other Room Lamp', 77)
		await publish(inRoom.InventionId)
		await publish(otherRoom.InventionId)

		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v1/room?id=76`)
		expect(res.status).toBe(200)
		const ids = ((await res.json()) as SavedInvention[]).map((i) => i.InventionId)
		expect(ids).toEqual([inRoom.InventionId])
		// The unpublished one and the other room's are both excluded.
		expect(ids).not.toContain(draft.InventionId)
		expect(ids).not.toContain(otherRoom.InventionId)

		// A room with no inventions is an empty list, not a 404.
		const empty = await exports.default.fetch(`${ORIGIN}/api/inventions/v1/room?id=999`)
		expect(await empty.json()).toEqual([])

		const noId = await exports.default.fetch(`${ORIGIN}/api/inventions/v1/room`)
		expect(noId.status).toBe(400)
	})

	test('POST /api/inventions/v2/cheer is v1/cheer in the newer client’s envelope', async () => {
		const saved = await exports.default.fetch(`${ORIGIN}/api/inventions/v6/save`, {
			method: 'POST',
			headers: { ...(await bearer('8210')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Cheerable Sofa', inventionDataFilename: 'cheerable2.inv' }),
		})
		const { InventionId } = ((await saved.json()) as InventionSaveResult).Invention
		const cheer = async (body: unknown, sub?: string) =>
			exports.default.fetch(`${ORIGIN}/api/inventions/v2/cheer`, {
				method: 'POST',
				headers: { ...(sub ? await bearer(sub) : {}), 'Content-Type': 'application/json' },
				body: JSON.stringify(body),
			})
		const stored = async (): Promise<number> =>
			(
				(await (
					await exports.default.fetch(`${ORIGIN}/api/inventions/v1?inventionId=${InventionId}`)
				).json()) as SavedInvention
			).CheerCount
		const ok = { Value: null, Success: true, Error: null, error_id: null }

		const anonymous = await cheer({ InventionId, Cheer: true })
		expect(anonymous.status).toBe(401)
		expect(await anonymous.json()).toMatchObject({ Value: null, Success: false })

		expect(await (await cheer({ InventionId, Cheer: true }, '44')).json()).toEqual(ok)
		expect(await (await cheer({ InventionId, Cheer: true }, '44')).json()).toEqual(ok)
		expect(await stored()).toBe(1)
		const personal = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1/personaldetails/${InventionId}`,
			{ headers: await bearer('44') }
		)
		expect(await personal.json()).toEqual({ IsCheering: true })

		expect(await (await cheer({ InventionId, Cheer: false }, '44')).json()).toEqual(ok)
		expect(await stored()).toBe(0)

		// Refusals stay in the envelope, at 200.
		const unknown = await cheer({ InventionId: 999999, Cheer: true }, '44')
		expect(unknown.status).toBe(200)
		expect(await unknown.json()).toMatchObject({ Success: false, Error: 'No such invention' })
		expect(await (await cheer({ InventionId }, '44')).json()).toMatchObject({ Success: false })
	})

	test('POST /api/inventions/v1/cheer persists and personaldetails reflects it', async () => {
		const saved = await exports.default.fetch(`${ORIGIN}/api/inventions/v6/save`, {
			method: 'POST',
			headers: { ...(await bearer('8200')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Cheerable Lamp', inventionDataFilename: 'cheerable.inv' }),
		})
		const invention = ((await saved.json()) as InventionSaveResult).Invention
		const path = `${ORIGIN}/api/inventions/v1/cheer`
		const cheer = async (value: boolean, sub = '42') =>
			exports.default.fetch(path, {
				method: 'POST',
				headers: { ...(await bearer(sub)), 'Content-Type': 'application/json' },
				body: JSON.stringify({ InventionId: invention.InventionId, Cheer: value }),
			})
		const personal = async (sub?: string) =>
			exports.default.fetch(
				`${ORIGIN}/api/inventions/v1/personaldetails/${invention.InventionId}`,
				sub ? { headers: await bearer(sub) } : undefined
			)
		const storedCount = async (): Promise<number> => {
			const row = await env.DB.prepare('SELECT data FROM invention WHERE id = ?1')
				.bind(invention.InventionId)
				.first<{ data: string }>()
			return (JSON.parse(row!.data) as SavedInvention).CheerCount
		}

		// The write requires a player; the read remains useful to signed-out callers.
		expect(
			(
				await exports.default.fetch(path, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ InventionId: invention.InventionId, Cheer: true }),
				})
			).status
		).toBe(401)
		expect(await (await personal()).json()).toEqual({ IsCheering: false })

		expect((await cheer(true)).status).toBe(200)
		expect(await (await personal('42')).json()).toEqual({ IsCheering: true })
		expect(await storedCount()).toBe(1)

		// Repeating a state is idempotent, and a second player counts separately.
		await cheer(true)
		expect(await storedCount()).toBe(1)
		await cheer(true, '43')
		expect(await storedCount()).toBe(2)

		await cheer(false)
		expect(await (await personal('42')).json()).toEqual({ IsCheering: false })
		expect(await (await personal('43')).json()).toEqual({ IsCheering: true })
		expect(await storedCount()).toBe(1)

		const unknown = await exports.default.fetch(path, {
			method: 'POST',
			headers: { ...(await bearer('42')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: 999999, Cheer: true }),
		})
		expect(unknown.status).toBe(404)
		const malformed = await exports.default.fetch(path, {
			method: 'POST',
			headers: { ...(await bearer('42')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: invention.InventionId, Cheer: 'yes' }),
		})
		expect(malformed.status).toBe(400)
	})

	test('GET /api/inventions/v1/version serves the version; unknown versions 404', async () => {
		// The data file is uploaded (via the storage worker) before the metadata save,
		// so the version carries its hash from the start. No sha256 recorded on this
		// object — the api worker digests the blob itself in that case.
		const data = new Uint8Array([1, 2, 3, 4])
		await env.CDN_ASSETS.put('invention/2026-07-12/lamp.inv', data)

		const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v6/save`, {
			method: 'POST',
			headers: { ...(await bearer('7373')), 'Content-Type': 'application/json' },
			body: JSON.stringify({
				name: 'Versioned Lamp',
				instantiationCost: 42,
				inventionDataFilename: '2026-07-12/lamp.inv',
			}),
		})
		const { Invention } = (await save.json()) as InventionSaveResult

		// The bare RRInventionVersion — the blob name is what the client downloads,
		// BlobHash the base64 SHA-256 of what it will download.
		const res = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1/version?inventionId=${Invention.InventionId}&version=1`
		)
		expect(res.status).toBe(200)
		expect(await res.json()).toMatchObject({
			InventionId: Invention.InventionId,
			VersionNumber: 1,
			BlobName: '2026-07-12/lamp.inv',
			BlobHash: await base64Sha256(data),
			InstantiationCost: 42,
		})

		// `version=0` means "whichever is current" rather than a number to match, and gets the
		// same version 1 back. Nothing has a version 0 — a fresh save is version 1 — so a caller
		// sending it does not know which version it wants, and matching it literally would 404 an
		// invention that exists.
		const v0 = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1/version?inventionId=${Invention.InventionId}&version=0`
		)
		expect(v0.status).toBe(200)
		expect(await v0.json()).toMatchObject({
			InventionId: Invention.InventionId,
			VersionNumber: 1,
			BlobName: '2026-07-12/lamp.inv',
		})

		// The 0 shortcut does NOT make up an invention: an unknown id still 404s at 0.
		const zeroUnknown = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1/version?inventionId=999999&version=0`
		)
		expect(zeroUnknown.status).toBe(404)

		// Only the current version exists; any other NUMBER still 404s, as does an unknown id.
		const v2 = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1/version?inventionId=${Invention.InventionId}&version=2`
		)
		expect(v2.status).toBe(404)
		const unknown = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1/version?inventionId=999999&version=1`
		)
		expect(unknown.status).toBe(404)

		// Both params are required.
		const noVersion = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1/version?inventionId=${Invention.InventionId}`
		)
		expect(noVersion.status).toBe(400)
		const noId = await exports.default.fetch(`${ORIGIN}/api/inventions/v1/version?version=1`)
		expect(noId.status).toBe(400)
	})

	test('BlobHash is null until the blob exists, then backfilled onto the invention', async () => {
		// Saved before the upload landed: nothing to hash, so the field stays null
		// rather than carrying a hash of something the client can't download.
		const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v6/save`, {
			method: 'POST',
			headers: { ...(await bearer('7474')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Late Lamp', inventionDataFilename: '2026-07-12/late.inv' }),
		})
		const { Invention, InventionVersion } = (await save.json()) as InventionSaveResult
		expect(InventionVersion.BlobHash).toBeNull()

		const version = async (): Promise<Record<string, unknown>> => {
			const res = await exports.default.fetch(
				`${ORIGIN}/api/inventions/v1/version?inventionId=${Invention.InventionId}&version=1`
			)
			return (await res.json()) as Record<string, unknown>
		}
		expect((await version()).BlobHash).toBeNull()

		// Once the blob is there the hash resolves — here from the checksum recorded at
		// upload time (what the storage worker puts), not by digesting the body.
		const data = new Uint8Array([9, 8, 7])
		await env.CDN_ASSETS.put('invention/2026-07-12/late.inv', data, {
			sha256: await crypto.subtle.digest('SHA-256', data),
		})
		const hash = await base64Sha256(data)
		expect((await version()).BlobHash).toBe(hash)

		// And it's kept, so the other invention endpoints serve it too — without the
		// read counting as an edit (ModifiedAt is untouched).
		const details = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1?inventionId=${Invention.InventionId}`
		)
		const stored = (await details.json()) as SavedInvention
		expect(stored.CurrentVersion.BlobHash).toBe(hash)
		expect(stored.ModifiedAt).toBe(Invention.ModifiedAt)
	})

	test('GET /api/inventions/v1/update edits metadata + permission, creator only', async () => {
		const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v6/save`, {
			method: 'POST',
			headers: { ...(await bearer('3131')), 'Content-Type': 'application/json' },
			body: JSON.stringify({
				name: 'Draft Lamp',
				description: 'No description yet',
				inventionDataFilename: 'a.inv',
			}),
		})
		const { Invention } = (await save.json()) as InventionSaveResult
		const update = async (query: string, sub = '3131'): Promise<Response> =>
			exports.default.fetch(
				`${ORIGIN}/api/inventions/v1/update?inventionId=${Invention.InventionId}&${query}`,
				{ headers: await bearer(sub) }
			)

		// Update answers the save envelope. Only the params present change — the name
		// is left alone here.
		const res = await update(`description=${encodeURIComponent('my description')}`)
		expect(res.status).toBe(200)
		const edited = (await res.json()) as InventionSaveResult
		expect(edited.Status).toBe(0)
		expect(edited.InventionVersion.InventionId).toBe(Invention.InventionId)
		expect(edited.Invention).toMatchObject({
			InventionId: Invention.InventionId,
			Description: 'my description',
			Name: 'Draft Lamp',
			IsPublished: false,
		})

		// `permission` takes a name or the raw number, and lands on GeneralPermission.
		const byName = (await (await update('permission=edit_and_save')).json()) as InventionSaveResult
		expect(byName.Invention.GeneralPermission).toBe(40)
		const byNumber = (await (await update('permission=80')).json()) as InventionSaveResult
		expect(byNumber.Invention.GeneralPermission).toBe(80)

		// An empty description clears it; an empty name does *not* blank the invention.
		const cleared = (await (await update('description=&name=')).json()) as InventionSaveResult
		expect(cleared.Invention).toMatchObject({ Description: '', Name: 'Draft Lamp' })

		// A supplied name/description is held to the same rules as the save path, and a
		// rejected edit changes nothing.
		expect((await update('name=xy')).status).toBe(400)
		expect((await update(`name=${encodeURIComponent('Lamp?')}`)).status).toBe(400)
		expect((await update(`description=${'x'.repeat(513)}`)).status).toBe(400)
		const unchanged = (await (await update('permission=20')).json()) as InventionSaveResult
		expect(unchanged.Invention).toMatchObject({ Name: 'Draft Lamp', Description: '' })
		const renamed = (await (await update('name=Draft-Lamp%20Two')).json()) as InventionSaveResult
		expect(renamed.Invention.Name).toBe('Draft-Lamp Two')

		// allowTrial takes true/1.
		const trial = (await (await update('allowTrial=true')).json()) as InventionSaveResult
		expect(trial.Invention.AllowTrial).toBe(true)

		// Update does not publish or price — those are v3/publish and v1/updateprice.
		expect(trial.Invention.IsPublished).toBe(false)

		// Only the creator may edit; unknown inventions 404; no token → 401.
		expect((await update('description=nope', '9999')).status).toBe(403)
		const unknown = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1/update?inventionId=999999&description=x`,
			{ headers: await bearer('3131') }
		)
		expect(unknown.status).toBe(404)
		const anon = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1/update?inventionId=${Invention.InventionId}&description=x`
		)
		expect(anon.status).toBe(401)
	})

	test('POST /api/inventions/v1/update takes the permission picker’s query params', async () => {
		const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v6/save`, {
			method: 'POST',
			headers: { ...(await bearer('3232')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Posted Lamp', inventionDataFilename: 'a.inv' }),
		})
		const { Invention } = (await save.json()) as InventionSaveResult
		const post = async (query: string, sub = '3232'): Promise<Response> =>
			exports.default.fetch(
				`${ORIGIN}/api/inventions/v1/update?inventionId=${Invention.InventionId}&${query}`,
				{ method: 'POST', headers: await bearer(sub) }
			)

		// The picker posts the permission by CamelCase name, with no body at all.
		const permission = async (name: string): Promise<number> => {
			const res = await post(`permission=${name}`)
			expect(res.status).toBe(200)
			return ((await res.json()) as InventionSaveResult).Invention.GeneralPermission
		}
		expect(await permission('UseOnly')).toBe(20)
		expect(await permission('EditAndSave')).toBe(40)
		expect(await permission('Publish')).toBe(60)

		// Setting the permission is not publishing — that stays v3/publish's job.
		const still = await post('permission=Publish')
		expect(((await still.json()) as InventionSaveResult).Invention.IsPublished).toBe(false)

		// Same gate as the GET: creator only, and a token is required.
		expect((await post('permission=UseOnly', '9999')).status).toBe(403)
		const anonPost = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1/update?inventionId=${Invention.InventionId}&permission=Publish`,
			{ method: 'POST' }
		)
		expect(anonPost.status).toBe(401)
	})

	test('GET /api/inventions/v3/publish publishes + prices; search then lists it', async () => {
		const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v6/save`, {
			method: 'POST',
			headers: { ...(await bearer('2121')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Publishable Lamp', inventionDataFilename: 'a.inv' }),
		})
		const { Invention } = (await save.json()) as InventionSaveResult
		const search = async (): Promise<number[]> => {
			const res = await exports.default.fetch(
				`${ORIGIN}/api/inventions/v2/search?value=${encodeURIComponent('Publishable Lamp')}`
			)
			return ((await res.json()) as SavedInvention[]).map((i) => i.InventionId)
		}

		// A saved draft is invisible until it's published.
		expect(await search()).toEqual([])

		// Pricing is a Rec Room Plus perk: without `rn.plus` the publish is refused, unpublished.
		const unpaid = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v3/publish?inventionId=${Invention.InventionId}&permissionLevel=charge&price=250`,
			{ headers: await bearer('2121') }
		)
		expect(unpaid.status).toBe(403)
		expect(await unpaid.json()).toEqual({ error: 'Rec Room Plus is required to sell an invention' })
		expect(await search()).toEqual([])

		const res = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v3/publish?inventionId=${Invention.InventionId}&permissionLevel=charge&price=250`,
			{ headers: await bearer('2121', undefined, undefined, true) }
		)
		expect(res.status).toBe(200)
		const published = (await res.json()) as InventionSaveResult
		expect(published.Status).toBe(0)
		expect(published.Invention).toMatchObject({
			IsPublished: true,
			GeneralPermission: 80, // charge
			Price: 250,
		})
		expect(typeof published.Invention.FirstPublishedAt).toBe('string')

		expect(await search()).toEqual([Invention.InventionId])

		// A price over the cap refuses the whole publish, leaving the invention as it was.
		const over = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v3/publish?inventionId=${Invention.InventionId}&price=1001`,
			{ headers: await bearer('2121', undefined, undefined, true) }
		)
		expect(over.status).toBe(400)
		expect(await over.json()).toEqual({ error: 'Price must be <= 1000' })
		expect(
			(await env.DB.prepare(
				`SELECT json_extract(data, '$.Price') AS price FROM invention WHERE id = ?1`
			)
				.bind(Invention.InventionId)
				.first<{ price: number }>())!.price
		).toBe(250)

		// Publishing with no permissionLevel defaults to UseOnly, and price to 0.
		const other = await exports.default.fetch(`${ORIGIN}/api/inventions/v6/save`, {
			method: 'POST',
			headers: { ...(await bearer('2121')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Plain Lamp', inventionDataFilename: 'a.inv' }),
		})
		const plain = ((await other.json()) as InventionSaveResult).Invention
		const defaulted = (await (
			await exports.default.fetch(
				`${ORIGIN}/api/inventions/v3/publish?inventionId=${plain.InventionId}`,
				{ headers: await bearer('2121') }
			)
		).json()) as InventionSaveResult
		expect(defaulted.Invention).toMatchObject({
			IsPublished: true,
			GeneralPermission: 20, // useonly
			Price: 0,
		})

		// Creator-gated like the other writes.
		const notMine = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v3/publish?inventionId=${Invention.InventionId}`,
			{ headers: await bearer('9999') }
		)
		expect(notMine.status).toBe(403)
	})

	test('POST /api/inventions/v1/updateprice sets the price, creator only', async () => {
		const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v6/save`, {
			method: 'POST',
			headers: { ...(await bearer('1212')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Priced Lamp', inventionDataFilename: 'a.inv' }),
		})
		const { Invention } = (await save.json()) as InventionSaveResult
		const updateprice = async (body: unknown, sub = '1212', plus = true): Promise<Response> =>
			exports.default.fetch(`${ORIGIN}/api/inventions/v1/updateprice`, {
				method: 'POST',
				headers: {
					...(await bearer(sub, undefined, undefined, plus)),
					'Content-Type': 'application/json',
				},
				body: JSON.stringify(body),
			})

		// A price above 0 is a Rec Room Plus perk; making it free is not.
		const unpaid = await updateprice(
			{ InventionId: Invention.InventionId, Price: 500 },
			'1212',
			false
		)
		expect(unpaid.status).toBe(403)
		expect(await unpaid.json()).toEqual({ error: 'Rec Room Plus is required to sell an invention' })
		expect(
			(await updateprice({ InventionId: Invention.InventionId, Price: 0 }, '1212', false)).status
		).toBe(200)

		const res = await updateprice({ InventionId: Invention.InventionId, Price: 500 })
		expect(res.status).toBe(200)
		const priced = (await res.json()) as InventionSaveResult
		expect(priced.Status).toBe(0)
		expect(priced.Invention.Price).toBe(500)

		// A negative price is rejected; other players can't reprice someone's invention.
		expect((await updateprice({ InventionId: Invention.InventionId, Price: -1 })).status).toBe(400)
		expect(
			(await updateprice({ InventionId: Invention.InventionId, Price: 10 }, '9999')).status
		).toBe(403)

		// Capped at MAX_INVENTION_PRICE, inclusive: one over is refused and the price stands.
		expect(MAX_INVENTION_PRICE).toBe(1000)
		const over = await updateprice({ InventionId: Invention.InventionId, Price: 1001 })
		expect(over.status).toBe(400)
		expect(await over.json()).toEqual({ error: 'Price must be <= 1000' })
		const atCap = await updateprice({ InventionId: Invention.InventionId, Price: 1000 })
		expect(atCap.status).toBe(200)
		expect(((await atCap.json()) as InventionSaveResult).Invention.Price).toBe(1000)
	})

	// The cap arrived after creators had priced inventions. Migration 0033 lowers every row
	// over it to exactly the cap, published or not, and leaves the rest alone. Tests build the
	// schema from SCHEMA_DDL rather than the migrations, so the file's UPDATE is run by hand.
	test('migration 0033 lowers existing invention prices to the cap', async () => {
		const make = async (name: string, price: number): Promise<number> => {
			const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v6/save`, {
				method: 'POST',
				headers: { ...(await bearer('1213')), 'Content-Type': 'application/json' },
				body: JSON.stringify({ name, inventionDataFilename: 'a.inv' }),
			})
			const id = ((await save.json()) as InventionSaveResult).Invention.InventionId
			// Written straight into the row: no endpoint will store this any more.
			await env.DB.prepare(
				`UPDATE invention SET data = json_set(data, '$.Price', ?2) WHERE id = ?1`
			)
				.bind(id, price)
				.run()
			return id
		}
		const dear = await make('Dear Lamp', 25000)
		const fair = await make('Fair Lamp', 1000)
		const cheap = await make('Cheap Lamp', 50)

		const statements = inventionPriceCapSql
			.split('\n')
			.filter((line) => !line.startsWith('--'))
			.join('\n')
			.split(';')
			.map((sql) => sql.trim())
			.filter(Boolean)
		expect(statements).toHaveLength(1)
		await env.DB.prepare(statements[0]!).run()

		const price = async (id: number): Promise<number> =>
			(await env.DB.prepare(
				`SELECT json_extract(data, '$.Price') AS price FROM invention WHERE id = ?1`
			)
				.bind(id)
				.first<{ price: number }>())!.price
		expect(await price(dear)).toBe(1000)
		expect(await price(fair)).toBe(1000)
		expect(await price(cheap)).toBe(50)
	})

	test('GET /api/inventions/v1/fromcreators lists a creator’s public inventions', async () => {
		const json = async (creator: string, path: string, body: unknown): Promise<Response> =>
			exports.default.fetch(`${ORIGIN}${path}`, {
				method: 'POST',
				headers: { ...(await bearer(creator)), 'Content-Type': 'application/json' },
				body: JSON.stringify(body),
			})
		const save = async (creator: string, name: string): Promise<number> => {
			const res = await json(creator, '/api/inventions/v9/save', {
				name,
				inventionDataFilename: 'portfolio.inv',
				ugcVersion: 1,
			})
			const id = ((await res.json()) as InventionSaveV9Result).Value?.Invention.InventionId
			if (id === undefined) throw new Error('save failed')
			return id
		}
		const publish = (creator: string, id: number, accessibility: number): Promise<Response> =>
			json(creator, '/api/inventions/v4/publish', {
				InventionId: id,
				Permission: 20,
				Accessibility: accessibility,
			})

		const draft = await save('5301', 'Portfolio Draft')
		const listed = await save('5301', 'Portfolio Public')
		const unlisted = await save('5301', 'Portfolio Unlisted')
		const legacy = await save('5301', 'Portfolio Legacy')
		const other = await save('5302', 'Other Creator')
		await publish('5301', listed, 1)
		await publish('5301', unlisted, 2)
		await publish('5302', other, 1)
		// `v3/publish` names no accessibility, so the record keeps the 0 a save mints.
		await exports.default.fetch(`${ORIGIN}/api/inventions/v3/publish?inventionId=${legacy}`, {
			headers: await bearer('5301'),
		})

		const shelf = async (query: string): Promise<SavedInvention[]> =>
			(await (
				await exports.default.fetch(`${ORIGIN}/api/inventions/v1/fromcreators?${query}`)
			).json()) as SavedInvention[]

		// Published is what lists an invention here, whatever its accessibility: the draft
		// is not on the shelf, the Unlisted one is — and the `v3/publish` one, which stores
		// the 0 a save mints, is served as Public.
		const mine = await shelf('id=5301&skip=0&take=100')
		expect(mine.map((i) => i.InventionId)).toEqual([legacy, unlisted, listed])
		expect(mine.map((i) => i.Accessibility)).toEqual([1, 2, 1])

		// The creator gets the same shelf as anyone: their drafts are `v2/mine`'s alone.
		const own = (await (
			await exports.default.fetch(`${ORIGIN}/api/inventions/v1/fromcreators?id=5301`, {
				headers: await bearer('5301'),
			})
		).json()) as SavedInvention[]
		expect(own.map((i) => i.InventionId)).not.toContain(draft)

		// `id` repeats, newest first across creators, and skip/take page it.
		expect((await shelf('id=5301&id=5302')).map((i) => i.InventionId)).toEqual([
			other,
			legacy,
			unlisted,
			listed,
		])
		expect((await shelf('id=5301&id=5302&skip=1&take=1')).map((i) => i.InventionId)).toEqual([
			legacy,
		])

		// No creator, or one with nothing public, is an empty shelf rather than a 404.
		expect(await shelf('')).toEqual([])
		expect(await shelf('id=999999')).toEqual([])

		// Published, so they would otherwise turn up in the feeds the later tests count.
		for (const [creator, id] of [
			['5301', listed],
			['5301', unlisted],
			['5301', legacy],
			['5302', other],
		] as const) {
			await json(creator, '/api/inventions/v2/delete', { InventionId: id })
		}
	})

	test('GET /api/inventions/v1/toptoday + v1/featured serve the invention feeds', async () => {
		const ids = async (res: Response): Promise<number[]> =>
			((await res.json()) as SavedInvention[]).map((i) => i.InventionId)

		// Both feeds start EMPTY, for different reasons: nothing is flagged IsFeatured, and
		// the only inventions acquired so far in this file are an unpublished one and an id
		// with no invention row — neither of which a public feed may show.
		expect(await ids(await exports.default.fetch(`${ORIGIN}/api/inventions/v1/toptoday`))).toEqual(
			[]
		)
		expect(await ids(await exports.default.fetch(`${ORIGIN}/api/inventions/v1/featured`))).toEqual(
			[]
		)

		const feedInvention = (
			id: number,
			downloads: number,
			extra: Partial<SavedInvention> = {}
		): SavedInvention =>
			({
				InventionId: id,
				CreatorPlayerId: 8080,
				Name: `Feed ${id}`,
				Description: '',
				ImageName: '',
				CurrentVersionNumber: 1,
				CurrentVersion: { InventionId: id, VersionNumber: 1, BlobName: '' },
				IsPublished: true,
				IsFeatured: false,
				HideFromPlayer: false,
				NumDownloads: downloads,
				CheerCount: 0,
				NumPlayersHaveUsedInRoom: 0,
				CreatedAt: '2026-07-01T00:00:00Z',
				...extra,
			}) as unknown as SavedInvention

		for (const inv of [
			feedInvention(201, 500),
			feedInvention(202, 9000, { IsFeatured: true, CreatedAt: '2026-07-02T00:00:00Z' }),
			feedInvention(203, 3000, { IsFeatured: true, CreatedAt: '2026-07-03T00:00:00Z' }),
			// Unpublished/hidden inventions stay out of both feeds, featured or not.
			feedInvention(204, 99999, { IsPublished: false, IsFeatured: true }),
			feedInvention(205, 99999, { HideFromPlayer: true, IsFeatured: true }),
		]) {
			await env.DB.prepare('INSERT INTO invention (data) VALUES (?1)')
				.bind(JSON.stringify(inv))
				.run()
		}

		// Recent acquisitions, which is what "top today" now counts: 201 picked up by three
		// players, 203 by one. 204/205 are acquired too — an unpublished and a hidden
		// invention can still be owned — and must not surface in a public feed.
		for (const accountId of [7001, 7002, 7003]) await grantInvention(env.DB, accountId, 201)
		await grantInvention(env.DB, 7001, 203)
		await grantInvention(env.DB, 7001, 204)
		await grantInvention(env.DB, 7002, 205)
		// 202 was acquired 25 hours ago, just past the trailing 24-hour window, so it is out —
		// the feed really does forget, rather than accumulating every acquisition ever.
		await env.DB.prepare(
			'INSERT INTO inventory_invention (account_id, invention_id, acquired_at) VALUES (?1, ?2, ?3)'
		)
			.bind(7004, 202, new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString())
			.run()

		// Top: most acquisitions in the window first. Download counts no longer rank anything —
		// 202 has the biggest of them and is absent entirely.
		const top = await ids(await exports.default.fetch(`${ORIGIN}/api/inventions/v1/toptoday`))
		expect(top).toEqual([201, 203])

		// Featured: only the flagged, visible inventions — newest first. 201 is published but
		// unflagged, so it stays out however popular it is.
		const featured = await ids(await exports.default.fetch(`${ORIGIN}/api/inventions/v1/featured`))
		expect(featured).toEqual([203, 202])

		// skip/take paginate both feeds.
		const page = await exports.default.fetch(`${ORIGIN}/api/inventions/v1/toptoday?skip=1&take=1`)
		expect(await ids(page)).toEqual([203])
		// Pagination happens after the visibility filter, so the hidden/unpublished
		// acquisitions don't leave holes in a page.
		const firstPage = await exports.default.fetch(`${ORIGIN}/api/inventions/v1/toptoday?take=1`)
		expect(await ids(firstPage)).toEqual([201])
		const featuredPage = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1/featured?skip=1&take=1`
		)
		expect(await ids(featuredPage)).toEqual([202])
	})


	test('invention version loads Studio dependencies without revisiting the source room', async () => {
		const assetId = '55555555-3333-4444-8555-666666666666'
		const response = await exports.default.fetch(`${ORIGIN}/api/inventions/v9/save`, {
			method: 'POST',
			headers: { ...(await bearer('7373')), 'Content-Type': 'application/json' },
			body: JSON.stringify({
				name: 'Studio Dependency',
				inventionDataFilename: 'studio-dependency.inv',
				referencedUnityAssetIds: [assetId],
				referencedInventions: [39],
			}),
		})
		const saved = (await response.json()) as {
			Value: { Invention: { InventionId: number } }
		}
		const id = saved.Value.Invention.InventionId
		// A fresh request has no cached save response or source-room context.
		for (const version of [0, 1]) {
			const result = await exports.default.fetch(
				`${ORIGIN}/api/inventions/v1/version?inventionId=${id}&version=${version}`
			)
			expect(result.status).toBe(200)
			expect(await result.json()).toMatchObject({
				InventionId: id,
				ReferencedUnityAssetIds: [assetId],
				ReferencedInventions: [39],
			})
		}
	})

})
