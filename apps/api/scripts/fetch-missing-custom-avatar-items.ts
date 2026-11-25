/**
 * Recovers the custom avatar items the STOREFRONTS sell but no committed export holds — the
 * "missing outfits" — from the official service, and writes them as an export `cai-load`
 * takes as-is.
 *
 *   RECNET_TOKEN=<bearer> bun apps/api/scripts/fetch-missing-custom-avatar-items.ts \
 *     [--out apps/econ/static/db/cai-missing.json] [--ids <id,id,…>] [--from-file <dump.json>]
 *     [--api https://api.rec.net] [--dry-run]
 *
 * Then load it, without a migration and without a deploy:
 *
 *   bun packages/tools/src/bin/runx.cmd.ts admin cai-load --file apps/econ/static/db/cai-missing.json --remote
 *
 * ## The requests
 *
 * The ids are resolved by the batch read the client itself posts, `POST
 * /api/customAvatarItems/v1/bulk` — repeated `customAvatarItemIds` fields, on the query string
 * and in a form body so either encoding is accepted, at most 100 ids a call:
 *
 *   curl -X POST "$API/api/customAvatarItems/v1/bulk?customAvatarItemIds=<id>&customAvatarItemIds=<id>" \
 *     -H "Authorization: Bearer $RECNET_TOKEN" \
 *     -H 'content-type: application/x-www-form-urlencoded' \
 *     --data-urlencode 'customAvatarItemIds=<id>' --data-urlencode 'customAvatarItemIds=<id>'
 *
 * It answers a BARE ARRAY of the items it resolved, each with its `CurrentSaves`, which is the
 * whole record the export wants. An id it does not resolve is simply absent.
 *
 * An item that comes back without a save falls back to the saves read, keyed by item id (the
 * legacy one is keyed by `AvatarItemDesc` and is not used here):
 *
 *   curl "$API/api/customAvatarItems/GetCustomAvatarItemCurrentSavesForCustomAvatarItemIds/v2?customAvatarItemIds=<id>" \
 *     -H "Authorization: Bearer $RECNET_TOKEN"
 *
 * `--from-file` reads such a dump instead of calling anything, for a capture already in hand
 * (the item array, a `{ Results: [...] }` page, or an export).
 *
 * ## What it refuses, and why
 *
 * A record with NO save, or without an `OutfitType`, is NOT written: it renders as a blank tile
 * in-game and, once in the table, is a purchasable item that shows nothing — strictly worse than
 * the 404 the client gets today. Those ids are printed instead, and the run says so.
 *
 * The export's `Price` and `Name` come with the record (the official store prices it), but a
 * `Price` of 0 on an item the storefronts list is filled from that listing's base token price,
 * the same rule `price-custom-avatar-items.ts` applies — otherwise the item would be free. The
 * listing's `FriendlyName` replaces the machine name the export often carries.
 */

import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { readCustomAvatarItemExport } from '../src/custom-avatar-items-load'

/** The exports `cai-load` reads by default; an id they hold is not missing. */
const COMMITTED_EXPORTS = [
	'apps/econ/static/db/2025-1-cai.json',
	'apps/econ/static/db/studio87-extras.json',
]

/** The store pages — every one of them is served in game, so every one is a source of ids. */
const STOREFRONTS_DIR = 'apps/econ/static/storefronts'

/** The most ids one `customAvatarItems/v1/bulk` call resolves. */
const BULK_BATCH = 100

const DEFAULT_OUT = 'apps/econ/static/db/cai-missing.json'

/** Token currency, the base price a listing sells an item for. */
const TOKENS = 2

type Record_ = Record<string, unknown>

interface StoreItem {
	GiftDrop?: {
		FriendlyName?: string | null
		CustomAvatarItemId?: string | null
		AvatarItemInfo?: { DownloadableAvatarItemId?: string | null } | null
	} | null
	Prices?: Array<{ CurrencyType?: number; Price?: number }> | null
}

/** The repo root, from this file's own location — no dependency on the cwd or on Bun. */
const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url).href)

const arg = (name: string): string | undefined => {
	const i = process.argv.indexOf(`--${name}`)
	if (i === -1) return undefined
	const value = process.argv[i + 1]
	return value && !value.startsWith('--') ? value : undefined
}
const flag = (name: string): boolean => process.argv.includes(`--${name}`)

const out = arg('out') ?? DEFAULT_OUT
const api = (arg('api') ?? 'https://api.rec.net').replace(/\/+$/, '')
const dryRun = flag('dry-run')
const printRequest = flag('print-request')

/**
 * The requests the run would make, as `curl` lines, for a capture taken by hand. The token is
 * left as `$RECNET_TOKEN` so a printed command can be pasted without carrying a secret.
 */
function printRequests(ids: string[]): void {
	for (let i = 0; i < ids.length; i += BULK_BATCH) {
		const batch = ids.slice(i, i + BULK_BATCH)
		console.log('\n# items')
		console.log(
			[
				`curl -sS -X POST '${api}/api/customAvatarItems/v1/bulk?${batch
					.map((id) => `customAvatarItemIds=${id}`)
					.join('&')}'`,
				`  -H "Authorization: Bearer $RECNET_TOKEN"`,
				`  -H 'content-type: application/x-www-form-urlencoded'`,
				`  -H 'accept: application/json'`,
				...batch.map((id) => `  --data-urlencode 'customAvatarItemIds=${id}'`),
			].join(' \\\n')
		)
	}
	console.log('\n# saves, for an item the bulk answer carries without one')
	console.log(
		[
			`curl -sS '${api}/api/customAvatarItems/GetCustomAvatarItemCurrentSavesForCustomAvatarItemIds/v2?customAvatarItemIds=<id>'`,
			`  -H "Authorization: Bearer $RECNET_TOKEN"`,
			`  -H 'accept: application/json'`,
		].join(' \\\n')
	)
	console.log('\n# then: --from-file <the bulk answer>, or run again without --print-request')
}

/** Every `CustomAvatarItemId` a store page sells, with the listing that sells it. */
function storefrontItems(): Map<string, StoreItem> {
	const listed = new Map<string, StoreItem>()
	for (const file of readdirSync(join(REPO_ROOT, STOREFRONTS_DIR)).sort()) {
		if (!file.endsWith('.json')) continue
		let page: { StoreItems?: unknown }
		try {
			page = JSON.parse(readFileSync(join(REPO_ROOT, STOREFRONTS_DIR, file), 'utf8'))
		} catch {
			continue
		}
		if (!Array.isArray(page.StoreItems)) continue
		for (const item of page.StoreItems as StoreItem[]) {
			const drop = item?.GiftDrop
			const id = drop?.CustomAvatarItemId ?? drop?.AvatarItemInfo?.DownloadableAvatarItemId
			if (typeof id === 'string' && id !== '' && !listed.has(id)) listed.set(id, item)
		}
	}
	return listed
}

/** The ids the committed exports already hold. */
function exportedIds(): Set<string> {
	const ids = new Set<string>()
	for (const file of COMMITTED_EXPORTS) {
		try {
			const text = readFileSync(join(REPO_ROOT, file), 'utf8').replace(/^﻿/, '')
			for (const record of readCustomAvatarItemExport(JSON.parse(text) as unknown)) {
				ids.add(record.CustomAvatarItemId.toLowerCase())
			}
		} catch {
			// An export that cannot be read is the loader's problem, not this script's.
		}
	}
	return ids
}

/** The records of whatever a dump holds: an array, a `{ Results }` page, or one record. */
function dumpRecords(parsed: unknown): Record_[] {
	if (Array.isArray(parsed)) return parsed as Record_[]
	if (parsed && typeof parsed === 'object') {
		const results = (parsed as { Results?: unknown }).Results
		if (Array.isArray(results)) return results as Record_[]
		if ('CustomAvatarItemId' in (parsed as Record_)) return [parsed as Record_]
	}
	throw new Error('the dump holds no custom avatar item records')
}

function authHeaders(): Record<string, string> {
	const token = process.env.RECNET_TOKEN
	if (!token) {
		throw new Error(
			'RECNET_TOKEN is not set — the bulk read is authenticated. Pass the bearer token of a ' +
				'signed-in account in the environment (never on the command line, where it lands in history).'
		)
	}
	return { authorization: `Bearer ${token}` }
}

/** `POST /api/customAvatarItems/v1/bulk` — the batch read the game client itself makes. */
async function bulk(ids: string[]): Promise<Record_[]> {
	const url = new URL(`${api}/api/customAvatarItems/v1/bulk`)
	const body = new URLSearchParams()
	for (const id of ids) {
		url.searchParams.append('customAvatarItemIds', id)
		body.append('customAvatarItemIds', id)
	}
	const res = await fetch(url, {
		method: 'POST',
		headers: {
			...authHeaders(),
			'content-type': 'application/x-www-form-urlencoded',
			accept: 'application/json',
		},
		body,
	})
	if (!res.ok) throw new Error(`bulk: HTTP ${res.status} ${await res.text()}`.trim())
	const parsed = (await res.json()) as unknown
	return Array.isArray(parsed) ? (parsed as Record_[]) : dumpRecords(parsed)
}

/**
 * The saves read, when the bulk answer carried none for an item. Tolerant of the shapes the
 * service has served: an array of saves, a `{ Results }` page, or a map keyed by item id.
 */
async function saves(itemId: string): Promise<Record_[]> {
	for (const version of ['v2', '']) {
		const path = `/api/customAvatarItems/GetCustomAvatarItemCurrentSavesForCustomAvatarItemIds${version === '' ? '' : `/${version}`}`
		const url = new URL(`${api}${path}`)
		url.searchParams.append('customAvatarItemIds', itemId)
		const res = await fetch(url, { headers: { ...authHeaders(), accept: 'application/json' } })
		if (!res.ok) continue
		const parsed = (await res.json()) as unknown
		const saves = savesOf(parsed, itemId)
		if (saves.length > 0) return saves
	}
	return []
}

/** Pull this item's saves out of whatever the saves read answered. */
function savesOf(parsed: unknown, itemId: string): Record_[] {
	const looksLikeSave = (v: unknown): v is Record_ =>
		!!v && typeof v === 'object' && 'CustomAvatarItemSaveId' in (v as Record_)
	if (Array.isArray(parsed)) return parsed.filter(looksLikeSave)
	if (parsed && typeof parsed === 'object') {
		const map = parsed as Record<string, unknown>
		const results = map.Results
		if (Array.isArray(results)) return results.filter(looksLikeSave)
		const byId = map[itemId]
		if (Array.isArray(byId)) return byId.filter(looksLikeSave)
		if (looksLikeSave(byId)) return [byId]
		const values = Object.values(map).filter(Array.isArray).flat() as unknown[]
		return values.filter(looksLikeSave)
	}
	return []
}

/** The base token price a listing sells for, ignoring a sale. */
function listingPrice(item: StoreItem | undefined): number | null {
	for (const price of item?.Prices ?? []) {
		if (price?.CurrencyType === TOKENS && typeof price.Price === 'number' && price.Price > 0) {
			return price.Price
		}
	}
	return null
}

async function main(): Promise<void> {
	const listed = storefrontItems()
	const held = exportedIds()

	// `--ids` overrides the computed set: a retry of a partial run, or a spot check. An
	// explicitly named id is fetched even when an export already holds it — the caller asked.
	const explicit = arg('ids')
		?.split(',')
		.map((id) => id.trim())
		.filter(Boolean)
	const wanted = explicit ?? [...listed.keys()].filter((id) => !held.has(id.toLowerCase()))

	console.log(
		explicit
			? `${explicit.length} id(s) named explicitly`
			: `${listed.size} custom item(s) sold across the store pages, ${held.size} already in ` +
					`the exports → ${wanted.length} to recover`
	)
	if (wanted.length === 0) {
		console.log('nothing missing: no export written')
		return
	}
	if (printRequest) {
		printRequests(wanted)
		return
	}

	const fromFile = arg('from-file')
	let records: Record_[]
	if (fromFile) {
		const parsed = JSON.parse(readFileSync(fromFile, 'utf8').replace(/^﻿/, '')) as unknown
		records = dumpRecords(parsed)
		console.log(`${fromFile}: ${records.length} record(s) read`)
	} else {
		records = []
		for (let i = 0; i < wanted.length; i += BULK_BATCH) {
			const batch = wanted.slice(i, i + BULK_BATCH)
			console.log(`bulk ${i + 1}–${i + batch.length} of ${wanted.length}…`)
			records.push(...(await bulk(batch)))
		}
	}

	const byId = new Map(records.map((record) => [String(record.CustomAvatarItemId), record]))
	const missingSaves: string[] = []
	const noSlot: string[] = []
	const absent: string[] = []
	const written: Record_[] = []

	for (const id of wanted) {
		const record = byId.get(id)
		if (!record) {
			absent.push(id)
			continue
		}
		// An item with no save, or no slot, draws nothing in game: refused, and said out loud.
		if (!Array.isArray(record.CurrentSaves) || record.CurrentSaves.length === 0) {
			const fetched = fromFile ? [] : await saves(id)
			if (fetched.length === 0) {
				missingSaves.push(id)
				continue
			}
			record.CurrentSaves = fetched
		}
		if (typeof record.OutfitType !== 'number') {
			noSlot.push(id)
			continue
		}
		const listing = listed.get(id)
		const price = listingPrice(listing)
		if (price !== null && (typeof record.Price !== 'number' || record.Price <= 0)) {
			record.Price = price
		}
		const friendly = listing?.GiftDrop?.FriendlyName
		if (typeof friendly === 'string' && friendly !== '') record.Name = friendly
		written.push(record)
	}

	console.log('')
	console.log(`recovered: ${written.length}/${wanted.length}`)
	for (const record of written) {
		const saves = Array.isArray(record.CurrentSaves) ? record.CurrentSaves.length : 0
		console.log(
			`  ✓ ${record.Name} — slot ${record.OutfitType}, ${record.Price} tokens, ${saves} save(s)`
		)
	}
	if (absent.length > 0) {
		console.log(`\nnot served by the service (${absent.length}): ${absent.join(', ')}`)
	}
	if (missingSaves.length > 0) {
		console.log(
			`\nserved WITHOUT a save, refused (${missingSaves.length}): ${missingSaves.join(', ')}`
		)
	}
	if (noSlot.length > 0) {
		console.log(`\nserved without an OutfitType, refused (${noSlot.length}): ${noSlot.join(', ')}`)
	}
	if (written.length === 0) {
		console.log('\nnothing loadable: no export written')
		return
	}

	// Validated through the loader's own reader before it hits the disk: the same function
	// `cai-load` runs, so a file this script writes is one it accepts.
	const parsed = readCustomAvatarItemExport(written)
	if (dryRun) {
		console.log(`\n--dry-run: ${parsed.length} record(s) validated, nothing written`)
		return
	}
	const target = isAbsolute(out) ? out : join(REPO_ROOT, out)
	writeFileSync(target, JSON.stringify({ Results: parsed }, null, '\t') + '\n')
	console.log(`\nwrote ${parsed.length} record(s) to ${out}`)
	console.log(
		`load them with: bun packages/tools/src/bin/runx.cmd.ts admin cai-load --file ${out} --remote`
	)
}

await main()
