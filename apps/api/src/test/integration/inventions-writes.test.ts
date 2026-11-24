import { env } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { grantInvention } from '@repo/domain'
import '../../api.app'
import type {
	InventionSaveResult,
	InventionSaveV9Result,
	SavedInvention,
} from '../../inventions-db'
import { beforeAll, describe, expect, test } from 'vitest'
import { ORIGIN, bearer, setupSchema } from './support/harness'

beforeAll(setupSchema)

describe('public endpoints: invention saves, edits, publish and delete', () => {
	test('GET /api/inventions/v2/mine 401s without a bearer token', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/mine`)
		expect(res.status).toBe(401)
	})

	test('GET /api/inventions/v2/mine returns [] for a player with none', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/mine`, {
			headers: await bearer('7777'),
		})
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual([])
	})

	test('GET /api/inventions/v2/mine serves a v3-published invention as public', async () => {
		const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v6/save`, {
			method: 'POST',
			headers: { ...(await bearer('5149')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Published the old way', inventionDataFilename: 'a.inv' }),
		})
		const { Invention } = (await save.json()) as InventionSaveResult
		await exports.default.fetch(
			`${ORIGIN}/api/inventions/v3/publish?inventionId=${Invention.InventionId}`,
			{ headers: await bearer('5149') }
		)

		// `v3/publish` names no accessibility, so the record keeps the 0 a save mints. The
		// 2025 client has no `IsPublished` to read, only `Accessibility` — 0 is Private.
		const mine = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/mine`, {
			headers: await bearer('5149'),
		})
		expect((await mine.json()) as SavedInvention[]).toMatchObject([
			{ InventionId: Invention.InventionId, IsPublished: true, Accessibility: 1 },
		])

		// Published, so it would otherwise turn up in the feeds the later tests count.
		await exports.default.fetch(`${ORIGIN}/api/inventions/v2/delete`, {
			method: 'POST',
			headers: { ...(await bearer('5149')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: Invention.InventionId }),
		})
	})

	test('POST /api/inventions/v6/save persists the invention and lists it in mine', async () => {
		const body = {
			name: '071126 13:10:50',
			description: 'No description yet',
			imageName: '2026-07-11/0ff3d5f9-e544-422d-84a0-dec46195a82b.jpg',
			instantiationCost: 103,
			lightsCost: 0,
			chipsCost: 0,
			cloudVariablesCost: 0,
			aiCost: 0,
			creationRoomId: 73,
			inventionDataFilename: '2026-07-11/cc15a7fa-2e81-4da0-b8f1-2a4dcd8ae1a3',
			referencedInventions: [],
			creatorAccountRole: 255,
		}
		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v6/save`, {
			method: 'POST',
			headers: { ...(await bearer('5150')), 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		})
		expect(res.status).toBe(200)
		// Save answers with the `{ Status, Invention, InventionVersion }` envelope —
		// the version sits alongside the invention, not only nested inside it.
		const result = (await res.json()) as InventionSaveResult
		expect(result.Status).toBe(0)
		const saved = result.Invention
		expect(saved.InventionId).toBeGreaterThan(0)
		expect(saved.CreatorPlayerId).toBe(5150)
		expect(saved.Name).toBe(body.name)
		expect(saved.Description).toBe(body.description)
		expect(saved.ImageName).toBe(body.imageName)
		// Costs + the data blob live on the version. The blob name always carries the
		// `.inv` extension the client expects, whether or not the client sent it.
		expect(result.InventionVersion).toMatchObject({
			InventionId: saved.InventionId,
			VersionNumber: 1,
			InstantiationCost: 103,
			LightsCost: 0,
			BlobName: `${body.inventionDataFilename}.inv`,
		})
		expect(saved.CurrentVersion.BlobName).toBe(`${body.inventionDataFilename}.inv`)

		// An extension the client already supplied isn't doubled up.
		const withExt = await exports.default.fetch(`${ORIGIN}/api/inventions/v6/save`, {
			method: 'POST',
			headers: { ...(await bearer('5150')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Already Suffixed', inventionDataFilename: '2026-07-12/x.inv' }),
		})
		expect(((await withExt.json()) as InventionSaveResult).InventionVersion.BlobName).toBe(
			'2026-07-12/x.inv'
		)
		expect(saved.CreationRoomId).toBe(73)
		// The creator gets Unlimited (the client's creatorAccountRole is a room role, not
		// an invention permission, so it's ignored); everyone else starts at UseOnly.
		expect(saved.CreatorPermission).toBe(100)
		expect(saved.GeneralPermission).toBe(20)
		expect(saved.AllowTrial).toBe(true)
		// Freshly saved → private/unpublished until the player publishes it.
		expect(saved.IsPublished).toBe(false)
		expect(saved.FirstPublishedAt).toBeNull()
		expect(typeof saved.CreatedAt).toBe('string')

		const mine = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/mine`, {
			headers: await bearer('5150'),
		})
		expect(mine.status).toBe(200)
		const list = (await mine.json()) as SavedInvention[]
		expect(list.map((i) => i.InventionId)).toContain(saved.InventionId)
		// The 2025 client decodes this list into its flat `RRInvention`, so every key of
		// that DTO is present even on a v6 record that stores none of them — and the keys
		// the older client reads are still there beside them.
		expect(list.find((i) => i.InventionId === saved.InventionId)).toMatchObject({
			UgcVersion: 1,
			LatestVersionNumber: 1,
			ForceCannotPublish: false,
			IsRecRoomApproved: false,
			DisplayMetadataJson: null,
			Accessibility: 0,
			IsPublished: false,
			CurrentVersion: { VersionNumber: 1 },
		})

		// The saved invention is fetchable by id via the v1 lookup.
		const one = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1?inventionId=${saved.InventionId}`
		)
		expect(one.status).toBe(200)
		expect((await one.json()) as SavedInvention).toMatchObject({ InventionId: saved.InventionId })
	})

	test('POST /api/inventions/v9/save answers the enveloped result the client reads', async () => {
		const body = {
			name: '082926 13:42:46',
			description: 'No description yet',
			imageName: 'invention/2026-08-29/52c1e282-76f5-4974-975f-d85060884085.jpg',
			hasBetaContent: false,
			instantiationCost: 101,
			lightsCost: 0,
			chipsCost: 0,
			cloudVariablesCost: 0,
			aiCost: 0,
			ugcVersion: 1,
			creationRoomId: 398,
			inventionDataFilename: '2026-08-29/cb608051-f38b-4ef2-aa8a-a26eb0195b2b.inv',
			referencedInventions: [],
			referencedUnityAssetIds: [],
			creatorAccountRole: 255,
			convertedFromInventionId: null,
			displayMetadataJson: '{"0":0,"99":0}',
			longDescription: '',
			tagsRequest: { AutoTags: ['small'], CustomTags: null },
		}
		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v9/save`, {
			method: 'POST',
			headers: { ...(await bearer('5151')), 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		})
		expect(res.status).toBe(200)

		// v9 is ENVELOPED where v6 is bare. The client checks Success and then reads
		// Value.Invention.InventionId — unguarded, so a true Success with a null Value is
		// the one shape that takes it down.
		const result = (await res.json()) as InventionSaveV9Result
		expect(result.Success).toBe(true)
		expect(result.Error).toBeNull()
		expect(result.error_id).toBeNull()
		const value = result.Value
		if (value === null) throw new Error('Value must not be null on a successful save')
		expect(value.Status).toBe(0)
		expect(Object.keys(value).sort()).toEqual([
			'Invention',
			'InventionVersion',
			'Status',
			'TagsResponse',
		])

		const saved = value.Invention
		expect(saved.InventionId).toBeGreaterThan(0)
		expect(saved.CreatorPlayerId).toBe(5151)
		expect(saved.Name).toBe(body.name)
		expect(saved.CreationRoomId).toBe(398)
		expect(saved.DisplayMetadataJson).toBe('{"0":0,"99":0}')
		// UgcVersion is an INVENTION field here, next to the version numbers — not a
		// version one, where its twin HasBetaContent lives.
		expect(saved.UgcVersion).toBe(1)
		expect(saved.CurrentVersionNumber).toBe(1)
		expect(saved.LatestVersionNumber).toBe(1)
		// The v9 RRInvention has no nested version, no Referenced* and no IsPublished —
		// the client reads publication from FirstPublishedAt.
		expect(saved).not.toHaveProperty('CurrentVersion')
		expect(saved).not.toHaveProperty('ReferencedInventions')
		expect(saved).not.toHaveProperty('IsPublished')
		expect(saved.FirstPublishedAt).toBeNull()

		// Costs, the blob and the beta flag ride on the version beside it. No AICost: the
		// request sends one and this DTO has nowhere to put it.
		expect(value.InventionVersion).toMatchObject({
			InventionId: saved.InventionId,
			VersionNumber: 1,
			InstantiationCost: 101,
			HasBetaContent: false,
			BlobName: body.inventionDataFilename,
			UgcAccessibility: null,
			ReferencedInventions: [],
			ReferencedUnityAssetIds: [],
		})
		expect(value.InventionVersion).not.toHaveProperty('AICost')

		// The tagsRequest is applied as `v1/settags` would have applied it, and answered
		// the way settags answers: a result code and the bare tag NAMES.
		expect(value.TagsResponse).toEqual({ Result: 0, Tags: ['small'] })
		const details = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1/details?inventionId=${saved.InventionId}`
		)
		expect(await details.json()).toEqual({ Tags: [{ Tag: 'small', Type: 2 }] })

		// Stored once, read by every version: the older lookup still serves the record it
		// always did, nested CurrentVersion and all.
		const one = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1?inventionId=${saved.InventionId}`
		)
		expect((await one.json()) as SavedInvention).toMatchObject({
			InventionId: saved.InventionId,
			IsPublished: false,
			CurrentVersion: { BlobName: body.inventionDataFilename },
		})
	})

	test('POST /api/inventions/v9/save leaves the v9-only keys off the stored record', async () => {
		// The same body a v6 client sends, posted at v9: nothing is back-filled, so the
		// record is the one v6 has always stored. The response still carries the full v9
		// projection — those fields have defaults there, not absences.
		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v9/save`, {
			method: 'POST',
			headers: { ...(await bearer('5152')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Bare Save', inventionDataFilename: 'bare.inv' }),
		})
		expect(res.status).toBe(200)
		const value = ((await res.json()) as InventionSaveV9Result).Value
		if (value === null) throw new Error('Value must not be null on a successful save')
		expect(value.Invention.UgcVersion).toBe(1)
		expect(value.Invention.DisplayMetadataJson).toBeNull()
		// A save always mints a version; the key is nullable only because econ's
		// `v3/buyInvention` answers in this same envelope and a buy mints none.
		expect(value.InventionVersion).not.toBeNull()
		expect(value.InventionVersion?.HasBetaContent).toBe(false)
		expect(value.TagsResponse).toEqual({ Result: 0, Tags: [] })

		const one = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1?inventionId=${value.Invention.InventionId}`
		)
		const stored = (await one.json()) as SavedInvention
		expect(stored).not.toHaveProperty('Tags')
		expect(stored).not.toHaveProperty('UgcVersion')
		expect(stored).not.toHaveProperty('ReferencedUnityAssetIds')
		expect(stored.CurrentVersion).not.toHaveProperty('HasBetaContent')
	})

	test('POST /api/inventions/v9/save refuses through the envelope, never a bare error', async () => {
		// A refusal the client can show is Success:false with a null Value — the branch
		// that reads Error and nothing else. A bare `{ error }` body would deserialize to
		// a null envelope and take the client down instead of failing the save.
		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v9/save`, {
			method: 'POST',
			headers: { ...(await bearer('5153')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'No Blob' }),
		})
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({
			Value: null,
			Success: false,
			Error: 'inventionDataFilename is required',
			error_id: null,
		})

		// Even the 401 answers the envelope: an empty body is a null envelope to the
		// client, which is the crash, not a refusal.
		const anon = await exports.default.fetch(`${ORIGIN}/api/inventions/v9/save`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Anon', inventionDataFilename: 'anon.inv' }),
		})
		expect(anon.status).toBe(401)
		expect((await anon.json()) as InventionSaveV9Result).toMatchObject({
			Value: null,
			Success: false,
		})
	})

	test('POST /api/inventions/v9/save keeps the save when a tag breaks the tag rule', async () => {
		// The reply carries a tag result of its own, so the two outcomes are separate: a
		// hyphen in a tag must not cost the player the build they just saved.
		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v9/save`, {
			method: 'POST',
			headers: { ...(await bearer('5154')), 'Content-Type': 'application/json' },
			body: JSON.stringify({
				name: 'Tagged Badly',
				inventionDataFilename: 'tagged-badly.inv',
				tagsRequest: { AutoTags: ['small'], CustomTags: ['bad-tag'] },
			}),
		})
		expect(res.status).toBe(200)
		const result = (await res.json()) as InventionSaveV9Result
		expect(result.Success).toBe(true)
		const value = result.Value
		if (value === null) throw new Error('a refused tag must not refuse the save')
		expect(value.Invention.InventionId).toBeGreaterThan(0)

		// Non-zero result, and the whole list dropped rather than the offending tag alone —
		// the creator re-submits it through `v1/settags` and sees what took.
		expect(value.TagsResponse).toEqual({ Result: 1, Tags: [] })
		const details = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1/details?inventionId=${value.Invention.InventionId}`
		)
		expect(await details.json()).toEqual({ Tags: [] })

		// The invention is on the creator's shelf regardless.
		const mine = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/mine`, {
			headers: await bearer('5154'),
		})
		expect(((await mine.json()) as SavedInvention[]).map((i) => i.InventionId)).toEqual([
			value.Invention.InventionId,
		])
	})

	test('PUT /api/inventions/v2/metadata edits only the fields that aren’t null', async () => {
		const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v9/save`, {
			method: 'POST',
			headers: { ...(await bearer('5160')), 'Content-Type': 'application/json' },
			body: JSON.stringify({
				name: 'Before Edit',
				description: 'the original description',
				imageName: 'invention/before.jpg',
				inventionDataFilename: 'before-edit.inv',
				longDescription: 'the original blurb',
				tagsRequest: { AutoTags: ['small'], CustomTags: null },
			}),
		})
		const inventionId = ((await save.json()) as InventionSaveV9Result).Value?.Invention.InventionId
		expect(inventionId).toBeGreaterThan(0)

		// The client sends the whole shape every time and marks what it isn't touching as
		// null — so a null Name must not blank the name.
		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/metadata`, {
			method: 'PUT',
			headers: { ...(await bearer('5160')), 'Content-Type': 'application/json' },
			body: JSON.stringify({
				InventionId: inventionId,
				Name: null,
				Description: 'devin test No description yet',
				LongDescription: null,
				ImageName: null,
				TagsRequest: null,
			}),
		})
		expect(res.status).toBe(200)
		const result = (await res.json()) as InventionSaveV9Result
		expect(result.Success).toBe(true)
		const value = result.Value
		if (value === null) throw new Error('Value must not be null on a successful edit')

		// The edit answers the UPDATED invention — the client re-renders the detail page
		// from it — in the same envelope the save answers.
		expect(value.Invention.Description).toBe('devin test No description yet')
		expect(value.Invention.Name).toBe('Before Edit')
		expect(value.Invention.ImageName).toBe('invention/before.jpg')
		expect(value.Invention.InventionId).toBe(inventionId)
		// A null TagsRequest leaves the stored tags alone, and they are still reported: the
		// list is what the invention HAS, not what this call changed.
		expect(value.TagsResponse).toEqual({ Result: 0, Tags: ['small'] })

		// And it stuck — including the long description, which the v9 Invention DTO has no
		// key for but the record keeps.
		const one = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1?inventionId=${inventionId}`
		)
		expect((await one.json()) as SavedInvention).toMatchObject({
			Name: 'Before Edit',
			Description: 'devin test No description yet',
			LongDescription: 'the original blurb',
			Tags: [{ Tag: 'small', Type: 2 }],
		})
	})

	test('PUT /api/inventions/v2/metadata treats an empty string as a clear, not a null', async () => {
		const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v9/save`, {
			method: 'POST',
			headers: { ...(await bearer('5161')), 'Content-Type': 'application/json' },
			body: JSON.stringify({
				name: 'Clear Me',
				description: 'to be cleared',
				imageName: 'invention/clear-me.jpg',
				inventionDataFilename: 'clear-me.inv',
				longDescription: 'blurb to be cleared',
			}),
		})
		const inventionId = ((await save.json()) as InventionSaveV9Result).Value?.Invention.InventionId

		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/metadata`, {
			method: 'PUT',
			headers: { ...(await bearer('5161')), 'Content-Type': 'application/json' },
			body: JSON.stringify({
				InventionId: inventionId,
				Name: null,
				Description: '',
				LongDescription: '',
				ImageName: '',
				TagsRequest: { AutoTags: ['large'], CustomTags: ['puzzle'] },
			}),
		})
		const value = ((await res.json()) as InventionSaveV9Result).Value
		if (value === null) throw new Error('Value must not be null on a successful edit')
		expect(value.Invention.Description).toBe('')
		expect(value.Invention.ImageName).toBe('')
		// TagsRequest replaces both lists wholesale, auto first, then custom.
		expect(value.TagsResponse).toEqual({ Result: 0, Tags: ['large', 'puzzle'] })

		// An empty name is not how a name is cleared — nothing can draw a nameless
		// invention, so it fails the same rule a save holds it to and nothing is written.
		const named = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/metadata`, {
			method: 'PUT',
			headers: { ...(await bearer('5161')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: inventionId, Name: '' }),
		})
		expect(named.status).toBe(200)
		expect((await named.json()) as InventionSaveV9Result).toMatchObject({
			Value: null,
			Success: false,
		})
		const one = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1?inventionId=${inventionId}`
		)
		expect(((await one.json()) as SavedInvention).Name).toBe('Clear Me')
	})

	// The permission picker's own call. `Permission` is the `GeneralPermission` ladder
	// number — 40 is EditAndSave — and it decides what OTHER players may do with the
	// invention, up to editing, re-publishing and charging for it.
	test('POST /api/inventions/v2/update sets the permission from the body', async () => {
		const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v9/save`, {
			method: 'POST',
			headers: { ...(await bearer('5170')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Permission Me', inventionDataFilename: 'perm.inv' }),
		})
		const inventionId = ((await save.json()) as InventionSaveV9Result).Value?.Invention.InventionId
		expect(inventionId).toBeGreaterThan(0)

		// The body verbatim as the client posts it.
		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/update`, {
			method: 'POST',
			headers: { ...(await bearer('5170')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: inventionId, Permission: 40 }),
		})
		expect(res.status).toBe(200)
		const result = (await res.json()) as InventionSaveV9Result
		expect(result.Success).toBe(true)
		// The UPDATED invention comes back in the envelope: the client re-renders the detail
		// sheet from `Value.Invention`, so a reply that omitted it would leave the old
		// permission on screen.
		expect(result.Value?.Invention.GeneralPermission).toBe(40)

		// And it stuck.
		const one = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1?inventionId=${inventionId}`
		)
		expect(((await one.json()) as SavedInvention).GeneralPermission).toBe(40)
	})

	// THE gate. `GeneralPermission` is what lets another player edit, re-publish or charge
	// for someone's build, so a write that took the caller's word for the id would let
	// anyone hand themselves rights over any invention in the game. Refused in-band, the
	// way `v2/metadata` refuses — this client cannot parse a bare error body — and, the
	// part that matters, the stored permission must not move.
	test('POST /api/inventions/v2/update is gated to the invention’s creator', async () => {
		const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v9/save`, {
			method: 'POST',
			headers: { ...(await bearer('5171')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Not Yours Either', inventionDataFilename: 'nye.inv' }),
		})
		const inventionId = ((await save.json()) as InventionSaveV9Result).Value?.Invention.InventionId
		const permissionNow = async () => {
			const one = await exports.default.fetch(
				`${ORIGIN}/api/inventions/v1?inventionId=${inventionId}`
			)
			return ((await one.json()) as SavedInvention).GeneralPermission
		}
		const before = await permissionNow()

		// Another player, granting themselves Unlimited (100) over someone else's build.
		const theirs = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/update`, {
			method: 'POST',
			headers: { ...(await bearer('5172')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: inventionId, Permission: 100 }),
		})
		expect(theirs.status).toBe(200)
		expect(await theirs.json()).toEqual({
			Value: null,
			Success: false,
			Error: 'Not your invention',
			error_id: null,
		})
		expect(await permissionNow()).toBe(before)

		// An unknown invention is the same kind of answer.
		const missing = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/update`, {
			method: 'POST',
			headers: { ...(await bearer('5171')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: 987655, Permission: 40 }),
		})
		expect(missing.status).toBe(200)
		expect((await missing.json()) as InventionSaveV9Result).toMatchObject({
			Value: null,
			Error: 'No such invention',
		})

		// A missing token is the one refusal that stays a transport failure — but it still
		// answers the envelope, because an unparseable body crashes the client.
		const anon = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/update`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: inventionId, Permission: 100 }),
		})
		expect(anon.status).toBe(401)
		expect((await anon.json()) as InventionSaveV9Result).toMatchObject({
			Value: null,
			Success: false,
		})
		expect(await permissionNow()).toBe(before)
	})

	// A patch, not a replace — and specifically NOT `v4/publish`'s reading of a null
	// permission, which is UseOnly. Publishing something without naming a permission is a
	// decision; editing it without naming one is not, and defaulting here would silently
	// demote an invention every time the creator renamed it.
	test('POST /api/inventions/v2/update leaves a null permission alone', async () => {
		const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v9/save`, {
			method: 'POST',
			headers: { ...(await bearer('5173')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Keep My Rights', inventionDataFilename: 'keep.inv' }),
		})
		const inventionId = ((await save.json()) as InventionSaveV9Result).Value?.Invention.InventionId

		// Set it to Publish (60) first, so a fallback to UseOnly (20) would be visible.
		await exports.default.fetch(`${ORIGIN}/api/inventions/v2/update`, {
			method: 'POST',
			headers: { ...(await bearer('5173')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: inventionId, Permission: 60 }),
		})

		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/update`, {
			method: 'POST',
			headers: { ...(await bearer('5173')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: inventionId, Permission: null, Name: 'Renamed' }),
		})
		expect(res.status).toBe(200)
		const value = ((await res.json()) as InventionSaveV9Result).Value
		expect(value?.Invention.GeneralPermission).toBe(60)
		expect(value?.Invention.Name).toBe('Renamed')
	})

	// The same parser `v1/update`'s query param goes through, so a build that sends the
	// ladder by NAME lands on the same level as one sending the number.
	test('POST /api/inventions/v2/update accepts a permission named as a string', async () => {
		const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v9/save`, {
			method: 'POST',
			headers: { ...(await bearer('5174')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Named Ladder', inventionDataFilename: 'named.inv' }),
		})
		const inventionId = ((await save.json()) as InventionSaveV9Result).Value?.Invention.InventionId

		for (const [sent, expected] of [
			['EditAndSave', 40],
			['edit_and_save', 40],
			['60', 60],
		] as const) {
			const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/update`, {
				method: 'POST',
				headers: { ...(await bearer('5174')), 'Content-Type': 'application/json' },
				body: JSON.stringify({ InventionId: inventionId, Permission: sent }),
			})
			expect(res.status).toBe(200)
			expect(((await res.json()) as InventionSaveV9Result).Value?.Invention.GeneralPermission).toBe(
				expected
			)
		}
	})

	test('PUT /api/inventions/v2/metadata refuses another creator’s invention in-band', async () => {
		const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v9/save`, {
			method: 'POST',
			headers: { ...(await bearer('5162')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Not Yours', inventionDataFilename: 'not-yours.inv' }),
		})
		const inventionId = ((await save.json()) as InventionSaveV9Result).Value?.Invention.InventionId

		// Someone else's invention and an unknown one are domain answers, not transport
		// ones — the client's own status enum has NotCreator and DoesNotExist members — so
		// they come back 200 in the envelope, where the message reaches a human.
		const theirs = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/metadata`, {
			method: 'PUT',
			headers: { ...(await bearer('5163')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: inventionId, Description: 'hijacked' }),
		})
		expect(theirs.status).toBe(200)
		expect(await theirs.json()).toEqual({
			Value: null,
			Success: false,
			Error: 'Not your invention',
			error_id: null,
		})

		const missing = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/metadata`, {
			method: 'PUT',
			headers: { ...(await bearer('5162')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: 987654, Description: 'nobody' }),
		})
		expect(missing.status).toBe(200)
		expect((await missing.json()) as InventionSaveV9Result).toMatchObject({
			Value: null,
			Error: 'No such invention',
		})

		// A missing token is the one refusal that stays a transport failure — but it still
		// answers the envelope, because an unparseable body crashes the client.
		const anon = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/metadata`, {
			method: 'PUT',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: inventionId, Description: 'anon' }),
		})
		expect(anon.status).toBe(401)
		expect((await anon.json()) as InventionSaveV9Result).toMatchObject({
			Value: null,
			Success: false,
		})

		// Untouched throughout.
		const one = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1?inventionId=${inventionId}`
		)
		expect(((await one.json()) as SavedInvention).Description).toBe('No description yet')
	})

	test('PUT /api/inventions/v2/metadata keeps the edit when a tag breaks the tag rule', async () => {
		const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v9/save`, {
			method: 'POST',
			headers: { ...(await bearer('5164')), 'Content-Type': 'application/json' },
			body: JSON.stringify({
				name: 'Tag Trouble',
				inventionDataFilename: 'tag-trouble.inv',
				tagsRequest: { AutoTags: ['small'], CustomTags: null },
			}),
		})
		const inventionId = ((await save.json()) as InventionSaveV9Result).Value?.Invention.InventionId

		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/metadata`, {
			method: 'PUT',
			headers: { ...(await bearer('5164')), 'Content-Type': 'application/json' },
			body: JSON.stringify({
				InventionId: inventionId,
				Description: 'edited anyway',
				TagsRequest: { AutoTags: ['small'], CustomTags: ['bad-tag'] },
			}),
		})
		const value = ((await res.json()) as InventionSaveV9Result).Value
		if (value === null) throw new Error('a refused tag must not refuse the edit')
		// The metadata edit lands; the tags are what didn't.
		expect(value.Invention.Description).toBe('edited anyway')
		expect(value.TagsResponse).toEqual({ Result: 1, Tags: [] })
		const details = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1/details?inventionId=${inventionId}`
		)
		expect(await details.json()).toEqual({ Tags: [] })
	})

	test('POST /api/inventions/v4/publish publishes with the permission and accessibility sent', async () => {
		const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v9/save`, {
			method: 'POST',
			headers: { ...(await bearer('5170')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Publish Me', inventionDataFilename: 'publish-me.inv' }),
		})
		const saved = ((await save.json()) as InventionSaveV9Result).Value?.Invention
		expect(saved?.FirstPublishedAt).toBeNull()

		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v4/publish`, {
			method: 'POST',
			headers: { ...(await bearer('5170')), 'Content-Type': 'application/json' },
			body: JSON.stringify({
				InventionId: saved?.InventionId,
				Permission: 20,
				Accessibility: 1,
				Price: null,
			}),
		})
		expect(res.status).toBe(200)
		const result = (await res.json()) as InventionSaveV9Result
		expect(result.Success).toBe(true)
		const value = result.Value
		if (value === null) throw new Error('Value must not be null on a successful publish')

		// Publishing narrows what everyone else gets down to what the sheet sent, and dates
		// the invention — the client reads publication from FirstPublishedAt, not a flag.
		expect(value.Invention.GeneralPermission).toBe(20)
		expect(value.Invention.Accessibility).toBe(1)
		expect(typeof value.Invention.FirstPublishedAt).toBe('string')
		expect(value.Invention.Price).toBe(0)

		// And it's findable now: the record the older reads serve says published, and it
		// turns up in search.
		const one = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1?inventionId=${value.Invention.InventionId}`
		)
		expect((await one.json()) as SavedInvention).toMatchObject({ IsPublished: true })
		const found = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/search?value=Publish Me`)
		expect(((await found.json()) as SavedInvention[]).map((i) => i.InventionId)).toContain(
			value.Invention.InventionId
		)

		// Taken back out: the browse tests below assert the exact published catalogue, and
		// a test that publishes something publicly is a test that changes it.
		await env.DB.prepare('DELETE FROM invention WHERE id = ?1')
			.bind(value.Invention.InventionId)
			.run()
	})

	test('POST /api/inventions/v4/publish keeps an unlisted invention out of the store, and v2/unpublish undoes it', async () => {
		const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v9/save`, {
			method: 'POST',
			headers: { ...(await bearer('5171')), 'Content-Type': 'application/json' },
			body: JSON.stringify({
				name: 'Quietly Published',
				inventionDataFilename: 'quietly-published.inv',
				creationRoomId: 4171,
			}),
		})
		const inventionId = ((await save.json()) as InventionSaveV9Result).Value?.Invention.InventionId

		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v4/publish`, {
			method: 'POST',
			headers: { ...(await bearer('5171')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: inventionId, Permission: 20, Accessibility: 2 }),
		})
		const value = ((await res.json()) as InventionSaveV9Result).Value
		expect(value?.Invention.Accessibility).toBe(2)

		// Unlisted is published — on the creator's portfolio and reachable by id — but it is
		// not in the store: search and the feeds leave it out.
		const one = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1?inventionId=${inventionId}`
		)
		expect((await one.json()) as SavedInvention).toMatchObject({
			InventionId: inventionId,
			IsPublished: true,
		})
		const found = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v2/search?value=Quietly Published`
		)
		expect(await found.json()).toEqual([])
		const room = await exports.default.fetch(`${ORIGIN}/api/inventions/v1/room?id=4171`)
		expect(await room.json()).toEqual([])
		const portfolio = async (): Promise<number[]> =>
			(
				(await (
					await exports.default.fetch(`${ORIGIN}/api/inventions/v1/fromcreators?id=5171`)
				).json()) as SavedInvention[]
			).map((i) => i.InventionId)
		expect(await portfolio()).toEqual([inventionId])

		// Unpublishing is creator only, and puts back what a save mints: not published,
		// Accessibility 0 — off the portfolio, still on the creator's own shelf.
		const unpublish = async (who: string): Promise<InventionSaveV9Result> =>
			(await (
				await exports.default.fetch(`${ORIGIN}/api/inventions/v2/unpublish`, {
					method: 'POST',
					headers: { ...(await bearer(who)), 'Content-Type': 'application/json' },
					body: JSON.stringify({ InventionId: inventionId }),
				})
			).json()) as InventionSaveV9Result
		expect((await unpublish('5199')).Success).toBe(false)
		expect(await portfolio()).toEqual([inventionId])

		const undone = await unpublish('5171')
		expect(undone.Success).toBe(true)
		expect(undone.Value?.Invention.Accessibility).toBe(0)
		expect(await portfolio()).toEqual([])
		const stored = (await (
			await exports.default.fetch(`${ORIGIN}/api/inventions/v2/mine`, {
				headers: await bearer('5171'),
			})
		).json()) as SavedInvention[]
		const shelved = stored.find((i) => i.InventionId === inventionId)
		expect(shelved).toMatchObject({ IsPublished: false, Accessibility: 0 })
		expect(shelved?.FirstPublishedAt).not.toBeNull()
	})

	test('POST /api/inventions/v4/publish leaves a price and a first-publish date alone', async () => {
		const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v9/save`, {
			method: 'POST',
			headers: { ...(await bearer('5172')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'For Sale', inventionDataFilename: 'for-sale.inv' }),
		})
		const inventionId = ((await save.json()) as InventionSaveV9Result).Value?.Invention.InventionId

		const publish = async (body: Record<string, unknown>) => {
			const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v4/publish`, {
				method: 'POST',
				headers: {
					...(await bearer('5172', undefined, undefined, true)),
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({ InventionId: inventionId, ...body }),
			})
			const value = ((await res.json()) as InventionSaveV9Result).Value
			if (value === null) throw new Error('Value must not be null on a successful publish')
			return value.Invention
		}

		// A price is a Rec Room Plus perk: without `rn.plus` the publish is refused in-band and
		// nothing is published.
		const unpaid = await exports.default.fetch(`${ORIGIN}/api/inventions/v4/publish`, {
			method: 'POST',
			headers: { ...(await bearer('5172')), 'Content-Type': 'application/json' },
			body: JSON.stringify({
				InventionId: inventionId,
				Permission: 80,
				Accessibility: 1,
				Price: 250,
			}),
		})
		expect(unpaid.status).toBe(200)
		expect(await unpaid.json()).toMatchObject({
			Success: false,
			Value: null,
			Error: 'Rec Room Plus is required to sell an invention',
		})

		const first = await publish({ Permission: 80, Accessibility: 1, Price: 250 })
		expect(first.Price).toBe(250)

		// A republish that says nothing about money must not give away something that was
		// for sale, and must not re-date the first publish.
		const again = await publish({ Permission: 20, Accessibility: 1, Price: null })
		expect(again.Price).toBe(250)
		expect(again.GeneralPermission).toBe(20)
		expect(again.FirstPublishedAt).toBe(first.FirstPublishedAt)

		// A negative price is dropped rather than stored.
		expect((await publish({ Price: -5 })).Price).toBe(250)

		// One over the cap refuses the publish in-band, and the price stands.
		const over = await exports.default.fetch(`${ORIGIN}/api/inventions/v4/publish`, {
			method: 'POST',
			headers: {
				...(await bearer('5172', undefined, undefined, true)),
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ InventionId: inventionId, Price: 1001 }),
		})
		expect(over.status).toBe(200)
		expect(await over.json()).toMatchObject({
			Success: false,
			Value: null,
			Error: 'Price must be <= 1000',
		})
		expect((await publish({ Price: 1000 })).Price).toBe(1000)

		// A republish without Plus that leaves the price alone (null) is not a sale being set.
		const keep = await exports.default.fetch(`${ORIGIN}/api/inventions/v4/publish`, {
			method: 'POST',
			headers: { ...(await bearer('5172')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: inventionId, Permission: 20, Price: null }),
		})
		expect(((await keep.json()) as InventionSaveV9Result).Success).toBe(true)

		// Out of the published catalogue again — see the note in the publish test above.
		await env.DB.prepare('DELETE FROM invention WHERE id = ?1').bind(inventionId).run()
	})

	test('POST /api/inventions/v4/publish refuses another creator’s invention in-band', async () => {
		const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v9/save`, {
			method: 'POST',
			headers: { ...(await bearer('5173')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Theirs Alone', inventionDataFilename: 'theirs-alone.inv' }),
		})
		const inventionId = ((await save.json()) as InventionSaveV9Result).Value?.Invention.InventionId

		const theirs = await exports.default.fetch(`${ORIGIN}/api/inventions/v4/publish`, {
			method: 'POST',
			headers: { ...(await bearer('5174')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: inventionId, Permission: 20, Accessibility: 1 }),
		})
		expect(theirs.status).toBe(200)
		expect(await theirs.json()).toEqual({
			Value: null,
			Success: false,
			Error: 'Not your invention',
			error_id: null,
		})

		const anon = await exports.default.fetch(`${ORIGIN}/api/inventions/v4/publish`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: inventionId, Permission: 20, Accessibility: 1 }),
		})
		expect(anon.status).toBe(401)
		expect((await anon.json()) as InventionSaveV9Result).toMatchObject({ Value: null })

		// Still unpublished throughout.
		const one = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1?inventionId=${inventionId}`
		)
		expect((await one.json()) as SavedInvention).toMatchObject({
			IsPublished: false,
			FirstPublishedAt: null,
		})
	})

	test('POST /api/inventions/v2/delete removes the creator’s invention', async () => {
		const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v9/save`, {
			method: 'POST',
			headers: { ...(await bearer('5180')), 'Content-Type': 'application/json' },
			body: JSON.stringify({
				name: 'Delete Me',
				inventionDataFilename: 'delete-me.inv',
				tagsRequest: { AutoTags: ['small'], CustomTags: null },
			}),
		})
		const inventionId = ((await save.json()) as InventionSaveV9Result).Value?.Invention.InventionId
		expect(inventionId).toBeGreaterThan(0)

		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/delete`, {
			method: 'POST',
			headers: { ...(await bearer('5180')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: inventionId }),
		})
		expect(res.status).toBe(200)
		// `Value` is null even on success — there is no invention left to redraw from.
		expect(await res.json()).toEqual({ Value: null, Success: true, Error: null, error_id: null })

		// Gone from the read and from the creator's shelf.
		const one = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1?inventionId=${inventionId}`
		)
		expect(one.status).toBe(404)
		const mine = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/mine`, {
			headers: await bearer('5180'),
		})
		expect(((await mine.json()) as SavedInvention[]).map((i) => i.InventionId)).not.toContain(
			inventionId
		)

		// And the row itself, tags and all, rather than a hidden record still taking the id.
		const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM invention WHERE id = ?1')
			.bind(inventionId)
			.first<{ n: number }>()
		expect(row?.n).toBe(0)

		// Deleting it twice is a refusal, not a second success: the id resolves to nothing.
		const again = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/delete`, {
			method: 'POST',
			headers: { ...(await bearer('5180')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: inventionId }),
		})
		expect(await again.json()).toEqual({
			Value: null,
			Success: false,
			Error: 'No such invention',
			error_id: null,
		})
	})

	test('POST /api/inventions/v2/delete refuses anyone but the creator, in-band', async () => {
		const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v9/save`, {
			method: 'POST',
			headers: { ...(await bearer('5181')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Not Yours To Bin', inventionDataFilename: 'not-yours.inv' }),
		})
		const inventionId = ((await save.json()) as InventionSaveV9Result).Value?.Invention.InventionId

		// 5182 BOUGHT it — owning a copy is still not the right to delete it.
		await grantInvention(env.DB, 5182, inventionId as number)
		const theirs = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/delete`, {
			method: 'POST',
			headers: { ...(await bearer('5182')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: inventionId }),
		})
		expect(theirs.status).toBe(200)
		expect(await theirs.json()).toEqual({
			Value: null,
			Success: false,
			Error: 'Not your invention',
			error_id: null,
		})

		const missing = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/delete`, {
			method: 'POST',
			headers: { ...(await bearer('5181')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: 987_655 }),
		})
		expect(missing.status).toBe(200)
		expect(await missing.json()).toEqual({
			Value: null,
			Success: false,
			Error: 'No such invention',
			error_id: null,
		})

		// A missing token is the one refusal that stays a transport failure — and it still
		// answers the envelope rather than a bare error body.
		const anon = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/delete`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: inventionId }),
		})
		expect(anon.status).toBe(401)
		expect(await anon.json()).toMatchObject({ Value: null, Success: false })

		// Still there throughout.
		const one = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1?inventionId=${inventionId}`
		)
		expect(one.status).toBe(200)
	})

	test('POST /api/inventions/v2/delete lets staff take down anyone’s invention, audited', async () => {
		const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v9/save`, {
			method: 'POST',
			headers: { ...(await bearer('5191')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Staff Bins This', inventionDataFilename: 'staff-bin.inv' }),
		})
		const inventionId = ((await save.json()) as InventionSaveV9Result).Value?.Invention.InventionId

		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/delete`, {
			method: 'POST',
			headers: { ...(await bearer('5192', ['moderator'])), 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: inventionId }),
		})
		expect(await res.json()).toEqual({ Value: null, Success: true, Error: null, error_id: null })
		const gone = await exports.default.fetch(
			`${ORIGIN}/api/inventions/v1?inventionId=${inventionId}`
		)
		expect(gone.status).toBe(404)

		const audit = await env.DB.prepare(
			"SELECT player_id, data FROM audit_log WHERE action = 'delete_invention' ORDER BY audit_log_id DESC"
		).first<{ player_id: number; data: string }>()
		expect(audit?.player_id).toBe(5192)
		expect(JSON.parse(audit!.data)).toEqual({
			inventionId,
			name: 'Staff Bins This',
			creatorPlayerId: 5191,
		})
	})

	test('POST /api/inventions/v2/delete leaves a buyer’s ownership row behind', async () => {
		const save = await exports.default.fetch(`${ORIGIN}/api/inventions/v9/save`, {
			method: 'POST',
			headers: { ...(await bearer('5183')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: 'Sold Then Binned', inventionDataFilename: 'sold.inv' }),
		})
		const inventionId = ((await save.json()) as InventionSaveV9Result).Value?.Invention
			.InventionId as number
		await grantInvention(env.DB, 5184, inventionId)

		const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/delete`, {
			method: 'POST',
			headers: { ...(await bearer('5183')), 'Content-Type': 'application/json' },
			body: JSON.stringify({ InventionId: inventionId }),
		})
		expect((await res.json()) as { Success: boolean }).toMatchObject({ Success: true })

		// The purchase record is not rewritten by someone else's delete...
		const owned = await env.DB.prepare(
			'SELECT COUNT(*) AS n FROM inventory_invention WHERE invention_id = ?1'
		)
			.bind(inventionId)
			.first<{ n: number }>()
		expect(owned?.n).toBe(1)

		// ...but with no invention row behind it, it drops out of the buyer's shelf anyway.
		const mine = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/mine`, {
			headers: await bearer('5184'),
		})
		expect(((await mine.json()) as SavedInvention[]).map((i) => i.InventionId)).not.toContain(
			inventionId
		)
	})

	test('GET /api/inventions/v2/mine lists bought inventions alongside the caller’s own', async () => {
		// Account 6100 creates one; 6101 buys it (the econ worker's buyInvention writes
		// exactly this row) and also creates one of their own.
		const save = async (sub: string, name: string) => {
			const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v6/save`, {
				method: 'POST',
				headers: { ...(await bearer(sub)), 'Content-Type': 'application/json' },
				body: JSON.stringify({ name, inventionDataFilename: `${name}.inv` }),
			})
			expect(res.status).toBe(200)
			return ((await res.json()) as InventionSaveResult).Invention
		}
		const mine = async (sub: string) => {
			const res = await exports.default.fetch(`${ORIGIN}/api/inventions/v2/mine`, {
				headers: await bearer(sub),
			})
			expect(res.status).toBe(200)
			return (await res.json()) as SavedInvention[]
		}

		const bought = await save('6100', 'bought-invention')
		const own = await save('6101', 'own-invention')
		await grantInvention(env.DB, 6101, bought.InventionId)

		// Newest first, whichever set it came from: 6101 saved theirs after buying.
		const list = await mine('6101')
		expect(list.map((i) => i.InventionId)).toEqual([own.InventionId, bought.InventionId])
		// A bought invention is still the creator's — it is listed, not re-attributed.
		expect(list.find((i) => i.InventionId === bought.InventionId)?.CreatorPlayerId).toBe(6100)
		// It is unpublished (a fresh save is), and stays on the buyer's shelf regardless.
		expect(list.find((i) => i.InventionId === bought.InventionId)?.IsPublished).toBe(false)

		// The seller's own list is unaffected by the sale.
		expect((await mine('6100')).map((i) => i.InventionId)).toEqual([bought.InventionId])

		// An ownership row pointing at an invention that no longer exists just drops out.
		await grantInvention(env.DB, 6101, 999_888)
		expect((await mine('6101')).map((i) => i.InventionId)).toEqual([
			own.InventionId,
			bought.InventionId,
		])
	})

})
