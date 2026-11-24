import { env } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import '../../api.app'
import priceCapSql from '../../../migrations/0032_custom_avatar_item_price_cap.sql?raw'
import { createCustomAvatarItem, deleteCustomAvatarItem, getCustomAvatarItem, importCustomAvatarItem, MAX_PLAYER_ITEM_PRICE } from '../../custom-avatar-items-db'
import { beforeAll, describe, expect, test } from 'vitest'
import { ORIGIN, PNG_BYTES, bearer, setupSchema } from './support/harness'

beforeAll(setupSchema)

describe('custom avatar items', () => {
	test('minPriceForPublicItem is a bare 100', async () => {
		const res = await exports.default.fetch(
			`${ORIGIN}/api/customAvatarItems/v1/minPriceForPublicItem`
		)
		expect(res.status).toBe(200)
		expect(await res.json()).toBe(100)
	})

	test('POST creates an item from the multipart form and returns it', async () => {
		const form = new FormData()
		form.set(
			'metadata',
			JSON.stringify({
				Name: 'custom shirt 1',
				Description: 'custom shirt 2',
				Price: 0,
				BaseAvatarItemId: 2184,
				BaseAvatarItemColor: '#F55C1A',
				Accessibility: 0,
			})
		)
		form.set('thumbnailImage', new File([PNG_BYTES], 'file.bin', { type: 'image/png' }))
		form.set('design', new File([PNG_BYTES], 'file.bin', { type: 'image/png' }))
		const res = await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1`, {
			method: 'POST',
			headers: await bearer('205'),
			body: form,
		})
		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			Value: Record<string, unknown>
			Success: boolean
			Error: null
			error_id: null
		}
		expect(body.Success).toBe(true)
		expect(body.Error).toBeNull()
		expect(body.error_id).toBeNull()
		expect(body.Value).toMatchObject({
			CreatorAccountId: 205,
			Name: 'custom shirt 1',
			Description: 'custom shirt 2',
			Price: 0,
			Accessibility: 0,
			ForceCannotPublish: false,
			IsFeatured: false,
			IsRecRoomApproved: false,
			BaseAvatarItemId: 2184,
			BaseAvatarItemColor: '#F55C1A',
			PreviewOrientation: 0,
			RankingContext: null,
			// Filed as a custom shirt, the slot the store's user-generated-content tab searches.
			OutfitType: 105,
			// The full shape a first-party item carries, empty: no built saves, no tags.
			CurrentSaves: [],
			Tags: [],
			CustomBadgeMetadata: null,
			PurchaseInfo: null,
		})
		const itemId = body.Value.CustomAvatarItemId as string
		expect(body.Value.RankedEntityId).toBe(itemId)
		expect(itemId).toMatch(/^[0-9a-f-]{36}$/)
		const date = (body.Value.CreatedAt as string).slice(0, 10)
		expect(body.Value.ThumbnailImageFilename).toBe(`avatar-item/${date}/${itemId}-thumb.png`)
		expect(body.Value.DesignFilename).toBe(`avatar-item/${date}/${itemId}-design.png`)
		expect(body.Value.CreatedAt).toBe(body.Value.ModifiedAt)

		// Both uploads landed in the image bucket under those keys.
		const thumb = await env.IMAGES.get(body.Value.ThumbnailImageFilename as string)
		expect(new Uint8Array((await thumb!.arrayBuffer()) as ArrayBuffer)).toEqual(PNG_BYTES)
		expect(thumb!.httpMetadata?.contentType).toBe('image/png')
		const design = await env.IMAGES.get(body.Value.DesignFilename as string)
		expect(new Uint8Array((await design!.arrayBuffer()) as ArrayBuffer)).toEqual(PNG_BYTES)

		// The row is the record as JSON, with the queried fields generated off it.
		const row = await env.DB.prepare(
			`SELECT json_extract(data, '$.Name') AS name, creator_account_id
			 FROM custom_avatar_item WHERE custom_avatar_item_id = ?1`
		)
			.bind(body.Value.CustomAvatarItemId)
			.first()
		expect(row).toEqual({ name: 'custom shirt 1', creator_account_id: 205 })
	})

	test('GET /api/customAvatarItems/v1/design is empty until a draft is saved', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1/design`, {
			headers: await bearer('205'),
		})
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({
			CreatorAccountId: 205,
			BaseAvatarItemId: null,
			BaseAvatarItemColor: null,
			DesignFilename: null,
		})
		// A draft belongs to its account: without a token there is nothing to answer.
		expect((await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1/design`)).status).toBe(
			401
		)
	})

	test('PUT saves the design draft, GET reads it back and DELETE discards it', async () => {
		const form = new FormData()
		form.set(
			'metadata',
			JSON.stringify({ BaseAvatarItemId: 2184, BaseAvatarItemColor: '#F55C1A' })
		)
		form.set('design', new File([PNG_BYTES], 'file.bin', { type: 'image/png' }))
		const put = await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1/design`, {
			method: 'PUT',
			headers: await bearer('205'),
			body: form,
		})
		expect(put.status).toBe(200)
		const saved = (await put.json()) as { DesignFilename: string | null }
		expect(saved).toMatchObject({
			CreatorAccountId: 205,
			BaseAvatarItemId: 2184,
			BaseAvatarItemColor: '#F55C1A',
			DesignFilename: 'avatar-design/205-design.png',
		})
		// The design itself landed in the image bucket under the key the answer names.
		const stored = await env.IMAGES.get(saved.DesignFilename as string)
		expect(new Uint8Array((await stored!.arrayBuffer()) as ArrayBuffer)).toEqual(PNG_BYTES)
		expect(stored!.httpMetadata?.contentType).toBe('image/png')

		// A second save that carries no metadata keeps what it was not sent.
		const second = new FormData()
		second.set('design', new File([PNG_BYTES], 'file.bin', { type: 'image/png' }))
		const again = await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1/design`, {
			method: 'PUT',
			headers: await bearer('205'),
			body: second,
		})
		expect(await again.json()).toMatchObject({
			BaseAvatarItemId: 2184,
			BaseAvatarItemColor: '#F55C1A',
			DesignFilename: 'avatar-design/205-design.png',
		})
		// Another account's draft is its own.
		const other = await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1/design`, {
			headers: await bearer('206'),
		})
		expect(await other.json()).toMatchObject({ CreatorAccountId: 206, DesignFilename: null })

		// GET reads the draft back, and DELETE clears the sidecar and the design together.
		const read = await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1/design`, {
			headers: await bearer('205'),
		})
		expect(await read.json()).toMatchObject({ DesignFilename: 'avatar-design/205-design.png' })
		const del = await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1/design`, {
			method: 'DELETE',
			headers: await bearer('205'),
		})
		expect(del.status).toBe(200)
		expect(await del.json()).toMatchObject({
			CreatorAccountId: 205,
			BaseAvatarItemId: null,
			BaseAvatarItemColor: null,
			DesignFilename: null,
		})
		expect(await env.IMAGES.get('avatar-design/205-design.png')).toBeNull()
		expect(await env.IMAGES.get('avatar-design/205.json')).toBeNull()
	})

	test('PUT edits the creator’s item, leaving nulled fields alone', async () => {
		const item = await createCustomAvatarItem(
			env.DB,
			{
				customAvatarItemId: crypto.randomUUID(),
				creatorAccountId: 205,
				name: 'Visor',
				description: 'shiny',
				price: 0,
				baseAvatarItemId: 1,
				baseAvatarItemColor: '#fff',
				accessibility: 0,
				designFilename: 'd',
				thumbnailImageFilename: 't',
			},
			new Date('2026-08-01T00:00:00Z')
		)
		const url = `${ORIGIN}/api/customAvatarItems/v1/${item.CustomAvatarItemId}`
		// Pricing is a Rec Room Plus perk: without `rn.plus` the edit is refused, unchanged.
		const unpaid = await exports.default.fetch(url, {
			method: 'PUT',
			headers: { ...(await bearer('205')), 'content-type': 'application/json' },
			body: JSON.stringify({ Name: null, Description: null, Price: 100, Accessibility: 1 }),
		})
		expect(unpaid.status).toBe(403)
		expect(await unpaid.json()).toMatchObject({
			Success: false,
			Value: null,
			Error: 'Rec Room Plus is required to sell a custom avatar item',
		})
		expect((await getCustomAvatarItem(env.DB, item.CustomAvatarItemId))!.Price).toBe(0)

		const res = await exports.default.fetch(url, {
			method: 'PUT',
			headers: {
				...(await bearer('205', undefined, undefined, true)),
				'content-type': 'application/json',
			},
			body: JSON.stringify({ Name: null, Description: null, Price: 100, Accessibility: 1 }),
		})
		expect(res.status).toBe(200)
		const body = (await res.json()) as {
			Value: Record<string, unknown>
			Success: boolean
			Error: null
		}
		expect(body.Success).toBe(true)
		expect(body.Value).toMatchObject({
			CustomAvatarItemId: item.CustomAvatarItemId,
			Name: 'Visor',
			Description: 'shiny',
			Price: 100,
			Accessibility: 1,
			CreatedAt: '2026-08-01T00:00:00.000Z',
		})
		expect(body.Value.ModifiedAt).not.toBe(item.ModifiedAt)

		// Someone else can't edit it; an unknown id 404s; a bad type 400s.
		const other = await exports.default.fetch(url, {
			method: 'PUT',
			headers: { ...(await bearer('9')), 'content-type': 'application/json' },
			body: JSON.stringify({ Price: 5 }),
		})
		expect(other.status).toBe(403)
		const missing = await exports.default.fetch(
			`${ORIGIN}/api/customAvatarItems/v1/${crypto.randomUUID()}`,
			{
				method: 'PUT',
				headers: { ...(await bearer('205')), 'content-type': 'application/json' },
				body: JSON.stringify({ Price: 5 }),
			}
		)
		expect(missing.status).toBe(404)
		const bad = await exports.default.fetch(url, {
			method: 'PUT',
			headers: { ...(await bearer('205')), 'content-type': 'application/json' },
			body: JSON.stringify({ Price: 'lots' }),
		})
		expect(bad.status).toBe(400)
		expect(await bad.json()).toMatchObject({ Success: false, Value: null })
		expect(await (await exports.default.fetch(url, { method: 'PUT' })).status).toBe(401)
	})

	// A player-made item may not sell for more than MAX_PLAYER_ITEM_PRICE (10 000) tokens —
	// the same ceiling the client's editor shows (100 to 10 000), so a price the form accepts
	// is never refused here. Both writes a player has enforce it, refusing rather than
	// clamping, so the creator sees what was set.
	test('the price is capped at 10 000 tokens on create and edit', async () => {
		expect(MAX_PLAYER_ITEM_PRICE).toBe(10000)
		const create = async (Price: unknown, plus = true) => {
			const form = new FormData()
			form.set(
				'metadata',
				JSON.stringify({ Name: 'Pricey', BaseAvatarItemId: 1, BaseAvatarItemColor: '#fff', Price })
			)
			form.set('thumbnailImage', new File([PNG_BYTES], 't.png', { type: 'image/png' }))
			form.set('design', new File([PNG_BYTES], 'd.png', { type: 'image/png' }))
			return exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1`, {
				method: 'POST',
				headers: await bearer('205', undefined, undefined, plus),
				body: form,
			})
		}
		// A price above 0 is a Rec Room Plus perk; without `rn.plus` the create is refused.
		const unpaid = await create(100, false)
		expect(unpaid.status).toBe(403)
		expect(await unpaid.json()).toMatchObject({
			Success: false,
			Value: null,
			Error: 'Rec Room Plus is required to sell a custom avatar item',
		})
		const over = await create(10001)
		expect(over.status).toBe(400)
		expect(await over.json()).toMatchObject({
			Success: false,
			Value: null,
			Error: 'Price must be <= 10000',
		})
		expect((await create(-1)).status).toBe(400)
		expect((await create(10.5)).status).toBe(400)
		// Below the `minPriceForPublicItem` floor: a price is 0 or at least 100, Plus or not.
		const cheap = await create(1)
		expect(cheap.status).toBe(400)
		expect(await cheap.json()).toMatchObject({ Error: 'Price must be 0 or >= 100' })
		expect((await create(99)).status).toBe(400)
		// Nothing was written for the refused ones.
		expect(
			await env.DB.prepare(
				`SELECT count(*) AS n FROM custom_avatar_item WHERE name_lower = 'pricey'`
			)
				.first<{ n: number }>()
				.then((r) => r!.n)
		).toBe(0)

		// The cap itself is allowed, inclusive; a missing price is still 0.
		const atCap = await create(1000)
		expect(atCap.status).toBe(200)
		const { Value } = (await atCap.json()) as {
			Value: { CustomAvatarItemId: string; Price: number }
		}
		expect(Value.Price).toBe(1000)
		expect(
			((await (await create(undefined)).json()) as { Value: { Price: number } }).Value.Price
		).toBe(0)

		// The edit is bound the same way, and a refused edit leaves the row as it was.
		const url = `${ORIGIN}/api/customAvatarItems/v1/${Value.CustomAvatarItemId}`
		const edit = async (Price: number, plus = true) =>
			exports.default.fetch(url, {
				method: 'PUT',
				headers: {
					...(await bearer('205', undefined, undefined, plus)),
					'content-type': 'application/json',
				},
				body: JSON.stringify({ Name: null, Description: null, Price, Accessibility: null }),
			})
		const tooMuch = await edit(10001)
		expect(tooMuch.status).toBe(400)
		expect(await tooMuch.json()).toMatchObject({ Success: false, Error: 'Price must be <= 10000' })
		expect((await edit(-1)).status).toBe(400)
		expect((await edit(1)).status).toBe(400)
		expect((await edit(99)).status).toBe(400)
		expect((await getCustomAvatarItem(env.DB, Value.CustomAvatarItemId))!.Price).toBe(1000)
		const lowered = await edit(999)
		expect(lowered.status).toBe(200)
		expect(((await lowered.json()) as { Value: { Price: number } }).Value.Price).toBe(999)

		// Without Plus a price can't be set, but the item can still be made free.
		expect((await edit(500, false)).status).toBe(403)
		const freed = await edit(0, false)
		expect(freed.status).toBe(200)
		expect(((await freed.json()) as { Value: { Price: number } }).Value.Price).toBe(0)
		// And a free item can be created without Plus.
		expect((await create(0, false)).status).toBe(200)
		// The floor itself is allowed.
		expect((await create(100)).status).toBe(200)
	})

	// The cap arrived after players had already priced shirts. Migration 0032 lowers every
	// PLAYER-MADE row over it to exactly the cap and leaves first-party items — priced from the
	// storefront dump, several above 1000 — alone; the two are told apart by `BaseAvatarItemId`.
	// Tests build the schema from SCHEMA_DDL rather than the migrations, so the file's UPDATE
	// is run here by hand.
	test('migration 0032 lowers existing player-made prices to the cap', async () => {
		const shirt = (name: string, price: number) =>
			createCustomAvatarItem(
				env.DB,
				{
					customAvatarItemId: crypto.randomUUID(),
					creatorAccountId: 205,
					name,
					description: '',
					price,
					baseAvatarItemId: 1,
					baseAvatarItemColor: '#fff',
					accessibility: 1,
					designFilename: 'd',
					thumbnailImageFilename: 't',
				},
				new Date('2026-08-01T00:00:00Z')
			)
		const dear = await shirt('Dear', 5000)
		const fair = await shirt('Fair', 1000)
		const cheap = await shirt('Cheap', 50)
		// A first-party item over the cap: no base item, Coach-authored.
		const firstPartyId = crypto.randomUUID()
		await importCustomAvatarItem(env.DB, {
			CustomAvatarItemId: firstPartyId,
			RankedEntityId: firstPartyId,
			CreatorAccountId: 1,
			Name: 'Studio Wings',
			Description: '',
			Price: 6000,
			Accessibility: 1,
			OutfitType: 100,
			BaseAvatarItemId: null,
			BaseAvatarItemColor: null,
			DesignFilename: null,
			ThumbnailImageFilename: null,
			ForceCannotPublish: false,
			IsFeatured: false,
			IsRecRoomApproved: true,
			PreviewOrientation: 0,
			RankingContext: null,
			CreatedAt: '2024-09-26T21:32:48.523Z',
			ModifiedAt: '2025-02-19T05:19:28.328Z',
			CurrentSaves: [],
			Tags: [],
			CustomBadgeMetadata: null,
		})

		const statements = priceCapSql
			.split('\n')
			.filter((line) => !line.startsWith('--'))
			.join('\n')
			.split(';')
			.map((sql) => sql.trim())
			.filter(Boolean)
		expect(statements).toHaveLength(1)
		await env.DB.prepare(statements[0]!).run()

		const price = async (id: string) => (await getCustomAvatarItem(env.DB, id))!
		expect((await price(dear.CustomAvatarItemId)).Price).toBe(1000)
		// The lowered row is marked modified, as an edit would mark it; the untouched ones aren't.
		expect((await price(dear.CustomAvatarItemId)).ModifiedAt).not.toBe(dear.ModifiedAt)
		expect(await price(fair.CustomAvatarItemId)).toMatchObject({
			Price: 1000,
			ModifiedAt: fair.ModifiedAt,
		})
		expect(await price(cheap.CustomAvatarItemId)).toMatchObject({
			Price: 50,
			ModifiedAt: cheap.ModifiedAt,
		})
		expect((await price(firstPartyId)).Price).toBe(6000)
	})

	test('DELETE removes the creator’s item and its bucket objects', async () => {
		// Create through the endpoint so the objects really exist in the bucket.
		const form = new FormData()
		form.set(
			'metadata',
			JSON.stringify({ Name: 'Gone', BaseAvatarItemId: 1, BaseAvatarItemColor: '#fff' })
		)
		form.set('thumbnailImage', new File([PNG_BYTES], 'file.bin', { type: 'image/png' }))
		form.set('design', new File([PNG_BYTES], 'file.bin', { type: 'image/png' }))
		const created = (await (
			await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1`, {
				method: 'POST',
				headers: await bearer('205'),
				body: form,
			})
		).json()) as {
			Value: { CustomAvatarItemId: string; ThumbnailImageFilename: string; DesignFilename: string }
		}
		const { CustomAvatarItemId, ThumbnailImageFilename, DesignFilename } = created.Value
		expect(await env.IMAGES.get(ThumbnailImageFilename)).not.toBeNull()
		const url = `${ORIGIN}/api/customAvatarItems/v1/${CustomAvatarItemId}`

		// Not the creator → 403 and nothing changes.
		const other = await exports.default.fetch(url, { method: 'DELETE', headers: await bearer('9') })
		expect(other.status).toBe(403)
		expect(await env.IMAGES.get(ThumbnailImageFilename)).not.toBeNull()

		const res = await exports.default.fetch(url, { method: 'DELETE', headers: await bearer('205') })
		expect(res.status).toBe(200)
		expect(await res.json()).toMatchObject({
			Success: true,
			Error: null,
			Value: { CustomAvatarItemId, Name: 'Gone' },
		})
		expect(await env.IMAGES.get(ThumbnailImageFilename)).toBeNull()
		expect(await env.IMAGES.get(DesignFilename)).toBeNull()
		expect(
			await env.DB.prepare('SELECT 1 FROM custom_avatar_item WHERE custom_avatar_item_id = ?1')
				.bind(CustomAvatarItemId)
				.first()
		).toBeNull()

		// Gone now → 404; no token → 401.
		const again = await exports.default.fetch(url, {
			method: 'DELETE',
			headers: await bearer('205'),
		})
		expect(again.status).toBe(404)
		expect((await exports.default.fetch(url, { method: 'DELETE' })).status).toBe(401)
	})

	test('DELETE lets staff take down someone else’s item, audited', async () => {
		const form = new FormData()
		form.set(
			'metadata',
			JSON.stringify({ Name: 'Staff Takes This', BaseAvatarItemId: 1, BaseAvatarItemColor: '#fff' })
		)
		form.set('thumbnailImage', new File([PNG_BYTES], 'file.bin', { type: 'image/png' }))
		form.set('design', new File([PNG_BYTES], 'file.bin', { type: 'image/png' }))
		const created = (await (
			await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1`, {
				method: 'POST',
				headers: await bearer('205'),
				body: form,
			})
		).json()) as { Value: { CustomAvatarItemId: string; ThumbnailImageFilename: string } }
		const { CustomAvatarItemId, ThumbnailImageFilename } = created.Value
		const url = `${ORIGIN}/api/customAvatarItems/v1/${CustomAvatarItemId}`

		const res = await exports.default.fetch(url, {
			method: 'DELETE',
			headers: await bearer('9', ['moderator']),
		})
		expect(res.status).toBe(200)
		expect(await res.json()).toMatchObject({ Success: true, Value: { CustomAvatarItemId } })
		expect(await env.IMAGES.get(ThumbnailImageFilename)).toBeNull()

		const audit = await env.DB.prepare(
			"SELECT player_id, data FROM audit_log WHERE action = 'delete_custom_avatar_item' ORDER BY audit_log_id DESC"
		).first<{ player_id: number; data: string }>()
		expect(audit?.player_id).toBe(9)
		expect(JSON.parse(audit!.data)).toEqual({
			customAvatarItemId: CustomAvatarItemId,
			name: 'Staff Takes This',
			creatorAccountId: 205,
		})
	})

	test('DELETE refuses a first-party (Coach) item to everyone, staff and the Coach included', async () => {
		const form = new FormData()
		form.set(
			'metadata',
			JSON.stringify({ Name: 'Stock Hat', BaseAvatarItemId: 1, BaseAvatarItemColor: '#fff' })
		)
		form.set('thumbnailImage', new File([PNG_BYTES], 'file.bin', { type: 'image/png' }))
		form.set('design', new File([PNG_BYTES], 'file.bin', { type: 'image/png' }))
		const created = (await (
			await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1`, {
				method: 'POST',
				headers: await bearer('1'),
				body: form,
			})
		).json()) as { Value: { CustomAvatarItemId: string; CreatorAccountId: number } }
		const { CustomAvatarItemId, CreatorAccountId } = created.Value
		expect(CreatorAccountId).toBe(1)
		const url = `${ORIGIN}/api/customAvatarItems/v1/${CustomAvatarItemId}`

		for (const headers of [await bearer('9', ['developer']), await bearer('1')]) {
			const res = await exports.default.fetch(url, { method: 'DELETE', headers })
			expect(res.status).toBe(403)
			expect(await res.json()).toMatchObject({
				Success: false,
				Error: 'First-party items cannot be deleted',
			})
		}
		// The query refuses it too, for any caller that skips the route.
		expect(await deleteCustomAvatarItem(env.DB, CustomAvatarItemId)).toBeNull()
		expect(
			await env.DB.prepare('SELECT 1 FROM custom_avatar_item WHERE custom_avatar_item_id = ?1')
				.bind(CustomAvatarItemId)
				.first()
		).not.toBeNull()
	})

	test('POST 400s without the files', async () => {
		const form = new FormData()
		form.set(
			'metadata',
			JSON.stringify({ Name: 'x', BaseAvatarItemId: 1, BaseAvatarItemColor: '#fff' })
		)
		const res = await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1`, {
			method: 'POST',
			headers: await bearer(),
			body: form,
		})
		expect(res.status).toBe(400)
		expect(await res.json()).toMatchObject({ Success: false, Value: null })
	})

	test('POST rejects either oversized file before writing anything to R2', async () => {
		const previous = env.RECFLARE_MAX_API_UPLOAD_BYTES
		env.RECFLARE_MAX_API_UPLOAD_BYTES = '3'
		try {
			const objectsBefore = (await env.IMAGES.list({ prefix: 'avatar-item/' })).objects.length
			const upload = async (thumbnail: Uint8Array, design: Uint8Array) => {
				const form = new FormData()
				form.set(
					'metadata',
					JSON.stringify({ Name: 'bounded', BaseAvatarItemId: 1, BaseAvatarItemColor: '#fff' })
				)
				form.set('thumbnailImage', new File([thumbnail], 'thumb.png', { type: 'image/png' }))
				form.set('design', new File([design], 'design.png', { type: 'image/png' }))
				return exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1`, {
					method: 'POST',
					headers: await bearer('205'),
					body: form,
				})
			}

			const oversizedThumbnail = await upload(new Uint8Array(4), new Uint8Array(3))
			expect(oversizedThumbnail.status).toBe(413)
			expect(await oversizedThumbnail.json()).toMatchObject({
				Success: false,
				Error: 'thumbnailImage exceeds the 3-byte upload limit',
			})

			const oversizedDesign = await upload(new Uint8Array(3), new Uint8Array(4))
			expect(oversizedDesign.status).toBe(413)
			expect(await oversizedDesign.json()).toMatchObject({
				Success: false,
				Error: 'design exceeds the 3-byte upload limit',
			})

			// Neither rejected request may create metadata or leave one of its two objects behind.
			const row = await env.DB.prepare(
				"SELECT COUNT(*) AS n FROM custom_avatar_item WHERE json_extract(data, '$.Name') = 'bounded'"
			).first<{ n: number }>()
			expect(row?.n).toBe(0)
			expect((await env.IMAGES.list({ prefix: 'avatar-item/' })).objects).toHaveLength(
				objectsBefore
			)
		} finally {
			env.RECFLARE_MAX_API_UPLOAD_BYTES = previous
		}
	})

	// Both files are identified by their bytes — the client posts them as `.bin` under
	// `image/png` — and the `img` worker serves each under its stored type, so a non-image
	// is refused before either file or the row is written.
	test('POST refuses a file whose bytes are not an image, writing nothing', async () => {
		const objectsBefore = (await env.IMAGES.list({ prefix: 'avatar-item/' })).objects.length
		const upload = async (thumbnail: string | Uint8Array, design: string | Uint8Array) => {
			const form = new FormData()
			form.set(
				'metadata',
				JSON.stringify({ Name: 'not-image', BaseAvatarItemId: 1, BaseAvatarItemColor: '#fff' })
			)
			form.set('thumbnailImage', new File([thumbnail], 'f.bin', { type: 'image/png' }))
			form.set('design', new File([design], 'f.bin', { type: 'image/png' }))
			return exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1`, {
				method: 'POST',
				headers: await bearer('205'),
				body: form,
			})
		}
		const html = '<script>alert(1)</script>'

		const badThumbnail = await upload(html, PNG_BYTES)
		expect(badThumbnail.status).toBe(400)
		expect(await badThumbnail.json()).toMatchObject({
			Success: false,
			Error: 'thumbnailImage is not a PNG or JPEG image',
		})

		const badDesign = await upload(PNG_BYTES, html)
		expect(badDesign.status).toBe(400)
		expect(await badDesign.json()).toMatchObject({
			Success: false,
			Error: 'design is not a PNG or JPEG image',
		})

		const row = await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM custom_avatar_item WHERE json_extract(data, '$.Name') = 'not-image'"
		).first<{ n: number }>()
		expect(row?.n).toBe(0)
		expect((await env.IMAGES.list({ prefix: 'avatar-item/' })).objects).toHaveLength(objectsBefore)
	})

	test('POST 401s without a token', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1`, {
			method: 'POST',
		})
		expect(res.status).toBe(401)
	})
})
