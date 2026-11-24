import { env } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import '../../api.app'
import { beforeAll, describe, expect, test } from 'vitest'
import { ORIGIN, bearer, setupSchema } from './support/harness'

beforeAll(setupSchema)

describe('public endpoints: outfits, catalogues and the small reads', () => {
	test('GET /outfits/me 401s without a token, serves the empty envelope for a new player', async () => {
		const anon = await exports.default.fetch(`${ORIGIN}/outfits/me`)
		expect(anon.status).toBe(401)
		// Account 77 never saves an outfit, so it keeps getting the new-account envelope.
		const res = await exports.default.fetch(`${ORIGIN}/outfits/me`, { headers: await bearer('77') })
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({
			FaceFeatures: '',
			HairColor: '',
			OutfitSelections: '',
			SkinColor: '',
		})
	})

	test('PUT /outfits/me saves into slot 0; GET reads it back verbatim', async () => {
		// The client's own payload, trimmed to one selection: the point is that the heavy
		// JSON-in-a-string fields survive the round trip as strings, unparsed.
		const outfit = {
			DataVersion: 2,
			LegacyData: {
				SelectionsV1: '193a3bf9-abc0-4d78-8d63-92046908b1c5,,0',
				SelectionsV2:
					'{"selections":[{"PrefabGuid":"193a3bf9-abc0-4d78-8d63-92046908b1c5","CombinationGuid":"","BodyPart":0}]}',
				FaceFeatures: '{"ver":7,"eyeId":"Aeu0yxJXG0qCOLZW5Tcu7A","hideEars":false}',
				SkinColor: 'Dc6StLFk60u5iUTrb3_C3w',
				HairColor: 'UAT0OaWEkUG-mWDIyiX1Kg',
			},
			CustomizationSettings: '{"AvatarVersion":2,"AvatarBodyType":0}',
			Selections: [],
			Slot: 0,
			Name: null,
			Accessibility: 1,
			ThumbnailFileName: null,
		}

		const anon = await exports.default.fetch(`${ORIGIN}/outfits/me`, {
			method: 'PUT',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(outfit),
		})
		expect(anon.status).toBe(401)

		const res = await exports.default.fetch(`${ORIGIN}/outfits/me`, {
			method: 'PUT',
			headers: { ...(await bearer()), 'content-type': 'application/json' },
			body: JSON.stringify(outfit),
		})
		expect(res.status).toBe(200)
		// The save answers the base envelope — three keys, no `Value`, and NOT the outfit
		// just sent. Note the mixed casing: `Success`/`Error` but `error_id`.
		expect(await res.json()).toEqual({ Success: true, Error: null, error_id: null })

		// The read serves it back byte-for-byte — the JSON-in-a-string fields are still
		// strings, not re-encoded objects.
		const read = await exports.default.fetch(`${ORIGIN}/outfits/me`, { headers: await bearer() })
		expect(await read.json()).toEqual(outfit)

		// Re-saving overwrites slot 0 rather than adding a second row.
		const changed = { ...outfit, LegacyData: { ...outfit.LegacyData, SkinColor: 'changed' } }
		await exports.default.fetch(`${ORIGIN}/outfits/me`, {
			method: 'PUT',
			headers: { ...(await bearer()), 'content-type': 'application/json' },
			body: JSON.stringify(changed),
		})
		const reread = await exports.default.fetch(`${ORIGIN}/outfits/me`, { headers: await bearer() })
		expect(await reread.json()).toEqual(changed)
		const rows = await env.DB.prepare(
			'SELECT COUNT(*) AS n FROM outfit WHERE account_id = 42'
		).first<{ n: number }>()
		expect(rows?.n).toBe(1)

		// A save naming another slot does not touch what the caller is wearing.
		await exports.default.fetch(`${ORIGIN}/outfits/me`, {
			method: 'PUT',
			headers: { ...(await bearer()), 'content-type': 'application/json' },
			body: JSON.stringify({ ...changed, Slot: 3, Name: 'slot three' }),
		})
		const worn = await exports.default.fetch(`${ORIGIN}/outfits/me`, { headers: await bearer() })
		expect(((await worn.json()) as { Name: string | null }).Name).toBe(null)
	})

	test('PUT /outfits/me refuses an aura or body paint without Plus', async () => {
		const outfit = (auraId: number | null, bodyPaint: string | null, Slot: number) => ({
			DataVersion: 10,
			CustomizationSettings: JSON.stringify({
				AvatarVersion: 10,
				...(auraId !== null && { AuraData: { Id: auraId } }),
				...(bodyPaint !== null && { BodyPaint: bodyPaint }),
			}),
			Selections: [],
			Slot,
		})
		const put = async (body: unknown, headers: Record<string, string>) =>
			exports.default.fetch(`${ORIGIN}/outfits/me`, {
				method: 'PUT',
				headers: { ...headers, 'content-type': 'application/json' },
				body: JSON.stringify(body),
			})
		const paint = '44d7e2a4-ae8d-4b95-8686-63e0f7d1ef8b'

		// No Plus: an aura, body paint, or both are refused and nothing lands in the slot.
		const refused = await put(outfit(14, null, 5), await bearer('4444'))
		expect(refused.status).toBe(403)
		expect(await refused.json()).toEqual({
			Success: false,
			Error: 'Rec Room Plus is required to wear an aura',
			error_id: null,
		})
		const painted = await put(outfit(null, paint, 5), await bearer('4444'))
		expect(painted.status).toBe(403)
		expect(((await painted.json()) as { Error: string }).Error).toBe(
			'Rec Room Plus is required to wear body paint'
		)
		const both = await put(outfit(14, paint, 5), await bearer('4444'))
		expect(((await both.json()) as { Error: string }).Error).toBe(
			'Rec Room Plus is required to wear an aura or body paint'
		)
		const saved = await exports.default.fetch(`${ORIGIN}/outfits/me/saved`, {
			headers: await bearer('4444'),
		})
		expect(((await saved.json()) as Array<{ Slot: number }>).some((o) => o.Slot === 5)).toBe(
			false
		)

		// No Plus, neither perk (absent, aura Id 0, empty or all-zero paint): saves as before.
		expect((await put(outfit(null, null, 0), await bearer('4444'))).status).toBe(200)
		expect((await put(outfit(0, '', 0), await bearer('4444'))).status).toBe(200)
		expect(
			(await put(outfit(0, '00000000-0000-0000-0000-000000000000', 0), await bearer('4444'))).status
		).toBe(200)

		// Plus: both save.
		const plus = await put(outfit(14, paint, 5), await bearer('4444', undefined, undefined, true))
		expect(plus.status).toBe(200)
		expect(await plus.json()).toEqual({ Success: true, Error: null, error_id: null })
	})

	test('GET /outfits/me/saved lists every saved slot, ordered by slot', async () => {
		const anon = await exports.default.fetch(`${ORIGIN}/outfits/me/saved`)
		expect(anon.status).toBe(401)

		// A distinct account, so this doesn't depend on what the tests above saved for 42.
		const saved = async (sub: string) => {
			const res = await exports.default.fetch(`${ORIGIN}/outfits/me/saved`, {
				headers: await bearer(sub),
			})
			expect(res.status).toBe(200)
			return (await res.json()) as Array<Record<string, unknown>>
		}

		// A player who has never saved gets [], not the empty-outfit envelope `/outfits/me`
		// serves — an empty wardrobe is an empty list.
		expect(await saved('4242')).toEqual([])

		const outfit = (slot: number, name: string | null) => ({
			DataVersion: 2,
			LegacyData: {
				SelectionsV1: '193a3bf9-abc0-4d78-8d63-92046908b1c5,,0',
				SelectionsV2: '{"selections":[]}',
				FaceFeatures: '{"ver":7}',
				SkinColor: 'Dc6StLFk60u5iUTrb3_C3w',
				HairColor: 'UAT0OaWEkUG-mWDIyiX1Kg',
			},
			CustomizationSettings: '{"AvatarVersion":2,"AvatarBodyType":0}',
			Selections: [],
			Slot: slot,
			Name: name,
			Accessibility: 1,
			ThumbnailFileName: null,
		})

		// Saved out of order, to prove the list is ordered by slot rather than by write time.
		for (const [slot, name] of [
			[2, 'two'],
			[0, null],
		] as Array<[number, string | null]>) {
			await exports.default.fetch(`${ORIGIN}/outfits/me`, {
				method: 'PUT',
				headers: { ...(await bearer('4242')), 'content-type': 'application/json' },
				body: JSON.stringify(outfit(slot, name)),
			})
		}

		// Slot 0 is in the list: it is the outfit being worn, but it is a saved slot too, and
		// the client picks the slot it writes. Each row comes back verbatim.
		expect(await saved('4242')).toEqual([outfit(0, null), outfit(2, 'two')])

		// Another account's wardrobe is its own.
		expect(await saved('4343')).toEqual([])
	})

	test('POST /outfits/bulk serves each account’s worn outfit, keyed by id', async () => {
		const bulk = async (body: unknown, sub?: string) =>
			exports.default.fetch(`${ORIGIN}/outfits/bulk`, {
				method: 'POST',
				headers: {
					...(sub === undefined ? {} : await bearer(sub)),
					'content-type': 'application/json',
				},
				body: JSON.stringify(body),
			})

		// Two accounts with a saved outfit, and one with none.
		const outfitFor = (skin: string) => ({
			DataVersion: 2,
			LegacyData: {
				SelectionsV1: '193a3bf9-abc0-4d78-8d63-92046908b1c5,,0',
				SelectionsV2: '{"selections":[]}',
				FaceFeatures: '{"ver":7}',
				SkinColor: skin,
				HairColor: 'UAT0OaWEkUG-mWDIyiX1Kg',
			},
			CustomizationSettings: '{"AvatarVersion":2,"AvatarBodyType":0}',
			Selections: [],
			Slot: 0,
			Name: '',
			Accessibility: 1,
			ThumbnailFileName: null,
		})
		const saved = new Map([
			[187, outfitFor('skin-187')],
			[220, outfitFor('skin-220')],
		])
		for (const [accountId, outfit] of saved) {
			const res = await exports.default.fetch(`${ORIGIN}/outfits/me`, {
				method: 'PUT',
				headers: { ...(await bearer(String(accountId))), 'content-type': 'application/json' },
				body: JSON.stringify(outfit),
			})
			expect(res.status).toBe(200)
		}

		expect((await bulk({ AccountIds: [187] })).status).toBe(401)

		const res = await bulk(
			{ AccountIds: [187, 220], UnityAssetTarget: null, UnityAssetVersion: null },
			'42'
		)
		expect(res.status).toBe(200)
		// A map keyed by the account id as a STRING, each value the outfit exactly as saved —
		// the JSON-in-a-string fields are still strings.
		expect(await res.json()).toEqual({
			OutfitsByAccountId: {
				'187': saved.get(187),
				'220': saved.get(220),
			},
		})

		// An account with nothing saved is ABSENT rather than carrying a null, and a repeated
		// id collapses instead of appearing twice.
		const sparse = await bulk({ AccountIds: [187, 999888, 187] }, '42')
		expect(await sparse.json()).toEqual({ OutfitsByAccountId: { '187': saved.get(187) } })

		// No ids is an empty map, not every outfit on the server.
		expect(await (await bulk({ AccountIds: [] }, '42')).json()).toEqual({ OutfitsByAccountId: {} })

		// 99 distinct accounts is the most one request may name — one query, one round trip.
		const atCap = [...Array.from({ length: 98 }, (_, i) => 500000 + i), 220]
		expect(await (await bulk({ AccountIds: atCap }, '42')).json()).toEqual({
			OutfitsByAccountId: { '220': saved.get(220) },
		})
		// One more is refused rather than answered in part, which would read as "those
		// accounts have no outfit". Duplicates don't count against the cap.
		expect((await bulk({ AccountIds: [...atCap, 500999] }, '42')).status).toBe(400)
		expect((await bulk({ AccountIds: [...atCap, ...atCap] }, '42')).status).toBe(200)

		// An unparseable body is a 400, like the save's. (A body that parses but isn't an
		// object — a bare string, say — names no accounts and so answers an empty map.)
		const bad = await exports.default.fetch(`${ORIGIN}/outfits/bulk`, {
			method: 'POST',
			headers: { ...(await bearer('42')), 'content-type': 'application/json' },
			body: 'not json',
		})
		expect(bad.status).toBe(400)
	})

	test('PUT /outfits/me 400s on an unparseable body', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/outfits/me`, {
			method: 'PUT',
			headers: { ...(await bearer()), 'content-type': 'application/json' },
			body: 'not json',
		})
		expect(res.status).toBe(400)
	})

	test('GET /api/players/v1/progression/xpEarnedToday is a bare 0', async () => {
		// A plain int on the client. It must not fall through to `/progression/:id`, which
		// would read the path segment as an account id and answer a progression OBJECT.
		const res = await exports.default.fetch(`${ORIGIN}/api/players/v1/progression/xpEarnedToday`)
		expect(res.status).toBe(200)
		expect(await res.json()).toBe(0)
	})

	test('GET /api/progressionEvents/active is a bare 18 (no auth)', async () => {
		// A hardcoded stub: the id of an archived event (0 would mean "no active event").
		// A 404 would stall the client's load instead.
		const res = await exports.default.fetch(`${ORIGIN}/api/progressionEvents/active`)
		expect(res.status).toBe(200)
		expect(await res.json()).toBe(18)
	})

	test('GET /api/progressionEvents/event/:id serves the archived event verbatim', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/progressionEvents/event/18`)
		expect(res.status).toBe(200)
		expect(res.headers.get('content-type')).toContain('application/json')
		expect(await res.json()).toMatchObject({
			ProgressionEventId: 18,
			Name: 'Yetis Challenge',
			Rewards: [],
			KeepsakeRoomLists: [],
			EventLeaderboardId: 18,
		})

		// A keepsake room's id is 64-bit: it has to reach the client as written, not as the
		// nearest double (…705361 parses to …705000), so the body is checked as text.
		const base = await exports.default.fetch(`${ORIGIN}/api/progressionEvents/event/8`)
		expect(await base.text()).toContain('"RoomId": 8364812036745705361')

		// The archive has gaps, and an id it doesn't hold is a 404.
		const missing = await exports.default.fetch(`${ORIGIN}/api/progressionEvents/event/4`)
		expect(missing.status).toBe(404)
	})

	test('GET /api/progressionEvents/record/:id is an empty record for the caller', async () => {
		const url = `${ORIGIN}/api/progressionEvents/record/18`
		expect((await exports.default.fetch(url)).status).toBe(401)

		const res = await exports.default.fetch(url, { headers: await bearer('2') })
		expect(res.status).toBe(200)
		expect(await res.json()).toStrictEqual({
			AccountId: 2,
			ProgressionEventId: 18,
			Xp: 0,
			GameMinutesToday: 0,
			RewardsCollected: 0,
			BonusRewardsCollected: 0,
			XpBoostLastPurchasedAt: null,
			PremiumRewardsCollected: 0,
			LimitedRewardCollectionState: 0,
		})

		// The id is echoed, whichever event is asked for.
		const other = await exports.default.fetch(`${ORIGIN}/api/progressionEvents/record/7`, {
			headers: await bearer('2'),
		})
		expect(await other.json()).toMatchObject({ ProgressionEventId: 7 })
	})

	test('GET /api/purchasableXpBoosts/activations is the empty page', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/purchasableXpBoosts/activations`)
		expect(res.status).toBe(200)
		expect(await res.json()).toStrictEqual({ Results: [], TotalResults: 0 })
	})

	test('GET /api/rooms/v1/filters returns an object with filter arrays', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/rooms/v1/filters`)
		expect(res.status).toBe(200)
		const body = (await res.json()) as { PinnedFilters: string[]; PopularFilters: string[] }
		expect(Array.isArray(body.PinnedFilters)).toBe(true)
		expect(Array.isArray(body.PopularFilters)).toBe(true)
	})

	test('GET /api/keepsakes/globalconfig returns the keepsake config', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/keepsakes/globalconfig`)
		expect(res.status).toBe(200)
		// Off: the reference serves an empty keepsake read set, and the room panel throws a
		// NullReferenceException building its icon list against it. See the route's description.
		expect(await res.json()).toMatchObject({ KeepsakeFeatureEnabled: false })
	})

	test('GET /api/keepsakes/rooms/:id and /events/:id answer empty objects; categories an empty result set', async () => {
		// Objects with empty collections, not 204s: the client deserializes these and maps
		// `KeepsakeInstanceIds`, so a bodiless 204 (or the 404 the events path used to give)
		// left its model null and threw on every room-panel refresh.
		const room = await exports.default.fetch(`${ORIGIN}/api/keepsakes/rooms/1`)
		expect(room.status).toBe(200)
		expect(await room.json()).toEqual({ KeepsakeRoomId: 1, KeepsakeInstanceIds: [] })
		const event = await exports.default.fetch(`${ORIGIN}/api/keepsakes/events/18`)
		expect(event.status).toBe(200)
		expect(await event.json()).toEqual({
			KeepsakeProgressionEventId: 18,
			KeepsakeProgressionEventIds: [],
			KeepsakeInstanceIds: [],
		})
		// A result set, not a list: the client parses this one as an object and an array
		// fails it outright ("expected '{', actual '['").
		const cats = await exports.default.fetch(`${ORIGIN}/api/keepsakes/categories`)
		expect(cats.status).toBe(200)
		expect(await cats.json()).toEqual({ Results: [], TotalResults: 0 })
	})

	test('POST /statsigUserProperties returns the StatsigEnabled flag', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/statsigUserProperties`, { method: 'POST' })
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ success: true })
	})

	test('GET /voice/config returns an object', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/voice/config`)
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({})
	})

})
