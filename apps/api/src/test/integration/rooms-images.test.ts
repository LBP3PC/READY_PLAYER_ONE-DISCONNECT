import { env } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { createImage, getImageByName } from '@repo/domain'
import '../../api.app'
import type { SavedImage } from '@repo/domain'
import { beforeAll, describe, expect, test } from 'vitest'
import { ORIGIN, PNG_BYTES, bearer, setupSchema } from './support/harness'

beforeAll(setupSchema)

describe('rooms', () => {
	test('POST /api/rooms/v1/verifyRole checks creator + room roles', async () => {
		const verify = async (fields: Record<string, string>, sub?: string): Promise<boolean> => {
			const res = await exports.default.fetch(`${ORIGIN}/api/rooms/v1/verifyRole`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/x-www-form-urlencoded',
					...(sub ? await bearer(sub) : {}),
				},
				body: new URLSearchParams(fields).toString(),
			})
			expect(res.status).toBe(200)
			return (await res.json()) as boolean
		}

		// No token → false.
		expect(await verify({ roomId: '2', role: '255' })).toBe(false)
		// Creator (account 1 owns room 2) → true regardless of role.
		expect(await verify({ roomId: '2', role: '255', context: 'MakerPen' }, '1')).toBe(true)
		// Non-creator with no role in the room → false.
		expect(await verify({ roomId: '2', role: '30' }, '42')).toBe(false)
		// `context: MakerPen` fait exception : le Maker Pen s'ouvre à tout joueur connecté, dans
		// n'importe quelle room — sinon il restait fermé partout sauf chez le créateur.
		expect(await verify({ roomId: '2', role: '255', context: 'MakerPen' }, '42')).toBe(true)
		expect(await verify({ roomId: '99999', role: '255', context: 'MakerPen' }, '42')).toBe(true)
		// Un appel sans jeton n'est pas un joueur : le pen reste fermé.
		expect(await verify({ roomId: '2', role: '255', context: 'MakerPen' })).toBe(false)
		// Account 42 holds Role 30 in room 3 → passes when requesting ≤ 30…
		expect(await verify({ roomId: '3', role: '30' }, '42')).toBe(true)
		// …but not a higher role.
		expect(await verify({ roomId: '3', role: '255' }, '42')).toBe(false)
		// Unknown room → false.
		expect(await verify({ roomId: '99999', role: '0' }, '42')).toBe(false)
	})
})


describe('images', () => {
	test('POST /api/images/v4/uploadsaved stores the file in R2 and returns its name', async () => {
		const bytes = new Uint8Array([...PNG_BYTES, 1, 2, 3, 4])
		const fd = new FormData()
		fd.append('imgMeta', JSON.stringify({ savedImageType: 1 })) // ShareCamera
		fd.append('image', new File([bytes], 'avatar.png', { type: 'image/png' }))

		const res = await exports.default.fetch(`${ORIGIN}/api/images/v4/uploadsaved`, {
			method: 'POST',
			headers: await bearer(),
			body: fd,
		})
		expect(res.status).toBe(200)
		const { ImageName } = (await res.json()) as { ImageName: string }
		// Keyed by <type>/<date>/<uuid>.<ext> (the type folder mirrors the CDN layout).
		expect(ImageName).toMatch(
			/^sharecamera\/\d{4}-\d{2}-\d{2}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png$/
		)

		// The object is in the shared bucket under that key.
		const stored = await env.IMAGES.get(ImageName)
		expect(stored).not.toBeNull()
		expect(new Uint8Array(await stored!.arrayBuffer())).toEqual(bytes)

		// A metadata row was created, and it's readable by name via /api/images/v6.
		const meta = (await (
			await exports.default.fetch(`${ORIGIN}/api/images/v6?name=${ImageName}`)
		).json()) as { ImageName: string; PlayerId: number; Id: number; CheerCount: number }
		expect(meta.ImageName).toBe(ImageName)
		expect(meta.PlayerId).toBe(42)
		// `Id`, not `SavedImageId` — v6 serves the raw record, unlike the player lists.
		expect(typeof meta.Id).toBe('number')
		expect(meta.CheerCount).toBe(0)
	})

	// The part's filename and content-type are the uploader's claims, and the `img`
	// worker serves the object under whatever type is stored — so an HTML body under an
	// image name would be a page on the image origin. The bytes decide, and only images
	// get in.
	test('POST /api/images/v4/uploadsaved refuses a file whose bytes are not an image', async () => {
		const objectsBefore = (await env.IMAGES.list()).objects.length
		const fd = new FormData()
		fd.append('imgMeta', JSON.stringify({ savedImageType: 1 }))
		fd.append('image', new File(['<script>alert(1)</script>'], 'photo.jpg', { type: 'image/jpeg' }))
		const res = await exports.default.fetch(`${ORIGIN}/api/images/v4/uploadsaved`, {
			method: 'POST',
			headers: await bearer(),
			body: fd,
		})
		expect(res.status).toBe(400)
		expect(await res.json()).toEqual({ error: 'image is not a PNG or JPEG image' })
		expect((await env.IMAGES.list()).objects).toHaveLength(objectsBefore)
	})

	test('POST /api/images/v4/uploadsaved stores the type and extension the bytes say, not the claim', async () => {
		const fd = new FormData()
		fd.append('imgMeta', JSON.stringify({ savedImageType: 1 }))
		// A real PNG posted as a JPEG under an HTML name.
		fd.append('image', new File([PNG_BYTES], 'photo.html', { type: 'text/html' }))
		const res = await exports.default.fetch(`${ORIGIN}/api/images/v4/uploadsaved`, {
			method: 'POST',
			headers: await bearer(),
			body: fd,
		})
		expect(res.status).toBe(200)
		const { ImageName } = (await res.json()) as { ImageName: string }
		expect(ImageName).toMatch(/\.png$/)
		const stored = await env.IMAGES.get(ImageName)
		expect(stored?.httpMetadata?.contentType).toBe('image/png')
	})

	test('GET /api/images/v1/slideshow is public and joins username + room name', async () => {
		// Seed a public image (Accessibility 1) taken in RecCenter (room 2) by account 42.
		await env.DB.prepare('INSERT INTO image (data) VALUES (?1)')
			.bind(
				JSON.stringify({
					Id: 9001,
					Type: 1,
					Accessibility: 1,
					AccessibilityLocked: false,
					ImageName: 'slide9001.jpg',
					Description: null,
					PlayerId: 42,
					TaggedPlayerIds: [7, 8],
					RoomId: 2,
					PlayerEventId: null,
					CreatedAt: new Date().toISOString(),
					CheerCount: 0,
					CommentCount: 0,
				})
			)
			.run()

		// No token — the slideshow is public.
		const res = await exports.default.fetch(`${ORIGIN}/api/images/v1/slideshow`)
		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			Images: Array<Record<string, unknown>>
			ValidTill: string
		}
		expect(body.ValidTill).toMatch(/Z$/)
		const slide = body.Images.find((i) => i.SavedImageId === 9001)
		expect(slide).toMatchObject({
			SavedImageId: 9001,
			ImageName: 'slide9001.jpg',
			Username: 'Tester', // account 42 seeded above
			RoomName: 'RecCenter', // room 2
			RoomId: 2,
			SavedImageType: 1,
			Accessibility: 1,
			PlayerIds: [7, 8],
		})
	})

	// The feed is anonymous, so a private photo (Accessibility 0) must never reach it —
	// there is no viewer it could be unlocked for. It once accepted 0 alongside 1.
	test('GET /api/images/v1/slideshow leaves private photos out', async () => {
		const pub = await createImage(env.DB, {
			imageName: 'slidepublic.jpg',
			playerId: 42,
			roomId: 2,
			accessibility: 1,
		})
		const priv = await createImage(env.DB, {
			imageName: 'slideprivate.jpg',
			playerId: 42,
			roomId: 2,
			accessibility: 0,
		})
		// A non-photo (room thumbnail) that happens to be public stays out too.
		const thumb = await createImage(env.DB, {
			imageName: 'slidethumb.jpg',
			playerId: 42,
			roomId: 2,
			type: 3,
			accessibility: 1,
		})

		const res = await exports.default.fetch(`${ORIGIN}/api/images/v1/slideshow?take=100`)
		expect(res.status).toBe(200)
		const ids = ((await res.json()) as { Images: Array<{ SavedImageId: number }> }).Images.map(
			(i) => i.SavedImageId
		)
		expect(ids).toContain(pub.Id)
		expect(ids).not.toContain(priv.Id)
		expect(ids).not.toContain(thumb.Id)
	})

	// Every slide is captioned with the room it was taken in, so a photo with no room
	// tagged (RoomId null, or a stray 0) stays out of the feed.
	test('GET /api/images/v1/slideshow leaves photos with no room out', async () => {
		const tagged = await createImage(env.DB, {
			imageName: 'slideroom.jpg',
			playerId: 42,
			roomId: 2,
		})
		const untagged = await createImage(env.DB, { imageName: 'slidenoroom.jpg', playerId: 42 })
		const zero = await createImage(env.DB, { imageName: 'slidezeroroom.jpg', playerId: 42 })
		await env.DB.prepare("UPDATE image SET data = json_set(data, '$.RoomId', 0) WHERE id = ?1")
			.bind(zero.Id)
			.run()

		const res = await exports.default.fetch(`${ORIGIN}/api/images/v1/slideshow?take=100`)
		expect(res.status).toBe(200)
		const ids = ((await res.json()) as { Images: Array<{ SavedImageId: number }> }).Images.map(
			(i) => i.SavedImageId
		)
		expect(ids).toContain(tagged.Id)
		expect(ids).not.toContain(untagged.Id)
		expect(ids).not.toContain(zero.Id)
	})

	// The feed is public and unauthenticated, so `take` is clamped rather than trusted:
	// without the cap a single anonymous request could pull the whole image table through
	// the two joins behind it.
	test('GET /api/images/v1/slideshow serves 10 by default and caps take at 100', async () => {
		// 120 public ShareCamera photos — more than both the default and the cap.
		for (let i = 0; i < 120; i++) {
			await createImage(env.DB, { imageName: `bulkslide${i}.jpg`, playerId: 42, roomId: 2 })
		}
		const feed = async (query: string) => {
			const res = await exports.default.fetch(`${ORIGIN}/api/images/v1/slideshow${query}`)
			expect(res.status).toBe(200)
			return ((await res.json()) as { Images: unknown[] }).Images.length
		}

		expect(await feed('')).toBe(10)
		expect(await feed('?take=25')).toBe(25)
		expect(await feed('?take=500')).toBe(100)
		// Junk and non-positive takes fall back rather than erroring or emptying the stage.
		expect(await feed('?take=0')).toBe(10)
		expect(await feed('?take=-5')).toBe(10)
		expect(await feed('?take=lots')).toBe(10)
	})

	// The last 7 days' most-cheered photos lead; older ones (newest first) follow so a
	// quiet stretch still fills the stage — for the game's slideshow and the website's hero
	// alike.
	test('GET /api/images/v1/slideshow ranks 7 days by cheers, then tops up', async () => {
		// Other tests' photos share this table; start from an empty one so the order is ours.
		await env.DB.prepare('DELETE FROM image').run()
		const day = 24 * 60 * 60 * 1000
		const seed = async (imageName: string, ageDays: number, cheers: number) => {
			const img = await createImage(env.DB, { imageName, playerId: 42, roomId: 2 })
			await env.DB.prepare(
				"UPDATE image SET data = json_set(data, '$.CreatedAt', ?2, '$.CheerCount', ?3) WHERE id = ?1"
			)
				.bind(img.Id, new Date(Date.now() - ageDays * day).toISOString(), cheers)
				.run()
			return img.Id
		}
		const oldest = await seed('cheeroldest.jpg', 40, 5)
		const old = await seed('cheerold.jpg', 10, 99) // outside the window, however cheered
		const mid = await seed('cheermid.jpg', 6, 3) // older than the top photo, inside 7 days
		const low = await seed('cheerlow.jpg', 2, 1)
		const top = await seed('cheertop.jpg', 5, 8)
		const none = await seed('cheernone.jpg', 1, 0)

		const res = await exports.default.fetch(`${ORIGIN}/api/images/v1/slideshow`)
		expect(res.status).toBe(200)
		const ids = ((await res.json()) as { Images: Array<{ SavedImageId: number }> }).Images.map(
			(i) => i.SavedImageId
		)
		expect(ids).toEqual([top, mid, low, none, old, oldest])
	})

	test('GET /api/images/v5/bulk resolves image records by id, in request order', async () => {
		const one = await createImage(env.DB, { imageName: 'bulkone.jpg', playerId: 7101 })
		const two = await createImage(env.DB, { imageName: 'bulktwo.jpg', playerId: 7102 })
		// Not public: a bulk lookup must not hand this back, or sequential ids would make
		// every private photo readable by anyone who counts.
		const hidden = await createImage(env.DB, {
			imageName: 'bulkhidden.jpg',
			playerId: 7103,
			accessibility: 0,
		})

		const bulk = async (query: string) =>
			(await (await exports.default.fetch(`${ORIGIN}/api/images/v5/bulk${query}`)).json()) as Array<
				Record<string, unknown>
			>

		// Request order, not id order — the client lines the answers up with what it asked for.
		const both = await bulk(`?ids=${two.Id}&ids=${one.Id}`)
		expect(both.map((i) => i.SavedImageId)).toEqual([two.Id, one.Id])
		// The ImagesPlayer projection plus ClubId — not the raw SavedImage (`Id`/`Type`,
		// `TaggedPlayerIds`).
		expect(Object.keys(both[0]).sort()).toEqual(
			[
				'SavedImageId',
				'ImageName',
				'PlayerId',
				'RoomId',
				'PlayerEventId',
				'ClubId',
				'Description',
				'Accessibility',
				'AccessibilityLocked',
				'SavedImageType',
				'CreatedAt',
				'CheerCount',
				'CommentCount',
			].sort()
		)
		expect(both[0]).toMatchObject({
			SavedImageId: two.Id,
			SavedImageType: two.Type,
			ImageName: 'bulktwo.jpg',
			PlayerId: 7102,
			ClubId: null,
		})

		// An unknown id and a non-public one are absent rather than errors or holes, so the
		// answer can be shorter than the request.
		expect(
			(await bulk(`?ids=${one.Id}&ids=999999&ids=${hidden.Id}`)).map((i) => i.SavedImageId)
		).toEqual([one.Id])

		// No ids at all is an empty array.
		expect(await bulk('')).toEqual([])

		// More ids than D1 will bind in one query (100) — the lookup has to split.
		const many = [...Array.from({ length: 130 }, (_, i) => 800000 + i), one.Id, two.Id]
		expect(
			(await bulk(`?${many.map((id) => `ids=${id}`).join('&')}`)).map((i) => i.SavedImageId)
		).toEqual([one.Id, two.Id])
	})

	test('POST /api/images/v1/cheer persists, syncs CheerCount, and the bulk lookup reflects it', async () => {
		// Seed an image to cheer.
		// Its own player id: 700's photos are asserted on exactly in the player-list test.
		const img = await createImage(env.DB, { imageName: 'cheerme.jpg', playerId: 7001 })
		const cheerBody = JSON.stringify({ SavedImageId: img.Id, Cheer: true })

		// No token → 401.
		expect(
			(
				await exports.default.fetch(`${ORIGIN}/api/images/v1/cheer`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: cheerBody,
				})
			).status
		).toBe(401)

		const cheer = async (cheerVal: boolean, sub = '42') =>
			exports.default.fetch(`${ORIGIN}/api/images/v1/cheer`, {
				method: 'POST',
				headers: { ...(await bearer(sub)), 'Content-Type': 'application/json' },
				body: JSON.stringify({ SavedImageId: img.Id, Cheer: cheerVal }),
			})
		const cheerCount = async (): Promise<number> => {
			const row = await env.DB.prepare('SELECT data FROM image WHERE id = ?1')
				.bind(img.Id)
				.first<{ data: string }>()
			return (JSON.parse(row!.data) as { CheerCount: number }).CheerCount
		}

		// Account 42 cheers → CheerCount syncs to 1 (a real integer, not 1.0).
		expect((await cheer(true)).status).toBe(200)
		const rawAfter = await env.DB.prepare('SELECT data FROM image WHERE id = ?1')
			.bind(img.Id)
			.first<{ data: string }>()
		expect(rawAfter!.data).toContain('"CheerCount":1')
		expect(rawAfter!.data).not.toContain('"CheerCount":1.0')
		expect(await cheerCount()).toBe(1)

		// Re-cheering is idempotent on the count.
		await cheer(true)
		expect(await cheerCount()).toBe(1)

		// Un-cheer → count back to 0.
		await cheer(false)
		expect(await cheerCount()).toBe(0)
	})

	test('GET|PUT /api/players/v1/playerPhotoTaggingSetting round-trips the preference', async () => {
		const path = `${ORIGIN}/api/players/v1/playerPhotoTaggingSetting`
		const read = async (sub: string) => exports.default.fetch(path, { headers: await bearer(sub) })
		const write = async (sub: string, body: unknown) =>
			exports.default.fetch(path, {
				method: 'PUT',
				headers: { ...(await bearer(sub)), 'Content-Type': 'application/json' },
				body: JSON.stringify(body),
			})

		// Both are auth-gated.
		expect((await exports.default.fetch(path)).status).toBe(401)
		expect((await exports.default.fetch(path, { method: 'PUT' })).status).toBe(401)

		// A player who has never set one reads 0 — a bare integer, not an envelope.
		const initial = await read('710')
		expect(initial.status).toBe(200)
		expect(await initial.text()).toBe('0')

		// The PUT answers the stored value, and the GET agrees afterwards.
		expect(await (await write('710', { Setting: 2 })).text()).toBe('2')
		expect(await (await read('710')).text()).toBe('2')

		// It's stored under `playerPhotoTaggingSetting` in the player's settings bag...
		const stored = await env.RECFLARE_PLAYER_SETTINGS.get<Record<string, string>>(
			'player:710',
			'json'
		)
		expect(stored?.playerPhotoTaggingSetting).toBe('2')

		// ...and the write MERGES: the player's other settings survive it.
		await env.RECFLARE_PLAYER_SETTINGS.put(
			'player:711',
			JSON.stringify({ 'Recroom.OOBE': '77', playerPhotoTaggingSetting: '1' })
		)
		expect(await (await read('711')).text()).toBe('1')
		await write('711', { Setting: 0 })
		expect(
			await env.RECFLARE_PLAYER_SETTINGS.get<Record<string, string>>('player:711', 'json')
		).toEqual({ 'Recroom.OOBE': '77', playerPhotoTaggingSetting: '0' })

		// The setting is per-player.
		expect(await (await read('710')).text()).toBe('2')

		// Re-posting the stored value writes nothing to KV: the raw value is seeded with
		// whitespace JSON.stringify never produces, and it survives the PUT untouched.
		const padded = '{ "Recroom.OOBE": "77", "playerPhotoTaggingSetting": "1" }'
		await env.RECFLARE_PLAYER_SETTINGS.put('player:712', padded)
		expect(await (await write('712', { Setting: 1 })).text()).toBe('1')
		expect(await env.RECFLARE_PLAYER_SETTINGS.get('player:712', 'text')).toBe(padded)

		// A body with no readable Setting leaves the stored value alone rather than writing 0
		// — and answers what the player still has.
		expect(await (await write('710', { Nothing: true })).text()).toBe('2')
		expect(await (await read('710')).text()).toBe('2')

		// A form body and the lowercase spelling both parse, as does a numeric string.
		const form = await exports.default.fetch(path, {
			method: 'PUT',
			headers: {
				...(await bearer('710')),
				'Content-Type': 'application/x-www-form-urlencoded',
			},
			body: new URLSearchParams({ setting: '3' }).toString(),
		})
		expect(await form.text()).toBe('3')
		expect(await (await read('710')).text()).toBe('3')
	})

	test('GET /api/images/v5/cheered/bulk reports per-id cheer state for the caller (auth-gated)', async () => {
		const img = await createImage(env.DB, { imageName: 'bulkcheer.jpg', playerId: 701 })
		const other = 999999

		// No token → 401.
		expect(
			(await exports.default.fetch(`${ORIGIN}/api/images/v5/cheered/bulk?id=${img.Id}`)).status
		).toBe(401)

		const bulk = async (sub: string) =>
			(await (
				await exports.default.fetch(
					`${ORIGIN}/api/images/v5/cheered/bulk?id=${img.Id}&id=${other}`,
					{ headers: await bearer(sub) }
				)
			).json()) as Array<{ SavedImageId: number; IsCheered: boolean }>

		// Before cheering: one entry per requested id, in order, all false.
		expect(await bulk('42')).toEqual([
			{ SavedImageId: img.Id, IsCheered: false },
			{ SavedImageId: other, IsCheered: false },
		])

		// Account 42 cheers the image.
		await exports.default.fetch(`${ORIGIN}/api/images/v1/cheer`, {
			method: 'POST',
			headers: { ...(await bearer('42')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ SavedImageId: img.Id, Cheer: true }),
		})

		// The cheerer sees it cheered; a different player does not.
		expect((await bulk('42')).find((x) => x.SavedImageId === img.Id)?.IsCheered).toBe(true)
		expect((await bulk('43')).find((x) => x.SavedImageId === img.Id)?.IsCheered).toBe(false)

		// No ids → empty array.
		const empty = await exports.default.fetch(`${ORIGIN}/api/images/v5/cheered/bulk`, {
			headers: await bearer('42'),
		})
		expect(await empty.json()).toEqual([])

		// The client POSTs the ids as a form body of repeated `id` fields — a photo grid asks
		// about a whole page at once, far more than belongs in a URL. Same answer as the GET.
		const posted = await exports.default.fetch(`${ORIGIN}/api/images/v5/cheered/bulk`, {
			method: 'POST',
			headers: {
				...(await bearer('42')),
				'Content-Type': 'application/x-www-form-urlencoded',
			},
			body: `id=${img.Id}&id=${other}`,
		})
		expect(posted.status).toBe(200)
		expect(await posted.json()).toEqual([
			{ SavedImageId: img.Id, IsCheered: true },
			{ SavedImageId: other, IsCheered: false },
		])
		expect(
			(await exports.default.fetch(`${ORIGIN}/api/images/v5/cheered/bulk`, { method: 'POST' }))
				.status
		).toBe(401)

		// A full page of ids: D1 caps a query at 100 bound parameters and the player id takes
		// one, so the lookup has to split rather than fail — the client really does send ~100.
		const page = [img.Id, ...Array.from({ length: 120 }, (_, i) => 900000 + i)]
		const fullPage = await exports.default.fetch(`${ORIGIN}/api/images/v5/cheered/bulk`, {
			method: 'POST',
			headers: {
				...(await bearer('42')),
				'Content-Type': 'application/x-www-form-urlencoded',
			},
			body: page.map((imageId) => `id=${imageId}`).join('&'),
		})
		expect(fullPage.status).toBe(200)
		const entries = (await fullPage.json()) as Array<{ SavedImageId: number; IsCheered: boolean }>
		// One entry per requested id, in request order, and the cheer still resolves from the
		// far side of the split.
		expect(entries).toHaveLength(page.length)
		expect(entries.map((e) => e.SavedImageId)).toEqual(page)
		expect(entries[0]).toEqual({ SavedImageId: img.Id, IsCheered: true })
		expect(entries.filter((e) => e.IsCheered)).toHaveLength(1)
	})

	test('GET /api/images/v6 serves the raw SavedImage by name', async () => {
		const img = await createImage(env.DB, {
			imageName: 'v6shape.jpg',
			playerId: 7301,
			// No room, no event, no description: all three are null on the row.
		})
		const res = await exports.default.fetch(`${ORIGIN}/api/images/v6?name=v6shape.jpg`)
		expect(res.status).toBe(200)
		// The client's 13-key DTO: `Id` and `Type`, `TaggedPlayerIds`, nulls left null — the
		// same record `v6/:id` serves.
		expect(await res.json()).toEqual({
			Id: img.Id,
			ImageName: 'v6shape.jpg',
			Description: null,
			PlayerId: 7301,
			RoomId: null,
			PlayerEventId: null,
			Accessibility: 1,
			AccessibilityLocked: false,
			Type: 1,
			CreatedAt: img.CreatedAt,
			TaggedPlayerIds: [],
			CheerCount: 0,
			CommentCount: 0,
		})
	})

	test('POST /api/images/v1/:id/report files a bodiless report against the photo’s author', async () => {
		const img = await createImage(env.DB, { imageName: 'reported.jpg', playerId: 7310 })
		const report = async (id: number, sub?: string) =>
			exports.default.fetch(`${ORIGIN}/api/images/v1/${id}/report`, {
				method: 'POST',
				headers: sub ? await bearer(sub) : undefined,
			})

		expect((await report(img.Id)).status).toBe(401)
		const unknown = await report(99999999, '7311')
		expect(unknown.status).toBe(404)
		expect(await unknown.json()).toEqual({ success: false, error: 'No such image' })

		const res = await report(img.Id, '7311')
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ success: true, error: '' })

		const { results } = await env.DB.prepare('SELECT * FROM report WHERE image_id = ?1')
			.bind(img.Id)
			.all()
		expect(results).toHaveLength(1)
		expect(results[0]).toMatchObject({
			reporter_player_id: 7311,
			reported_player_id: 7310,
			image_id: img.Id,
			report_category: 0,
			details: null,
			event_id: null,
			invention_id: null,
			custom_avatar_item_id: null,
			chat_message_id: null,
		})
	})

	test('GET /api/images/v6/:id serves the raw SavedImage, private ones to their owner only', async () => {
		const img = await createImage(env.DB, { imageName: 'v6byid.jpg', playerId: 7302 })
		const get = async (id: number, sub?: string) =>
			exports.default.fetch(
				`${ORIGIN}/api/images/v6/${id}`,
				sub ? { headers: await bearer(sub) } : undefined
			)

		// The 13-key record, nulls left null.
		const res = await get(img.Id)
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({
			Id: img.Id,
			ImageName: 'v6byid.jpg',
			Description: null,
			PlayerId: 7302,
			RoomId: null,
			PlayerEventId: null,
			Accessibility: 1,
			AccessibilityLocked: false,
			Type: 1,
			CreatedAt: img.CreatedAt,
			TaggedPlayerIds: [],
			CheerCount: 0,
			CommentCount: 0,
		})
		expect((await get(99999999)).status).toBe(404)

		// Made private, it is its owner's alone — ids are sequential.
		await env.DB.prepare(
			"UPDATE image SET data = json_set(data, '$.Accessibility', 0) WHERE id = ?1"
		)
			.bind(img.Id)
			.run()
		expect((await get(img.Id)).status).toBe(404)
		expect((await get(img.Id, '7303')).status).toBe(404)
		expect((await get(img.Id, '7302')).status).toBe(200)
	})

	test('GET /api/images/v6 400s without a name and 404s for an unknown one', async () => {
		expect((await exports.default.fetch(`${ORIGIN}/api/images/v6`)).status).toBe(400)
		expect(
			(await exports.default.fetch(`${ORIGIN}/api/images/v6?name=doesnotexist.jpg`)).status
		).toBe(404)
	})

	test('POST /api/images/v4/uploadsaved records metadata from imgMeta', async () => {
		const fd = new FormData()
		// The client's real imgMeta shape (tagged players are `playerIds`).
		fd.append(
			'imgMeta',
			JSON.stringify({
				playerIds: [5, 6],
				savedImageType: 1,
				roomId: 777,
				playerEventId: 0,
				accessibility: 2,
			})
		)
		fd.append('image', new File([PNG_BYTES], 'pic.png', { type: 'image/png' }))
		const res = await exports.default.fetch(`${ORIGIN}/api/images/v4/uploadsaved`, {
			method: 'POST',
			headers: await bearer('42'),
			body: fd,
		})
		const { ImageName } = (await res.json()) as { ImageName: string }

		const meta = (await (
			await exports.default.fetch(`${ORIGIN}/api/images/v6?name=${ImageName}`)
		).json()) as {
			Type: number
			RoomId: number
			Accessibility: number
			PlayerEventId: number | null
			TaggedPlayerIds: number[]
		}
		expect(meta.Type).toBe(1)
		expect(meta.RoomId).toBe(777)
		expect(meta.Accessibility).toBe(2)
		// v6 serves the stored record as it is: the tagged players ride along, a "none"
		// event is null rather than 0, and there is no `ClubId`.
		expect(meta.TaggedPlayerIds).toEqual([5, 6])
		expect(meta.PlayerEventId).toBeNull()
		expect(meta).not.toHaveProperty('ClubId')

		// The tagged players and the null event id, as actually stored.
		const row = await env.DB.prepare('SELECT data FROM image WHERE image_name = ?1')
			.bind(ImageName)
			.first<{ data: string }>()
		const stored = JSON.parse(row!.data) as {
			TaggedPlayerIds: number[]
			PlayerEventId: number | null
		}
		expect(stored.TaggedPlayerIds).toEqual([5, 6])
		// playerEventId 0 means "none" → stored as null.
		expect(stored.PlayerEventId).toBeNull()
	})

	test('POST /api/images/v4/uploadsaved records a profile thumbnail on the account', async () => {
		const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
		const fd = new FormData()
		// Type 4 = ProfileThumbnail. The client sends the file as image.dat.
		fd.append('imgMeta', JSON.stringify({ savedImageType: 4, roomId: -1 }))
		fd.append('image', new File([bytes], 'image.dat', { type: 'image/jpeg' }))

		const res = await exports.default.fetch(`${ORIGIN}/api/images/v4/uploadsaved`, {
			method: 'POST',
			headers: await bearer('42'),
			body: fd,
		})
		expect(res.status).toBe(200)
		const { ImageName } = (await res.json()) as { ImageName: string }
		// Type 4 → the `profile/` type folder, then <date>/<uuid>.<ext>.
		expect(ImageName).toMatch(
			/^profile\/\d{4}-\d{2}-\d{2}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$/
		)

		// The account row now points its profileImage at the uploaded key.
		const row = await env.DB.prepare('SELECT data FROM account WHERE account_id = 42').first<{
			data: string
		}>()
		expect(JSON.parse(row!.data).profileImage).toBe(ImageName)
	})

	test('POST /api/images/v1/deletesaved removes the owner’s image (row + cheers + R2)', async () => {
		const ImageName = 'sharecamera/2026-07-17/delete-me.jpg'
		await env.IMAGES.put(ImageName, new Uint8Array([1, 2, 3]))
		await env.DB.prepare('INSERT INTO image (data) VALUES (?1)')
			.bind(
				JSON.stringify({
					Id: 8100,
					Type: 1,
					Accessibility: 1,
					AccessibilityLocked: false,
					ImageName,
					Description: null,
					PlayerId: 42, // owned by the default bearer account
					TaggedPlayerIds: [],
					RoomId: null,
					PlayerEventId: null,
					CreatedAt: new Date().toISOString(),
					CheerCount: 1,
					CommentCount: 0,
				})
			)
			.run()
		await env.DB.prepare(
			'INSERT INTO image_interaction (player_id, saved_image_id, cheered) VALUES (99, 8100, 1)'
		).run()

		const del = (headers: Record<string, string>) =>
			exports.default.fetch(`${ORIGIN}/api/images/v1/deletesaved`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', ...headers },
				body: JSON.stringify({ ImageName }),
			})

		// No token → 401; a different account → 403 (still present afterwards).
		expect((await del({})).status).toBe(401)
		expect((await del(await bearer('43'))).status).toBe(403)
		expect(await getImageByName(env.DB, ImageName)).not.toBeNull()

		// Unknown image → 404.
		const unknown = await exports.default.fetch(`${ORIGIN}/api/images/v1/deletesaved`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...(await bearer('42')) },
			body: JSON.stringify({ ImageName: 'sharecamera/nope.jpg' }),
		})
		expect(unknown.status).toBe(404)

		// Owner → 200, and the row, its cheers, and the R2 object are all gone.
		expect((await del(await bearer('42'))).status).toBe(200)
		expect(await getImageByName(env.DB, ImageName)).toBeNull()
		expect(await env.IMAGES.get(ImageName)).toBeNull()
		const cheers = await env.DB.prepare(
			'SELECT COUNT(*) AS n FROM image_interaction WHERE saved_image_id = 8100'
		).first<{ n: number }>()
		expect(cheers!.n).toBe(0)
	})

	test('staff may read and delete someone else’s private photo, and the takedown is audited', async () => {
		const img = await createImage(env.DB, { imageName: 'staff-takedown.jpg', playerId: 7303 })
		await env.IMAGES.put('staff-takedown.jpg', new Uint8Array([1, 2, 3]))
		await env.DB.prepare(
			"UPDATE image SET data = json_set(data, '$.Accessibility', 0) WHERE id = ?1"
		)
			.bind(img.Id)
			.run()

		// A private photo: a 404 to another player, served to staff.
		const read = async (headers: Record<string, string>) =>
			exports.default.fetch(`${ORIGIN}/api/images/v6/${img.Id}`, { headers })
		expect((await read(await bearer('7304'))).status).toBe(404)
		expect((await read(await bearer('7304', ['moderator']))).status).toBe(200)

		const del = async (headers: Record<string, string>) =>
			exports.default.fetch(`${ORIGIN}/api/images/v1/deletesaved`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', ...headers },
				body: JSON.stringify({ ImageName: 'staff-takedown.jpg' }),
			})
		expect((await del(await bearer('7304', ['gameClient']))).status).toBe(403)
		expect((await del(await bearer('7304', ['developer']))).status).toBe(200)
		expect(await getImageByName(env.DB, 'staff-takedown.jpg')).toBeNull()
		expect(await env.IMAGES.get('staff-takedown.jpg')).toBeNull()

		const audit = await env.DB.prepare(
			"SELECT player_id, data FROM audit_log WHERE action = 'delete_image' ORDER BY audit_log_id DESC"
		).first<{ player_id: number; data: string }>()
		expect(audit?.player_id).toBe(7304)
		expect(JSON.parse(audit!.data)).toEqual({
			imageId: img.Id,
			imageName: 'staff-takedown.jpg',
			playerId: 7303,
		})
	})

	/** Seed one image row owned by the default bearer account (42). */
	const seedOwnedImage = async (
		Id: number,
		ImageName: string,
		extra: Record<string, unknown> = {}
	) =>
		env.DB.prepare('INSERT INTO image (data) VALUES (?1)')
			.bind(
				JSON.stringify({
					Id,
					Type: 1,
					Accessibility: 1,
					AccessibilityLocked: false,
					ImageName,
					Description: null,
					PlayerId: 42,
					TaggedPlayerIds: [],
					RoomId: null,
					PlayerEventId: null,
					CreatedAt: new Date().toISOString(),
					CheerCount: 0,
					CommentCount: 0,
					...extra,
				})
			)
			.run()

	const postImageJson = (path: string, headers: Record<string, string>, body: unknown) =>
		exports.default.fetch(`${ORIGIN}${path}`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', ...headers },
			body: JSON.stringify(body),
		})

	test('POST /api/images/v2/modifyaccessibility flips the owner’s image and gates on the owner', async () => {
		const ImageName = 'sharecamera/2026-09-13/flip-me.jpg'
		await seedOwnedImage(8101, ImageName)
		const path = '/api/images/v2/modifyaccessibility'

		// No token → 401; a different account → 403; the image is untouched.
		expect((await postImageJson(path, {}, { ImageName, Accessibility: 0 })).status).toBe(401)
		expect(
			(await postImageJson(path, await bearer('43'), { ImageName, Accessibility: 0 })).status
		).toBe(403)
		expect((await getImageByName(env.DB, ImageName))!.Accessibility).toBe(1)

		// Unknown image → 404; a bad accessibility or no name → 400.
		const owner = await bearer('42')
		expect(
			(await postImageJson(path, owner, { ImageName: 'sharecamera/nope.jpg', Accessibility: 0 }))
				.status
		).toBe(404)
		expect((await postImageJson(path, owner, { ImageName, Accessibility: 7 })).status).toBe(400)
		expect((await postImageJson(path, owner, { Accessibility: 0 })).status).toBe(400)

		// Owner → 200 and the record is now private; back to 1 makes it public again.
		const res = await postImageJson(path, owner, { ImageName, Accessibility: 0 })
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ success: true })
		expect((await getImageByName(env.DB, ImageName))!.Accessibility).toBe(0)
		expect((await postImageJson(path, owner, { ImageName, Accessibility: 1 })).status).toBe(200)
		expect((await getImageByName(env.DB, ImageName))!.Accessibility).toBe(1)

		// A locked image refuses even its owner.
		const locked = 'sharecamera/2026-09-13/locked.jpg'
		await seedOwnedImage(8102, locked, { AccessibilityLocked: true, Accessibility: 0 })
		expect((await postImageJson(path, owner, { ImageName: locked, Accessibility: 1 })).status).toBe(
			403
		)
		expect((await getImageByName(env.DB, locked))!.Accessibility).toBe(0)
	})

	test('POST /api/images/v1/modifydescription sets the owner’s caption and gates on the owner', async () => {
		const ImageName = 'sharecamera/2026-09-13/caption-me.jpg'
		await seedOwnedImage(8103, ImageName)
		const path = '/api/images/v1/modifydescription'

		// No token → 401; a different account → 403; the caption is untouched.
		expect((await postImageJson(path, {}, { ImageName, Description: 'x' })).status).toBe(401)
		expect(
			(await postImageJson(path, await bearer('43'), { ImageName, Description: 'x' })).status
		).toBe(403)
		expect((await getImageByName(env.DB, ImageName))!.Description).toBeNull()

		// Unknown image → 404; a non-string description or no name → 400.
		const owner = await bearer('42')
		expect(
			(await postImageJson(path, owner, { ImageName: 'sharecamera/nope.jpg', Description: 'x' }))
				.status
		).toBe(404)
		expect((await postImageJson(path, owner, { ImageName, Description: 5 })).status).toBe(400)
		expect((await postImageJson(path, owner, { Description: 'x' })).status).toBe(400)

		// Owner → 200 and the caption is stored; the rest of the record is untouched.
		const res = await postImageJson(path, owner, { ImageName, Description: 'tet' })
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ success: true })
		const after = await getImageByName(env.DB, ImageName)
		expect(after!.Description).toBe('tet')
		expect(after!.Accessibility).toBe(1)
		expect(after!.PlayerId).toBe(42)

		// An empty description clears the caption back to null.
		expect((await postImageJson(path, owner, { ImageName, Description: '' })).status).toBe(200)
		expect((await getImageByName(env.DB, ImageName))!.Description).toBeNull()
	})

	test('POST /api/images/v4/uploadsaved 401s without a bearer token', async () => {
		const fd = new FormData()
		fd.append('image', new File([new Uint8Array([1, 2, 3])], 'avatar.png', { type: 'image/png' }))
		const res = await exports.default.fetch(`${ORIGIN}/api/images/v4/uploadsaved`, {
			method: 'POST',
			body: fd,
		})
		expect(res.status).toBe(401)
	})

	test('POST /api/images/v4/uploadsaved 400s without a file', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/images/v4/uploadsaved`, {
			method: 'POST',
			headers: { ...(await bearer()), 'Content-Type': 'application/x-www-form-urlencoded' },
			body: 'foo=bar',
		})
		expect(res.status).toBe(400)
	})

	test('POST /api/images/v4/uploadsaved rejects an oversized image before storing it', async () => {
		const previous = env.RECFLARE_MAX_API_UPLOAD_BYTES
		env.RECFLARE_MAX_API_UPLOAD_BYTES = '3'
		try {
			const objectsBefore = (await env.IMAGES.list()).objects.length
			const fd = new FormData()
			fd.append('image', new File([new Uint8Array(4)], 'large.png', { type: 'image/png' }))
			const res = await exports.default.fetch(`${ORIGIN}/api/images/v4/uploadsaved`, {
				method: 'POST',
				headers: await bearer('42'),
				body: fd,
			})
			expect(res.status).toBe(413)
			expect(await res.json()).toEqual({ error: 'image exceeds the 3-byte upload limit' })
			expect((await env.IMAGES.list()).objects).toHaveLength(objectsBefore)
		} finally {
			env.RECFLARE_MAX_API_UPLOAD_BYTES = previous
		}
	})

	test('GET /api/images/v4/room/:id returns a public room feed, filtered/sorted/paginated', async () => {
		// Seed images in room 54: two public (one with more cheers, of different
		// types), one private (hidden), and one in another room (excluded).
		const seed = (img: Partial<SavedImage> & { Id: number }) =>
			env.DB.prepare('INSERT INTO image (data) VALUES (?1)').bind(
				JSON.stringify({
					Type: 1,
					Accessibility: 1,
					AccessibilityLocked: false,
					ImageName: `img${img.Id}.jpg`,
					Description: null,
					PlayerId: 42,
					TaggedPlayerIds: [],
					RoomId: 54,
					PlayerEventId: null,
					CreatedAt: '2026-01-01T00:00:00.000Z',
					CheerCount: 0,
					CommentCount: 0,
					...img,
				})
			)
		await env.DB.batch([
			seed({ Id: 101, CheerCount: 5, CreatedAt: '2026-02-01T00:00:00.000Z' }),
			seed({ Id: 102, CheerCount: 9, CreatedAt: '2026-01-15T00:00:00.000Z', Type: 3 }),
			seed({ Id: 103, Accessibility: 0 }), // private → hidden from the public feed
			seed({ Id: 104, RoomId: 99 }), // different room → excluded
		])

		// sort=1 → most cheered first (102 has 9, 101 has 5).
		const top = (await (
			await exports.default.fetch(`${ORIGIN}/api/images/v4/room/54?sort=1&filter=0&take=100&skip=0`)
		).json()) as SavedImage[]
		expect(top.map((i) => i.Id)).toEqual([102, 101])

		// sort=0 → newest first (101 is more recent than 102).
		const newest = (await (
			await exports.default.fetch(`${ORIGIN}/api/images/v4/room/54?sort=0`)
		).json()) as SavedImage[]
		expect(newest.map((i) => i.Id)).toEqual([101, 102])

		// filter=1 (ShareCamera) drops the Type-3 image (102).
		const filtered = (await (
			await exports.default.fetch(`${ORIGIN}/api/images/v4/room/54?filter=1`)
		).json()) as SavedImage[]
		expect(filtered.map((i) => i.Id)).toEqual([101])

		// take/skip paginate.
		const page = (await (
			await exports.default.fetch(`${ORIGIN}/api/images/v4/room/54?sort=1&take=1&skip=1`)
		).json()) as SavedImage[]
		expect(page.map((i) => i.Id)).toEqual([101])

		// A room with no images → empty array.
		expect(
			await (await exports.default.fetch(`${ORIGIN}/api/images/v4/room/12345`)).json()
		).toEqual([])
	})

	test('GET /api/images/v4/player/:id and v3/feed/player/:id return the player photos + feed', async () => {
		const seed = (img: Partial<SavedImage> & { Id: number }) =>
			env.DB.prepare('INSERT INTO image (data) VALUES (?1)').bind(
				JSON.stringify({
					Type: 1,
					Accessibility: 1,
					AccessibilityLocked: false,
					ImageName: `p${img.Id}.jpg`,
					Description: null,
					PlayerId: 700,
					TaggedPlayerIds: [],
					RoomId: null,
					PlayerEventId: null,
					CreatedAt: '2026-01-01T00:00:00.000Z',
					CheerCount: 0,
					CommentCount: 0,
					...img,
				})
			)
		await env.DB.batch([
			// Player 700's own photos (newest last so ordering is exercised).
			seed({ Id: 201, PlayerId: 700, CreatedAt: '2026-03-01T00:00:00.000Z' }),
			seed({ Id: 202, PlayerId: 700, CreatedAt: '2026-04-01T00:00:00.000Z' }),
			seed({ Id: 203, PlayerId: 700, Accessibility: 0 }), // private → hidden
			// Taken by someone else, but player 700 is tagged in it → feed only.
			seed({
				Id: 204,
				PlayerId: 999,
				TaggedPlayerIds: [700],
				CreatedAt: '2026-05-01T00:00:00.000Z',
			}),
			// Unrelated to 700 → in neither.
			seed({ Id: 205, PlayerId: 999, TaggedPlayerIds: [111] }),
			// 700's outfit thumbnail: an image under their id, but not a photo → in neither,
			// not even in their own view (207 is private, as the client stores such things).
			seed({ Id: 200, PlayerId: 700, Type: 2, CreatedAt: '2026-06-01T00:00:00.000Z' }),
			seed({ Id: 207, PlayerId: 700, Type: 3, Accessibility: 0 }),
		])

		// The lists serve the client's ImagesPlayer projection: the id and type are
		// SavedImageId/SavedImageType, and TaggedPlayerIds isn't part of it.
		type ImagesPlayer = { SavedImageId: number; SavedImageType: number; ImageName: string }

		// v4/player → only photos 700 *took*, public, newest first.
		const mine = (await (
			await exports.default.fetch(`${ORIGIN}/api/images/v4/player/700`)
		).json()) as ImagesPlayer[]
		expect(mine.map((i) => i.SavedImageId)).toEqual([202, 201])
		expect(mine[0]).toEqual({
			Accessibility: 1,
			AccessibilityLocked: false,
			CheerCount: 0,
			CommentCount: 0,
			CreatedAt: '2026-04-01T00:00:00.000Z',
			Description: null,
			ImageName: 'p202.jpg',
			PlayerEventId: null,
			PlayerId: 700,
			RoomId: null,
			SavedImageId: 202,
			SavedImageType: 1,
		})

		// take paginates.
		const one = (await (
			await exports.default.fetch(`${ORIGIN}/api/images/v4/player/700?take=1`)
		).json()) as ImagesPlayer[]
		expect(one.map((i) => i.SavedImageId)).toEqual([202])

		// v5/player is the same list with a sort option (0 = newest first).
		const sorted = (await (
			await exports.default.fetch(`${ORIGIN}/api/images/v5/player/700?sort=0`)
		).json()) as ImagesPlayer[]
		expect(sorted.map((i) => i.SavedImageId)).toEqual([202, 201])

		// v3/feed/player → photos taken *or* tagged in, newest first (204 is newest).
		const feed = (await (
			await exports.default.fetch(`${ORIGIN}/api/images/v3/feed/player/700?take=100`)
		).json()) as ImagesPlayer[]
		expect(feed.map((i) => i.SavedImageId)).toEqual([204, 202, 201])

		// A player with no photos → empty array on both.
		expect(
			await (await exports.default.fetch(`${ORIGIN}/api/images/v4/player/424242`)).json()
		).toEqual([])
		expect(
			await (await exports.default.fetch(`${ORIGIN}/api/images/v3/feed/player/424242`)).json()
		).toEqual([])

		// The owner's view: 700 asking for their own list gets the private 203 too, on v4,
		// v5 and the feed alike. 203 has the seed's default CreatedAt (January), so it sorts
		// last — the private photo takes its place in the order, it isn't pinned anywhere.
		const own = await bearer('700')
		for (const path of ['v4/player/700', 'v5/player/700?sort=0']) {
			const list = (await (
				await exports.default.fetch(`${ORIGIN}/api/images/${path}`, { headers: own })
			).json()) as Array<ImagesPlayer & { Accessibility: number }>
			expect(list.map((i) => i.SavedImageId)).toEqual([202, 201, 203])
			expect(list[2]?.Accessibility).toBe(0)
		}
		const ownFeed = (await (
			await exports.default.fetch(`${ORIGIN}/api/images/v3/feed/player/700`, { headers: own })
		).json()) as ImagesPlayer[]
		expect(ownFeed.map((i) => i.SavedImageId)).toEqual([204, 202, 201, 203])

		// Being tagged in someone else's private photo does NOT surface it in the feed —
		// the taker decides its privacy, not the tag.
		await seed({ Id: 206, PlayerId: 999, TaggedPlayerIds: [700], Accessibility: 0 }).run()
		const ownFeedAgain = (await (
			await exports.default.fetch(`${ORIGIN}/api/images/v3/feed/player/700`, { headers: own })
		).json()) as ImagesPlayer[]
		expect(ownFeedAgain.map((i) => i.SavedImageId)).not.toContain(206)

		// Anyone else's token — a friend, staff — is the public list, same as no token.
		const other = await bearer('999', ['developer', 'moderator'])
		const asOther = (await (
			await exports.default.fetch(`${ORIGIN}/api/images/v4/player/700`, { headers: other })
		).json()) as ImagesPlayer[]
		expect(asOther.map((i) => i.SavedImageId)).toEqual([202, 201])

		// A garbage token isn't a 401 on a public list; it reads as nobody.
		const junk = await exports.default.fetch(`${ORIGIN}/api/images/v4/player/700`, {
			headers: { Authorization: 'Bearer not.a.jwt' },
		})
		expect(junk.status).toBe(200)
		expect(((await junk.json()) as ImagesPlayer[]).map((i) => i.SavedImageId)).toEqual([202, 201])
	})
})
