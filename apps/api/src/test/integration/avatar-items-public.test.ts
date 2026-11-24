import { env } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import '../../api.app'
import { createCustomAvatarItem, importCustomAvatarItem } from '../../custom-avatar-items-db'
import {
	customAvatarItemRowLiteral,
	storefrontCurrencies,
	withStorefrontCurrency,
} from '../../custom-avatar-items-load'
import { beforeAll, describe, expect, test } from 'vitest'
import { ORIGIN, bearer, createCustomItem, setupSchema } from './support/harness'

beforeAll(setupSchema)

describe('public endpoints: custom avatar items', () => {
	test('GET /api/customAvatarItems/v1/isCreationAllowedForAccount answers the client’s DTO', async () => {
		const res = await exports.default.fetch(
			`${ORIGIN}/api/customAvatarItems/v1/isCreationAllowedForAccount`
		)
		expect(res.status).toBe(200)
		// PascalCase `{ Success, Error }`: the 2023 client's converter registers only those two
		// keys, so anything else leaves it unable to read whether creation is allowed.
		expect(await res.json()).toEqual({ Success: true, Error: null })
	})

	test('GET /api/customAvatarItems/v1/isCreationEnabled returns true', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1/isCreationEnabled`)
		expect(res.status).toBe(200)
		expect(await res.json()).toBe(true)
	})

	test('GET /api/customAvatarItems/v1/isRenderingEnabled returns true', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1/isRenderingEnabled`)
		expect(res.status).toBe(200)
		expect(await res.json()).toBe(true)
	})

	test('GET /api/customAvatarItems/v1/featured lists flagged, published items, newest first', async () => {
		await env.DB.prepare('DELETE FROM custom_avatar_item').run()
		const older = await createCustomAvatarItem(
			env.DB,
			item('Older', 1),
			new Date('2026-08-01T00:00:00Z')
		)
		const newer = await createCustomAvatarItem(
			env.DB,
			item('Newer', 1),
			new Date('2026-08-02T00:00:00Z')
		)
		const unpublished = await createCustomAvatarItem(env.DB, item('Unpublished', 0))
		const unflagged = await createCustomAvatarItem(env.DB, item('Unflagged', 1))
		// Nothing flags items yet, so flag straight in the table — the unflagged one stays.
		await env.DB.prepare(
			`UPDATE custom_avatar_item SET data = json_set(data, '$.IsFeatured', json('true'))
			 WHERE custom_avatar_item_id != ?1`
		)
			.bind(unflagged.CustomAvatarItemId)
			.run()

		const res = await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1/featured`)
		expect(res.status).toBe(200)
		const got = (await res.json()) as Array<{ CustomAvatarItemId: string; Name: string }>
		expect(got.map((i) => i.CustomAvatarItemId)).toEqual([
			newer.CustomAvatarItemId,
			older.CustomAvatarItemId,
		])
		expect(got.map((i) => i.CustomAvatarItemId)).not.toContain(unpublished.CustomAvatarItemId)
		expect(got[0]).toMatchObject({ Name: 'Newer', IsFeatured: true, CurrentSaves: [] })

		function item(name: string, accessibility: number) {
			return {
				customAvatarItemId: crypto.randomUUID(),
				creatorAccountId: 205,
				name,
				description: '',
				price: 0,
				baseAvatarItemId: 1,
				baseAvatarItemColor: '#fff',
				accessibility,
				designFilename: 'design_x.bin',
				thumbnailImageFilename: 'thumb_x.png',
			}
		}
	})

	test('GET /api/CircuitChipLists/:list is empty for any name', async () => {
		// A palette on the Maker Pen's circuit board, named by the path. Nothing records which
		// chips a player has used or favourited, so every one of them is empty — including names
		// this server has never heard of, which the client will ask for as its build changes.
		// An unknown name being a 404 would render as a palette that FAILED to load rather than
		// one with nothing in it.
		for (const list of [
			'Favorites',
			'Recent',
			'All',
			'SomePaletteThisServerHasNeverHeardOf',
			// Path-segment oddities: a name that needs escaping, and a numeric one.
			encodeURIComponent('Weird Name/With Slash'),
			'42',
		]) {
			const res = await exports.default.fetch(`${ORIGIN}/api/CircuitChipLists/${list}`)
			expect(res.status, list).toBe(200)
			expect(await res.json(), list).toEqual([])
		}
	})

	test('GET /api/inventions/v1/featureddormskins returns []', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v1/featureddormskins`)
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual([])
	})

	test('GET /api/customAvatarItems/v1/hot lists the published items, newest first', async () => {
		await env.DB.prepare('DELETE FROM custom_avatar_item').run()
		const empty = await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1/hot`)
		expect(empty.status).toBe(200)
		expect(await empty.json()).toEqual([])

		const older = await createCustomAvatarItem(
			env.DB,
			item('Older', 1),
			new Date('2026-08-01T00:00:00Z')
		)
		const newer = await createCustomAvatarItem(
			env.DB,
			item('Newer', 1),
			new Date('2026-08-02T00:00:00Z')
		)
		const unpublished = await createCustomAvatarItem(env.DB, item('Unpublished', 0))

		const res = await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1/hot`)
		expect(res.status).toBe(200)
		const got = (await res.json()) as Array<{ CustomAvatarItemId: string; Name: string }>
		// Unfeatured but published: the hot feed does not care about the featured flag.
		expect(got.map((i) => i.CustomAvatarItemId)).toEqual([
			newer.CustomAvatarItemId,
			older.CustomAvatarItemId,
		])
		expect(got.map((i) => i.CustomAvatarItemId)).not.toContain(unpublished.CustomAvatarItemId)
		expect(got[0]).toMatchObject({ Name: 'Newer', IsFeatured: false, CurrentSaves: [] })

		function item(name: string, accessibility: number) {
			return {
				customAvatarItemId: crypto.randomUUID(),
				creatorAccountId: 205,
				name,
				description: '',
				price: 0,
				baseAvatarItemId: 1,
				baseAvatarItemColor: '#fff',
				accessibility,
				designFilename: 'design_x.bin',
				thumbnailImageFilename: 'thumb_x.png',
			}
		}
	})

	test('GET /api/customAvatarItems/v1/search filters, pages and excludes unpublished', async () => {
		await env.DB.prepare('DELETE FROM custom_avatar_item').run()

		const search = async (query: string) => {
			const res = await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1/search${query}`)
			expect(res.status, query).toBe(200)
			return (await res.json()) as Array<{
				CustomAvatarItemId: string
				Name: string
				OutfitType: number
				PurchaseInfo: null
			}>
		}

		// A BARE ARRAY, not the `{ Results, TotalResults }` envelope `fromCreator` uses.
		expect(await search('')).toEqual([])

		const made: Record<string, string> = {}
		// Six published items across three outfit types, plus one unpublished and one Coach's.
		// Creation times ascend with the index so "newest first" is unambiguous.
		const spec: Array<[name: string, outfitType: number, accessibility: number, creator: number]> =
			[
				['Hat A', 0, 1, 205],
				['Shirt A', 2, 1, 205],
				['Shirt B', 2, 1, 205],
				['Trousers A', 3, 1, 205],
				['Coach Hat', 0, 1, 1],
				['Hidden', 0, 0, 205],
			]
		for (const [i, [name, outfitType, accessibility, creator]] of spec.entries()) {
			const created = await createCustomAvatarItem(
				env.DB,
				{
					customAvatarItemId: crypto.randomUUID(),
					creatorAccountId: creator,
					name,
					description: '',
					price: 0,
					baseAvatarItemId: 1,
					baseAvatarItemColor: '#fff',
					accessibility,
					designFilename: 'design_x.bin',
					thumbnailImageFilename: 'thumb_x.png',
				},
				new Date(Date.UTC(2026, 7, 1 + i))
			)
			made[name] = created.CustomAvatarItemId
			// Every created item is a custom shirt (OutfitType 105); this test wants a spread of
			// slots to filter across, so set them straight in the table.
			expect(created.OutfitType).toBe(105)
			await env.DB.prepare(
				`UPDATE custom_avatar_item SET data = json_set(data, '$.OutfitType', ?2)
				 WHERE custom_avatar_item_id = ?1`
			)
				.bind(created.CustomAvatarItemId, outfitType)
				.run()
		}

		// Newest first, and `Hidden` never appears: Accessibility 0 is unpublished, and this is
		// the shared browse surface — its creator sees it through `fromCreator`, not here.
		const all = await search('')
		expect(all.map((i) => i.Name)).toEqual([
			'Coach Hat',
			'Trousers A',
			'Shirt B',
			'Shirt A',
			'Hat A',
		])

		// `outfitTypes` repeats and acts as a whitelist — the real client sends a dozen of them.
		expect((await search('?outfitTypes=2')).map((i) => i.Name)).toEqual(['Shirt B', 'Shirt A'])
		expect((await search('?outfitTypes=0&outfitTypes=3')).map((i) => i.Name)).toEqual([
			'Coach Hat',
			'Trousers A',
			'Hat A',
		])

		// Sending NONE means no filter, not no results: the client sends every type it can render,
		// so reading an absent parameter as an empty `IN ()` would empty the store.
		expect((await search('?skip=0&take=100')).map((i) => i.Name)).toEqual(all.map((i) => i.Name))

		// A non-numeric value is dropped rather than becoming NaN, which would match nothing and
		// quietly empty a filter the caller believes they set.
		expect((await search('?outfitTypes=2&outfitTypes=nonsense')).map((i) => i.Name)).toEqual([
			'Shirt B',
			'Shirt A',
		])

		// Paging, and it is STABLE: consecutive pages must not repeat or skip a row, which the
		// id tiebreak in the ordering is what guarantees when timestamps collide.
		const page1 = await search('?skip=0&take=2')
		const page2 = await search('?skip=2&take=2')
		expect(page1.map((i) => i.Name)).toEqual(['Coach Hat', 'Trousers A'])
		expect(page2.map((i) => i.Name)).toEqual(['Shirt B', 'Shirt A'])
		expect(
			page1.some((i) => page2.some((j) => j.CustomAvatarItemId === i.CustomAvatarItemId))
		).toBe(false)
		expect(await search('?skip=99&take=10')).toEqual([])
		expect(await search('?take=0')).toEqual([])

		// `includeCoachItems` picks a SIDE of the catalog rather than widening it: `True` is the
		// Coach's stock content alone (the storefront tab), `False` the players' alone (the
		// user-generated-content tab), and the two never overlap. Absent is both. The client
		// capitalises its booleans, so the comparison folds case.
		expect((await search('?includeCoachItems=True')).map((i) => i.Name)).toEqual(['Coach Hat'])
		expect((await search('?includeCoachItems=false')).map((i) => i.Name)).toEqual([
			'Trousers A',
			'Shirt B',
			'Shirt A',
			'Hat A',
		])
		expect((await search('?includeCoachItems=False')).map((i) => i.Name)).not.toContain('Coach Hat')
		expect((await search('?includeCoachItems=maybe')).map((i) => i.Name)).toEqual(
			all.map((i) => i.Name)
		)

		// `creatorAccountId` is one author's published items — a player's creations list. It
		// was once ignored, and every player's shelf showed the whole player-made catalog.
		const spec2: Array<[name: string, creator: number]> = [['Hat C', 206]]
		for (const [name, creator] of spec2) {
			await createCustomAvatarItem(
				env.DB,
				{
					customAvatarItemId: crypto.randomUUID(),
					creatorAccountId: creator,
					name,
					description: '',
					price: 0,
					baseAvatarItemId: 1,
					baseAvatarItemColor: '#fff',
					accessibility: 1,
					designFilename: 'design_x.bin',
					thumbnailImageFilename: 'thumb_x.png',
				},
				new Date(Date.UTC(2026, 7, 20))
			)
		}
		expect((await search('?creatorAccountId=206')).map((i) => i.Name)).toEqual(['Hat C'])
		// The query the client sends for a player's creations: theirs alone, `Hidden` still out.
		expect(
			(
				await search(
					'?creatorAccountId=205&includePurchaseInfos=True&includeCoachItems=False&skip=0' +
						'&take=1000&unityAssetTarget=0&unityAssetVersion=3'
				)
			).map((i) => i.Name)
		).toEqual(['Trousers A', 'Shirt B', 'Shirt A', 'Hat A'])
		expect(await search('?creatorAccountId=1&includeCoachItems=False')).toEqual([])
		expect(await search('?creatorAccountId=424242')).toEqual([])
		await env.DB.prepare('DELETE FROM custom_avatar_item WHERE creator_account_id = 206').run()

		// The whole storefront query the client actually sends, unchanged — the parameters that
		// aren't acted on yet must be accepted rather than 400 or throw, and `includeCoachItems=True`
		// narrows it to the stock content.
		const real = await search(
			'?outfitTypes=0&outfitTypes=2&outfitTypes=3&outfitTypes=10&outfitTypes=20&outfitTypes=100' +
				'&outfitTypes=101&outfitTypes=102&outfitTypes=103&outfitTypes=200&outfitTypes=300' +
				'&outfitTypes=301&includePurchaseInfos=True&includeCoachItems=True&ordering=0&skip=0' +
				'&take=100&unityAssetTarget=0&unityAssetVersion=3'
		)
		expect(real.map((i) => i.Name)).toEqual(['Coach Hat'])
		// `includePurchaseInfos=True` notwithstanding: nothing prices a custom item here yet, so
		// the field is null on every item and the parameter changes nothing.
		expect(real.every((i) => i.PurchaseInfo === null)).toBe(true)
	})

	test('GET /api/customAvatarItems/v1/search matches name or description, and bounds price', async () => {
		await env.DB.prepare('DELETE FROM custom_avatar_item').run()

		const search = async (query: string) => {
			const res = await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1/search${query}`)
			expect(res.status, query).toBe(200)
			return ((await res.json()) as Array<{ Name: string }>).map((i) => i.Name)
		}

		const make = async (name: string, description: string, price: number, i: number) =>
			createCustomAvatarItem(
				env.DB,
				{
					customAvatarItemId: crypto.randomUUID(),
					creatorAccountId: 205,
					name,
					description,
					price,
					baseAvatarItemId: 1,
					baseAvatarItemColor: '#fff',
					accessibility: 1,
					designFilename: 'design_x.bin',
					thumbnailImageFilename: 'thumb_x.png',
				},
				new Date(Date.UTC(2026, 7, 1 + i))
			)

		await make('Room Hat', '', 100, 0)
		// Matched on DESCRIPTION, not name — the two are searched together.
		await make('Cosy Beanie', 'Warm in any ROOM', 500, 1)
		// Matched case-insensitively and as a SUBSTRING, mid-word.
		await make('Ballroom Shoes', '', 9000, 2)
		await make('Unrelated Cap', 'nothing to do with it', 250, 3)
		// A name holding LIKE metacharacters, for the escaping below.
		await make('100% Wool', 'a_b', 50, 4)

		// Newest first throughout, so the order also proves the query didn't disturb the ordering.
		expect(await search('?searchQuery=room')).toEqual(['Ballroom Shoes', 'Cosy Beanie', 'Room Hat'])
		// Case folds both ways: SQLite's own LIKE only folds ASCII, so both sides are lowered.
		expect(await search('?searchQuery=ROOM')).toEqual(['Ballroom Shoes', 'Cosy Beanie', 'Room Hat'])
		expect(await search('?searchQuery=beanie')).toEqual(['Cosy Beanie'])
		expect(await search('?searchQuery=nothing%20to%20do')).toEqual(['Unrelated Cap'])
		expect(await search('?searchQuery=zzzz')).toEqual([])

		// Blank or absent is NO filter, not an empty result — a cleared search box must show the
		// store rather than nothing.
		expect(await search('?searchQuery=')).toHaveLength(5)
		expect(await search('?searchQuery=%20%20')).toHaveLength(5)

		// A needle of LIKE metacharacters matches them LITERALLY. Unescaped, `%` would match every
		// item and `_` any single character, so a player searching for "100%" would get the lot.
		expect(await search('?searchQuery=%25')).toEqual(['100% Wool'])
		expect(await search('?searchQuery=a_b')).toEqual(['100% Wool'])

		// Price bounds, inclusive at both ends.
		expect(await search('?minPrice=250&maxPrice=9000')).toEqual([
			'Unrelated Cap',
			'Ballroom Shoes',
			'Cosy Beanie',
		])
		expect(await search('?maxPrice=100')).toEqual(['100% Wool', 'Room Hat'])
		expect(await search('?minPrice=9000')).toEqual(['Ballroom Shoes'])
		expect(await search('?minPrice=100000')).toEqual([])

		// Combined with the text search, since the client sends both together.
		expect(await search('?searchQuery=room&maxPrice=500')).toEqual(['Cosy Beanie', 'Room Hat'])

		// The whole query the client's user-generated-content tab actually sends. `itemTypes=-1`
		// ("every item type") and the unity asset parameters are accepted and not acted on;
		// `outfitTypes=105` is the custom shirt, which is what every created item is filed under,
		// so the tab finds them. (It once found nothing: creation left `outfit_type` at 0.)
		expect(
			await search(
				'?searchQuery=room&itemTypes=-1&outfitTypes=105&minPrice=0&maxPrice=10000' +
					'&includePurchaseInfos=True&includeCoachItems=False&ordering=0&skip=0&take=1000' +
					'&unityAssetTarget=0&unityAssetVersion=3'
			)
		).toEqual(['Ballroom Shoes', 'Cosy Beanie', 'Room Hat'])
		// Same query with the outfit-type filter dropped matches the same, as it must.
		expect(
			await search(
				'?searchQuery=room&itemTypes=-1&minPrice=0&maxPrice=10000&includePurchaseInfos=True' +
					'&includeCoachItems=False&ordering=0&skip=0&take=1000&unityAssetTarget=0' +
					'&unityAssetVersion=3'
			)
		).toEqual(['Ballroom Shoes', 'Cosy Beanie', 'Room Hat'])
	})

	test('the first-party load blanks a save’s assetbundle hashes and leaves the names alone', () => {
		// The export's hashes are the PC builds'. The same stored save is served to a Quest
		// pointed at the `quest/` build, which fails the client's check against a PC hash — so
		// the load stores them blank. A null hash (no second bundle) stays null.
		const literal = customAvatarItemRowLiteral({
			CustomAvatarItemId: '83fe651f-15b3-46a7-8afc-adec32c35568',
			CreatorAccountId: 9001,
			CurrentSaves: [
				{
					BodyType: 1,
					ThumbnailFileName: 'f2y1ndzuvm5ke2hjmn4cwfwfl.png',
					UnityAsset: '3rdxsypmi0bdkxzrt1qmz1dpa.assetbundle',
					UnityAssetHash: 'b1946ac92492d2347c6235b4d2611184',
					UnityAsset2: '5vs37avnijsc98dylvs9pl58v.assetbundle',
					UnityAsset2Hash: '591785b794601e212b260e25925636fd',
				},
				{
					BodyType: 2,
					ThumbnailFileName: 'div4cdxc5b7ameui0d5h8ickl.png',
					UnityAsset: '2azq1ngn5w621qjeb4vxb64j6.assetbundle',
					UnityAssetHash: '',
					UnityAsset2: null,
					UnityAsset2Hash: null,
				},
			],
		})
		expect(JSON.parse(literal.slice(1, -1))).toEqual({
			// A record that names no currency is stored as a token item.
			PurchaseCurrencyType: 2,
			CustomAvatarItemId: '83fe651f-15b3-46a7-8afc-adec32c35568',
			CreatorAccountId: 1,
			CurrentSaves: [
				{
					BodyType: 1,
					ThumbnailFileName: 'avatar/f2y1ndzuvm5ke2hjmn4cwfwfl.png',
					UnityAsset: '3rdxsypmi0bdkxzrt1qmz1dpa.assetbundle',
					UnityAssetHash: '',
					UnityAsset2: '5vs37avnijsc98dylvs9pl58v.assetbundle',
					UnityAsset2Hash: '',
				},
				{
					BodyType: 2,
					ThumbnailFileName: 'avatar/div4cdxc5b7ameui0d5h8ickl.png',
					UnityAsset: '2azq1ngn5w621qjeb4vxb64j6.assetbundle',
					UnityAssetHash: '',
					UnityAsset2: null,
					UnityAsset2Hash: null,
				},
			],
		})
	})

	test('the load prices a ticket reward off the storefronts, and only one sold for nothing but a game currency', () => {
		const listing = (id: string, prices: Array<[number, number]>) => ({
			GiftDrop: { AvatarItemInfo: { DownloadableAvatarItemId: id } },
			Prices: prices.map(([CurrencyType, Price]) => ({ CurrencyType, Price })),
		})
		const currencies = storefrontCurrencies([
			// The Laser Tag store (`sf1.json`): tickets only.
			{ StoreItems: [listing('AAAA-ticket', [[1, 2500]]), listing('bbbb-both', [[1, 900]])] },
			// The token store also sells one of them, so that one stays an ordinary item.
			{ StoreItems: [listing('bbbb-both', [[2, 4000]]), listing('cccc-tokens', [[2, 850]])] },
			// The 2023 store's format has no `AvatarItemInfo`: nothing to match, and no error.
			{ StoreItems: [{ GiftDrop: { AvatarItemDesc: 'x,,,' }, Prices: [] }] },
		])
		expect([...currencies]).toEqual([['aaaa-ticket', { currencyType: 1, price: 2500 }]])

		// The export's price and file are left as they are; the ROW takes the listing's.
		expect(
			withStorefrontCurrency({ CustomAvatarItemId: 'AAAA-ticket', Price: 0 }, currencies)
		).toEqual({ CustomAvatarItemId: 'AAAA-ticket', Price: 2500, PurchaseCurrencyType: 1 })
		// An item the storefronts sell for tokens (or don't list) is a token item, so a stale
		// game currency is reset rather than kept.
		expect(
			withStorefrontCurrency(
				{ CustomAvatarItemId: 'bbbb-both', Price: 4000, PurchaseCurrencyType: 1 },
				currencies
			)
		).toEqual({ CustomAvatarItemId: 'bbbb-both', Price: 4000, PurchaseCurrencyType: 2 })
	})

	test('a ticket reward stays out of the token store but still resolves by id', async () => {
		await env.DB.prepare('DELETE FROM custom_avatar_item').run()
		const base = {
			Accessibility: 1,
			BaseAvatarItemColor: null,
			BaseAvatarItemId: null,
			CreatedAt: '2026-09-22T00:00:00.000Z',
			CreatorAccountId: 1,
			CurrentSaves: [],
			CustomBadgeMetadata: null,
			Description: '',
			DesignFilename: null,
			ForceCannotPublish: false,
			IsFeatured: true,
			IsRecRoomApproved: true,
			ModifiedAt: '2026-09-22T00:00:00.000Z',
			OutfitType: 200,
			PreviewOrientation: 0,
			RankingContext: null,
			Tags: [],
			ThumbnailImageFilename: null,
		}
		const ordinary = crypto.randomUUID()
		const reward = crypto.randomUUID()
		await importCustomAvatarItem(env.DB, {
			...base,
			CustomAvatarItemId: ordinary,
			RankedEntityId: ordinary,
			Name: 'Laser Tag Gloves (Gold)',
			Price: 3000,
		})
		await importCustomAvatarItem(env.DB, {
			...base,
			CustomAvatarItemId: reward,
			RankedEntityId: reward,
			Name: 'Laser Tag Gloves (Blue)',
			Price: 2500,
			PurchaseCurrencyType: 1,
		})

		const names = async (path: string) => {
			const res = await exports.default.fetch(`${ORIGIN}${path}`)
			expect(res.status, path).toBe(200)
			const body = (await res.json()) as
				Array<{ Name: string }> | { Results: Array<{ Name: string }> }
			return (Array.isArray(body) ? body : body.Results).map((i) => i.Name)
		}
		// Every token-store listing: the search (with and without the coach filter) and both feeds.
		for (const path of [
			'/api/customAvatarItems/v1/search?searchQuery=laser',
			'/api/customAvatarItems/v1/search?includeCoachItems=True&outfitTypes=200',
			'/api/customAvatarItems/v1/featured',
			'/api/customAvatarItems/v1/hot',
		]) {
			expect(await names(path), path).toEqual(['Laser Tag Gloves (Gold)'])
		}

		// By id it still resolves, so a player who earned it in its game can wear it.
		const bulk = await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1/bulk`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded', ...(await bearer('42')) },
			body: new URLSearchParams([['customAvatarItemIds', reward]]),
		})
		expect(bulk.status).toBe(200)
		expect(((await bulk.json()) as Array<{ Name: string }>).map((i) => i.Name)).toEqual([
			'Laser Tag Gloves (Blue)',
		])
	})

	test('GET /api/customAvatarItems/v1/search serves an imported first-party item as exported', async () => {
		await env.DB.prepare('DELETE FROM custom_avatar_item').run()

		// A first-party item, as the official service exports it: the same record as a player's
		// shirt with the base-item and filename fields NULL and a built Unity assetbundle per
		// body type in `CurrentSaves`. The flat table could not hold this at all; the JSON row
		// stores it verbatim and the search serves it back as-is, saves included.
		const wings = {
			Accessibility: 1,
			BaseAvatarItemColor: null,
			BaseAvatarItemId: null,
			CreatedAt: '2024-09-26T21:32:48.523Z',
			CreatorAccountId: 1,
			CurrentSaves: [
				{
					AdditionalConfiguration:
						'{"v":1,"d":{"n":"(BB_SkellyWings_Shoulder)","o":100,"b":0,"ir":[6,184,0],"p":"3a74ca85-fa71-44c7-9c28-aabd605908db","a":"09999705-15d4-4a84-9c0a-65cfe5bde8d7"},"ls":1}',
					BodyType: 0,
					CreatedAt: '2024-10-02T22:50:38.809Z',
					CustomAvatarItemId: '83fe651f-15b3-46a7-8afc-adec32c35568',
					CustomAvatarItemSaveId: 1083,
					Description: null,
					ModifiedAt: '2024-11-27T02:34:07.523Z',
					OutfitType: 100,
					QAState: 2,
					ThumbnailFileName: 'f2y1ndzuvm5ke2hjmn4cwfwfl.png',
					UnityAsset: '3rdxsypmi0bdkxzrt1qmz1dpa.assetbundle',
					UnityAsset2: '5vs37avnijsc98dylvs9pl58v.assetbundle',
					UnityAsset2Hash: '/QYNs1vk1E+GF6qhVf3eR4YUCb0z4vFVkzPIA6mqjqY=',
					UnityAssetHash: 'hQjd30phdbC0U7lBMOX/YtpwxEjPwVvVJaQ/4UzKA0Y=',
					UnityAssetId: '7ba365a7-cf85-4029-80a3-7d0a08ab6ce6',
				},
				{
					AdditionalConfiguration:
						'{"v":1,"d":{"n":"(FB_SkellyWings_Shoulder)","o":100,"b":1,"ir":[6,186,0],"p":"09999705-15d4-4a84-9c0a-65cfe5bde8d7","a":"3a74ca85-fa71-44c7-9c28-aabd605908db"},"ls":1}',
					BodyType: 1,
					CreatedAt: '2024-10-02T22:52:04.891Z',
					CustomAvatarItemId: '83fe651f-15b3-46a7-8afc-adec32c35568',
					CustomAvatarItemSaveId: 1085,
					Description: null,
					ModifiedAt: '2024-11-27T02:34:07.523Z',
					OutfitType: 100,
					QAState: 2,
					ThumbnailFileName: 'div4cdxc5b7ameui0d5h8ickl.png',
					UnityAsset: '2azq1ngn5w621qjeb4vxb64j6.assetbundle',
					UnityAsset2: '5ppm948m3znl2chvbvy88j092.assetbundle',
					UnityAsset2Hash: 'ZtPbhPSKXkBD9bsmajTmO7A99Ew8tCQBYjE1THE+VUk=',
					UnityAssetHash: 'TCPaQ1+T74pPBWiVChCYDyC/MNHjHbWEYk7leIqVTOU=',
					UnityAssetId: '03413da3-e63c-4971-8ca9-c726bc90c0e2',
				},
			],
			CustomAvatarItemId: '83fe651f-15b3-46a7-8afc-adec32c35568',
			CustomBadgeMetadata: null,
			Description:
				'This item will have a fix on its connection point to the back on some body types in a future patch.',
			DesignFilename: null,
			ForceCannotPublish: false,
			IsFeatured: false,
			IsRecRoomApproved: true,
			ModifiedAt: '2025-02-19T05:19:28.328Z',
			Name: 'Skeletal Wings',
			OutfitType: 100,
			PreviewOrientation: 0,
			Price: 6000,
			RankedEntityId: '83fe651f-15b3-46a7-8afc-adec32c35568',
			RankingContext: null,
			Tags: [{ TagType: 0, Value: 'export' }],
			ThumbnailImageFilename: null,
		}
		await importCustomAvatarItem(env.DB, wings)
		// A player-made shirt beside it, to prove the two kinds share one table and one shape.
		const shirt = await createCustomAvatarItem(env.DB, {
			customAvatarItemId: crypto.randomUUID(),
			creatorAccountId: 205,
			name: 'Skeleton Tee',
			description: '',
			price: 0,
			baseAvatarItemId: 2184,
			baseAvatarItemColor: '#F55C1A',
			accessibility: 1,
			designFilename: 'design_x.bin',
			thumbnailImageFilename: 'thumb_x.png',
		})

		const search = async (query: string) => {
			const res = await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1/search${query}`)
			expect(res.status, query).toBe(200)
			return (await res.json()) as Array<Record<string, unknown>>
		}

		// The storefront tab's real query finds it (Coach-authored, OutfitType 100 among the
		// dozen slots asked for) and serves the record exactly as exported, plus the store-side
		// `PurchaseInfo` the client asked for with `includePurchaseInfos` (null until priced).
		const store = await search(
			'?outfitTypes=0&outfitTypes=2&outfitTypes=3&outfitTypes=10&outfitTypes=20&outfitTypes=100' +
				'&outfitTypes=101&outfitTypes=102&outfitTypes=103&outfitTypes=200&outfitTypes=300' +
				'&outfitTypes=301&includePurchaseInfos=True&includeCoachItems=True&ordering=0&skip=0' +
				'&take=100&unityAssetTarget=0&unityAssetVersion=3'
		)
		// …and the currency it sells in, which an import names as tokens when the record doesn't.
		expect(store).toEqual([{ ...wings, PurchaseInfo: null, PurchaseCurrencyType: 2 }])

		// The same query from a Quest (`unityAssetTarget=2`, Android/Oculus) serves the same
		// record with its assetbundles pointed at the `quest/` builds, and nothing else moved.
		const questStore = await search(
			'?outfitTypes=100&includePurchaseInfos=True&includeCoachItems=True&ordering=0&skip=0' +
				'&take=100&unityAssetTarget=2&unityAssetVersion=3'
		)
		expect(questStore).toEqual([
			{
				...wings,
				PurchaseInfo: null,
				PurchaseCurrencyType: 2,
				CurrentSaves: wings.CurrentSaves.map((save) => ({
					...save,
					UnityAsset: `quest/${save.UnityAsset}`,
					UnityAsset2: `quest/${save.UnityAsset2}`,
				})),
			},
		])

		// Text search matches it by name and by description, and by its id typed whole.
		expect((await search('?searchQuery=skeletal')).map((i) => i.Name)).toEqual(['Skeletal Wings'])
		expect((await search('?searchQuery=connection%20point')).map((i) => i.Name)).toEqual([
			'Skeletal Wings',
		])
		expect(
			(await search('?searchQuery=83FE651F-15B3-46A7-8AFC-ADEC32C35568')).map((i) => i.Name)
		).toEqual(['Skeletal Wings'])
		// "skeleton" is not a substring of "skeletal": only the shirt.
		expect((await search('?searchQuery=skeleton')).map((i) => i.Name)).toEqual(['Skeleton Tee'])

		// The user-generated-content tab's query does not see it: wrong side of the catalog and
		// wrong slot both.
		expect(
			(await search('?outfitTypes=105&includeCoachItems=False')).map((i) => i.CustomAvatarItemId)
		).toEqual([shirt.CustomAvatarItemId])

		// A player-made shirt still carries the full shape — empty saves, empty tags — so the
		// client decodes both kinds through one parser.
		const [tee] = await search('?searchQuery=skeleton')
		expect(tee).toMatchObject({
			BaseAvatarItemId: 2184,
			CurrentSaves: [],
			Tags: [],
			CustomBadgeMetadata: null,
			RankedEntityId: shirt.CustomAvatarItemId,
		})

		// Re-importing the same id REPLACES the record (a corrected export lands) rather than
		// duplicating or being ignored.
		await importCustomAvatarItem(env.DB, { ...wings, Price: 5000 })
		expect((await search('?searchQuery=skeletal')).map((i) => i.Price)).toEqual([5000])

		// The bulk lookup resolves it too, saves and all.
		const bulk = await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1/bulk`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded', ...(await bearer('42')) },
			body: new URLSearchParams([['customAvatarItemIds', wings.CustomAvatarItemId]]),
		})
		expect(bulk.status).toBe(200)
		const [got] = (await bulk.json()) as Array<{ CurrentSaves: unknown[]; Price: number }>
		expect(got.CurrentSaves).toHaveLength(2)
		expect(got.Price).toBe(5000)

		// A caller asking for the Quest build (`unityAssetTarget` 2, Android/Oculus) is pointed at
		// the Quest builds of the same assetbundles, under `quest/` — whether the target rides on
		// the query string or in the form. Target 0 (PC) and no target get the names as stored.
		const bulkAssets = async (query: string, form: string[][] = []) => {
			const res = await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1/bulk${query}`, {
				method: 'POST',
				headers: {
					'content-type': 'application/x-www-form-urlencoded',
					...(await bearer('42')),
				},
				body: new URLSearchParams([['customAvatarItemIds', wings.CustomAvatarItemId], ...form]),
			})
			expect(res.status).toBe(200)
			const [item] = (await res.json()) as Array<{
				CurrentSaves: Array<{ UnityAsset: string; UnityAsset2: string | null }>
			}>
			return item.CurrentSaves.map((save) => [save.UnityAsset, save.UnityAsset2])
		}
		const stored = wings.CurrentSaves.map((save) => [save.UnityAsset, save.UnityAsset2])
		const quest = stored.map((names) => names.map((name) => `quest/${name}`))
		expect(await bulkAssets('')).toEqual(stored)
		expect(await bulkAssets('?unityAssetTarget=0')).toEqual(stored)
		expect(await bulkAssets('?unityAssetTarget=2')).toEqual(quest)
		expect(await bulkAssets('', [['unityAssetTarget', '2']])).toEqual(quest)
	})

	test('GET /api/customAvatarItems/v2/fromCreator/:id shows unpublished items only to the creator', async () => {
		await env.DB.prepare('DELETE FROM custom_avatar_item').run()
		const base = {
			description: '',
			price: 0,
			baseAvatarItemId: 1,
			baseAvatarItemColor: '#fff',
			designFilename: 'design_x.bin',
			thumbnailImageFilename: 'thumb_x.png',
		}
		const pub = await createCustomAvatarItem(
			env.DB,
			{
				...base,
				customAvatarItemId: crypto.randomUUID(),
				creatorAccountId: 205,
				name: 'Published',
				accessibility: 1,
			},
			new Date('2026-08-01T00:00:00Z')
		)
		const draft = await createCustomAvatarItem(
			env.DB,
			{
				...base,
				customAvatarItemId: crypto.randomUUID(),
				creatorAccountId: 205,
				name: 'Draft',
				accessibility: 0,
			},
			new Date('2026-08-02T00:00:00Z')
		)
		await createCustomAvatarItem(env.DB, {
			...base,
			customAvatarItemId: crypto.randomUUID(),
			creatorAccountId: 9,
			name: 'Other',
			accessibility: 0,
		})

		type Page = { Results: Array<{ CustomAvatarItemId: string }>; TotalResults: number }
		const url = `${ORIGIN}/api/customAvatarItems/v2/fromCreator/205`

		// Anonymous, or someone else: only the published (Accessibility != 0) item.
		for (const headers of [{}, await bearer('9')]) {
			const res = await exports.default.fetch(url, { headers })
			expect(res.status).toBe(200)
			const page = (await res.json()) as Page
			expect(page.TotalResults).toBe(1)
			expect(page.Results.map((i) => i.CustomAvatarItemId)).toEqual([pub.CustomAvatarItemId])
		}

		// The creator: their unpublished item too, newest first.
		const own = (await (
			await exports.default.fetch(url, { headers: await bearer('205') })
		).json()) as Page
		expect(own.TotalResults).toBe(2)
		expect(own.Results.map((i) => i.CustomAvatarItemId)).toEqual([
			draft.CustomAvatarItemId,
			pub.CustomAvatarItemId,
		])

		const none = await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v2/fromCreator/2`)
		expect(await none.json()).toEqual({ Results: [], TotalResults: 0 })
	})

	// Nothing locks avatar items here, so the array is empty and the posted ids are never
	// parsed. Unlike the custom-item bulk below, this one takes no token — the reference
	// answers outright.
	test('POST /api/avatar/v1/lockeditems/bulk returns [] without auth', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/avatar/v1/lockeditems/bulk`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(['a', 'b']),
		})
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual([])
	})

	/** POST the bulk lookup with `ids` as repeated form fields, as the client binds them. */
	async function bulkLookup(
		ids: string[],
		as = '42'
	): Promise<Array<{ CustomAvatarItemId: string; Name: string }>> {
		const res = await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1/bulk`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded', ...(await bearer(as)) },
			// Repeated form field, as `[FromForm] List<string>` binds it.
			body: new URLSearchParams(ids.map((id) => ['customAvatarItemIds', id])),
		})
		expect(res.status).toBe(200)
		return (await res.json()) as Array<{ CustomAvatarItemId: string; Name: string }>
	}

	// A BARE ARRAY of the items that matched — not the `{ Results, TotalResults }` page
	// the sibling custom-item reads serve — resolved out of the `custom_avatar_item` table.
	// This is what a `1.<guid>` entity in a Generic discovery row resolves through, so it
	// answering `[]` (as it did while it was a stub) renders that row's items as nothing.
	test('POST /api/customAvatarItems/v1/bulk resolves the posted ids against the table', async () => {
		const first = await createCustomItem('205', { Name: 'bulk one' })
		const second = await createCustomItem('205', { Name: 'bulk two' })

		// In REQUEST order, not creation order — the client reads the array positionally.
		const items = await bulkLookup([second.CustomAvatarItemId, first.CustomAvatarItemId])
		expect(items.map((i) => i.CustomAvatarItemId)).toEqual([
			second.CustomAvatarItemId,
			first.CustomAvatarItemId,
		])
		expect(items[0]).toMatchObject({ Name: 'bulk two', CreatorAccountId: 205, Accessibility: 1 })

		// A miss is an absent entry, not an error: the client reads the items it got back
		// rather than the ids it asked for, so an unknown id must not cost it the rest.
		const mixed = await bulkLookup([
			'00000000-0000-0000-0000-000000000000',
			first.CustomAvatarItemId,
		])
		expect(mixed.map((i) => i.CustomAvatarItemId)).toEqual([first.CustomAvatarItemId])

		// Ids also ride comma-separated inside one field, and on the query string — the
		// client's exact encoding here isn't pinned down, so all three spellings are read.
		const commas = await bulkLookup([`${first.CustomAvatarItemId},${second.CustomAvatarItemId}`])
		expect(commas).toHaveLength(2)
		const queried = await exports.default.fetch(
			`${ORIGIN}/api/customAvatarItems/v1/bulk?customAvatarItemIds=${first.CustomAvatarItemId}`,
			{ method: 'POST', headers: await bearer() }
		)
		expect(((await queried.json()) as unknown[]).length).toBe(1)

		// Over 100 ids answers EMPTY without touching the table. The client has been seen posting
		// far more than a screen could draw, and empty is safe precisely because a miss here is
		// already not an error. Empty rather than the first 100: the client reads the items it got
		// back, not the ids it asked about, so it cannot tell a truncated batch from a batch of
		// misses and would cache the difference.
		const padding = Array.from({ length: 99 }, () => '00000000-0000-0000-0000-000000000000')
		expect(await bulkLookup([first.CustomAvatarItemId, ...padding])).toHaveLength(1)
		expect(
			await bulkLookup([first.CustomAvatarItemId, second.CustomAvatarItemId, ...padding])
		).toEqual([])
	})

	// Unpublished items are held back from everyone but their creator — the same rule the
	// featured/hot feeds and the creator shelf apply, so this route can't surface an item
	// the feeds hide.
	test('POST /api/customAvatarItems/v1/bulk hides unpublished items from everyone but the creator', async () => {
		const hidden = await createCustomItem('206', { Name: 'unpublished', Accessibility: 0 })

		expect(await bulkLookup([hidden.CustomAvatarItemId], '42')).toEqual([])
		const own = await bulkLookup([hidden.CustomAvatarItemId], '206')
		expect(own.map((i) => i.Name)).toEqual(['unpublished'])
	})

	// A missing body is a 200 with an empty array rather than a 400: nothing was asked for,
	// so nothing matched — the same shape as asking for ids that all miss.
	test('POST /api/customAvatarItems/v1/bulk answers an empty array for an empty body', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1/bulk`, {
			method: 'POST',
			headers: await bearer(),
		})
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual([])
	})

	test('POST /api/customAvatarItems/v1/bulk is auth-gated', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/customAvatarItems/v1/bulk`, {
			method: 'POST',
		})
		expect(res.status).toBe(401)
	})

	test('POST /api/customAvatarItems/GetCustomAvatarItemCurrentSavesForLegacyAvatarItems returns an empty map', async () => {
		const res = await exports.default.fetch(
			`${ORIGIN}/api/customAvatarItems/GetCustomAvatarItemCurrentSavesForLegacyAvatarItems`,
			{
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ AvatarItemIds: [1, 2, 3] }),
			}
		)
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ customAvatarItemSavesByAvatarItemDesc: {} })
	})

})
