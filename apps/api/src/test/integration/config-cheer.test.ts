import { env } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { addXp, applyLevelUps, GAME_VERSION, LEVEL_REQUIRED_XP, LEVEL_REWARDS, MAX_LEVEL, MessageType, PRESENCE_TTL_SECONDS, SUPPORTED_GAME_VERSIONS } from '@repo/domain'
import '../../api.app'
import { CheerCategory, DAILY_CHEER_CREDIT, getCheerCredit, getReputation, spendCheerCredit } from '../../reputation-db'
import { charadesWordsFor } from '../../routes/gameplay'
import { beforeAll, describe, expect, test } from 'vitest'
import { ORIGIN, bearer, setupSchema } from './support/harness'

beforeAll(setupSchema)

describe('public endpoints: config, reputation and cheers', () => {
	test('GET /api/config/v1/amplitude', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/config/v1/amplitude`)
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({
			AmplitudeKey: '',
			UseRudderStack: false,
			RudderStackKey: '',
			UseStatSig: false,
			StatSigKey: '',
			StatSigEnvironment: 0,
		})
	})

	test('GET /api/config/v1/azurespeech', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/config/v1/azurespeech`)
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({
			Key: 'dce8de5b297747d9b5bddcc7f19e8c5b',
			Region: 'eastus',
			Enabled: false,
		})
	})

	test('GET /api/config/v1/backtrace', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/config/v1/backtrace`)
		expect(res.status).toBe(200)
		const body = (await res.json()) as { ReportBudget: number; VersionRegex: string }
		expect(body).toMatchObject({ ReportBudget: 0, ANRThresholdMs: 0, VersionRegex: '' })
	})

	test('GET /api/versioncheck/v4 reports current for the matching build', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/versioncheck/v4?v=${GAME_VERSION}`)
		expect(await res.json()).toMatchObject({ VersionStatus: 0 })
	})

	test('GET /api/versioncheck/v4 reports current for every supported build', async () => {
		for (const version of SUPPORTED_GAME_VERSIONS) {
			const res = await exports.default.fetch(`${ORIGIN}/api/versioncheck/v4?v=${version}`)
			expect(await res.json(), version).toMatchObject({ VersionStatus: 0 })
		}
	})

	test('GET /api/versioncheck/v4 ignores the point release: every .NN of a supported build is current', async () => {
		// The list holds bare dates; the client reports `YYYYMMDD.NN`, and the `.NN` is a
		// same-day rebuild of the same build. All of these are the beta build.
		for (const version of ['20250718.01', '20250718.2', '20250718', '20250718.99']) {
			const res = await exports.default.fetch(`${ORIGIN}/api/versioncheck/v4?v=${version}`)
			expect(await res.json(), version).toMatchObject({ VersionStatus: 0 })
		}
		// ...and a point release of a build that ISN'T supported is still not.
		const res = await exports.default.fetch(`${ORIGIN}/api/versioncheck/v4?v=19990101.01`)
		expect(await res.json()).toMatchObject({ VersionStatus: 1 })
	})

	test('GET /api/versioncheck/v4 flags a mismatched build', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/versioncheck/v4?v=19990101`)
		expect(await res.json()).toMatchObject({ VersionStatus: 1 })
	})

	test('GET /api/versioncheck/v4 flags a client that sends no build', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/versioncheck/v4`)
		expect(await res.json()).toMatchObject({ VersionStatus: 1 })
	})

	// The list is the operator's SUPPORTED_GAME_VERSIONS var when set, plus every build
	// under rollout (ROLLOUT_GAME_VERSIONS) — the same lists `auth` gates tokens on, so a
	// build told to update here is refused there too.
	test('GET /api/versioncheck/v4 reads the lists from vars', async () => {
		const status = async (version: string) => {
			const res = await exports.default.fetch(`${ORIGIN}/api/versioncheck/v4?v=${version}`)
			return ((await res.json()) as { VersionStatus: number }).VersionStatus
		}
		const originals = {
			SUPPORTED_GAME_VERSIONS: env.SUPPORTED_GAME_VERSIONS,
			ROLLOUT_GAME_VERSIONS: env.ROLLOUT_GAME_VERSIONS,
		}
		try {
			// Forced upgrade: the 2025 build drops out, every point release of it.
			env.SUPPORTED_GAME_VERSIONS = '20230414,20260323'
			expect(await status('20250718.01')).toBe(1)
			expect(await status('20250718')).toBe(1)
			expect(await status(GAME_VERSION)).toBe(0)
			expect(await status('20260323.14')).toBe(0)
			// Alphas not named in the var are gone too: the var replaces the default list.
			expect(await status('20231207')).toBe(1)

			// A build under rollout is current even when the var omits it: who may sign in on
			// it is `auth`'s call, and the version check must not send a supporter to update.
			env.SUPPORTED_GAME_VERSIONS = '20230414'
			expect(await status('20260323.14')).toBe(0)
			env.ROLLOUT_GAME_VERSIONS = 'off'
			expect(await status('20260323.14')).toBe(1)
			env.ROLLOUT_GAME_VERSIONS = '20250718'
			expect(await status('20250718.01')).toBe(0)

			// Entries are builds: a copied point release matches, and `off` empties the list.
			env.ROLLOUT_GAME_VERSIONS = undefined
			env.SUPPORTED_GAME_VERSIONS = '20250718.01'
			expect(await status('20250718.2')).toBe(0)
			expect(await status(GAME_VERSION)).toBe(1)
			env.SUPPORTED_GAME_VERSIONS = 'off'
			env.ROLLOUT_GAME_VERSIONS = 'off'
			for (const version of SUPPORTED_GAME_VERSIONS) expect(await status(version), version).toBe(1)

			// Blank is unset: the default list.
			env.SUPPORTED_GAME_VERSIONS = ''
			env.ROLLOUT_GAME_VERSIONS = ''
			for (const version of SUPPORTED_GAME_VERSIONS) expect(await status(version), version).toBe(0)
		} finally {
			env.SUPPORTED_GAME_VERSIONS = originals.SUPPORTED_GAME_VERSIONS
			env.ROLLOUT_GAME_VERSIONS = originals.ROLLOUT_GAME_VERSIONS
		}
	})

	// Two catalogs, picked off the token's `rn.ver`: a build newer than GAME_VERSION gets
	// the 2025 one. `Avatars.AdvancedFaceCustomizationEnabled` is a key only that catalog
	// has, so its presence identifies which body was served.
	const gameConfigKeys = async (version?: string) => {
		const res = await exports.default.fetch(`${ORIGIN}/api/gameconfigs/v1/all`, {
			headers: version === undefined ? {} : await bearer('42', undefined, version),
		})
		expect(res.status).toBe(200)
		return new Set(((await res.json()) as Array<{ Key: string }>).map((e) => e.Key))
	}
	const KEY_2025_ONLY = 'Avatars.AdvancedFaceCustomizationEnabled'

	test('GET /api/gameconfigs/v1/all serves the 2025 catalog to a newer build', async () => {
		for (const version of ['20250718.01', '20250424.01', '20231207']) {
			expect(await gameConfigKeys(version), version).toContain(KEY_2025_ONLY)
		}
	})

	test('GET /api/gameconfigs/v1/all serves the 2023 catalog to the target build', async () => {
		expect(await gameConfigKeys(GAME_VERSION)).not.toContain(KEY_2025_ONLY)
		// A same-day point release of the target is the target build: compared as a build,
		// not as a string that happens to sort after `20230414`.
		expect(await gameConfigKeys(`${GAME_VERSION}.01`)).not.toContain(KEY_2025_ONLY)
	})

	test('GET /api/gameconfigs/v1/all serves the 2023 catalog to an older build', async () => {
		expect(await gameConfigKeys('20220101')).not.toContain(KEY_2025_ONLY)
	})

	test('GET /api/gameconfigs/v1/all falls back to the 2023 catalog without a token', async () => {
		// No token, and a token with no `rn.ver`: neither is evidence of a newer client, so
		// both get the body this route has always served.
		expect(await gameConfigKeys()).not.toContain(KEY_2025_ONLY)
		const res = await exports.default.fetch(`${ORIGIN}/api/gameconfigs/v1/all`, {
			headers: await bearer('42'),
		})
		expect(((await res.json()) as Array<{ Key: string }>).map((e) => e.Key)).not.toContain(
			KEY_2025_ONLY
		)
	})

	test('GET /api/versioncheck/islandedversions is empty', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/versioncheck/islandedversions`)
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual([])
	})

	test('GET /api/relationships/v2/get returns empty array for a player with none', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/relationships/v2/get`, {
			headers: await bearer('99999'),
		})
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual([])
	})

	test('GET /api/playerReputation/v1/:id echoes the id', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/playerReputation/v1/99`)
		expect(await res.json()).toMatchObject({ AccountId: 99, CheerCredit: 20 })
	})

	test('GET /api/playerReputation/v2/bulk?id= returns a reputation per id', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/playerReputation/v2/bulk?id=1380`)
		expect(res.status).toBe(200)
		// The full reputation shape the client expects, field for field.
		expect(await res.json()).toEqual([
			{
				AccountId: 1380,
				IsCheerful: true,
				Noteriety: 0,
				SelectedCheer: 0,
				CheerCredit: 20,
				CheerGeneral: 0,
				CheerHelpful: 0,
				CheerCreative: 0,
				CheerGreatHost: 0,
				CheerSportsman: 0,
				SubscriberCount: 0,
				SubscribedCount: 0,
			},
		])

		const many = await exports.default.fetch(`${ORIGIN}/api/playerReputation/v2/bulk?id=1&id=2`)
		const reps = (await many.json()) as Array<{ AccountId: number }>
		expect(reps.map((r) => r.AccountId)).toEqual([1, 2])
	})

	// Cheering: `POST /api/PlayerCheer/v1/create`. The giver comes from the token, so these
	// use ids of their own (71xx) rather than the shared 42 — a spent credit is durable
	// state, and the reputation reads above assert all-zero records.
	const cheer = async (fields: Record<string, string>, sub = '7100') =>
		exports.default.fetch(`${ORIGIN}/api/PlayerCheer/v1/create`, {
			method: 'POST',
			headers: {
				...(await bearer(sub)),
				'Content-Type': 'application/x-www-form-urlencoded',
			},
			body: new URLSearchParams(fields),
		})

	const reputationOf = async (id: number) =>
		(await (await exports.default.fetch(`${ORIGIN}/api/playerReputation/v1/${id}`)).json()) as {
			CheerCredit: number
			CheerGeneral: number
			CheerHelpful: number
		}

	test('a cheer counts on the target and spends the giver’s credit', async () => {
		// The body the client posts, verbatim from the live request.
		const res = await cheer({
			PlayerIdTo: '7101',
			CheerCategory: '0',
			RoomId: '112',
			Anonymous: 'False',
		})
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ Success: true, Message: null })

		// The target's counter moved and nothing else did — in particular their OWN credit is
		// untouched, since receiving a cheer doesn't pay for giving one.
		expect(await reputationOf(7101)).toMatchObject({
			CheerGeneral: 1,
			CheerHelpful: 0,
			CheerCredit: DAILY_CHEER_CREDIT,
		})
		// The giver paid, and has no counters of their own.
		expect(await reputationOf(7100)).toMatchObject({
			CheerGeneral: 0,
			CheerCredit: DAILY_CHEER_CREDIT - 1,
		})
	})

	test('each category counts into its own column', async () => {
		for (const category of [
			CheerCategory.General,
			CheerCategory.Helpful,
			CheerCategory.Sportmanship,
			CheerCategory.GreatHost,
			CheerCategory.Creative,
		]) {
			expect(
				(await cheer({ PlayerIdTo: '7102', CheerCategory: String(category) }, '7103')).status
			).toBe(200)
		}
		expect(await getReputation(env.DB, 7102)).toEqual({
			AccountId: 7102,
			IsCheerful: true,
			Noteriety: 0,
			SelectedCheer: 0,
			CheerCredit: DAILY_CHEER_CREDIT,
			CheerGeneral: 1,
			CheerHelpful: 1,
			CheerCreative: 1,
			CheerGreatHost: 1,
			CheerSportsman: 1,
			SubscriberCount: 0,
			SubscribedCount: 0,
		})
	})

	test('a cheer the server can’t count is refused before it costs anything', async () => {
		// Each refusal answers 200 with the reason — the client shows `Message` — and none of
		// them may take a credit off the caller, which is what the closing assertion checks.
		for (const [fields, Message] of [
			[{ PlayerIdTo: '7105' }, 'CheerCategory is not a cheer category'],
			// -1 is the enum's `None`: a real member, but not a counter.
			[{ PlayerIdTo: '7105', CheerCategory: '-1' }, 'CheerCategory is not a cheer category'],
			[{ PlayerIdTo: '7105', CheerCategory: '5' }, 'CheerCategory is not a cheer category'],
			[{ CheerCategory: '0' }, 'PlayerIdTo is required'],
			[{ PlayerIdTo: '7104', CheerCategory: '0' }, 'You cannot cheer yourself'],
		] as Array<[Record<string, string>, string]>) {
			const res = await cheer(fields, '7104')
			expect(res.status).toBe(200)
			expect(await res.json()).toEqual({ Success: false, Message })
		}
		expect(await getCheerCredit(env.DB, 7104)).toBe(DAILY_CHEER_CREDIT)
		expect(await reputationOf(7105)).toMatchObject({ CheerGeneral: 0 })
	})

	test('the cheer frame plays in front of the whole room instance', async () => {
		// Presence is written by the `match` worker; seeded straight into the table here.
		// 7108 (the giver), 7109 (the target) and 7120 (a bystander) share instance 8800;
		// 7121 stands in a different instance and must hear nothing.
		const standIn = async (accountId: number, roomInstanceId: number | null) =>
			env.DB.prepare('INSERT OR REPLACE INTO presence (data) VALUES (?1)')
				.bind(
					JSON.stringify({
						accountId,
						roomInstance: roomInstanceId === null ? null : { roomInstanceId, roomId: 112 },
						statusVisibility: 0,
						deviceClass: 0,
						vrMovementMode: 0,
						platform: 0,
						appVersion: GAME_VERSION,
						expiresAt: Math.floor(Date.now() / 1000) + PRESENCE_TTL_SECONDS,
					})
				)
				.run()

		// The notify DO is stubbed to record every notifyPlayer / notifyPlayersEphemeral call
		// (see vitest.config).
		const cheerHub = () => env.RECFLARE_NOTIFICATIONS_HUB.getByName('global')
		const framesFor = async (anonymous: string) => {
			await cheerHub().fetch('http://do/all', { method: 'DELETE' })
			expect(
				(
					await cheer(
						{ PlayerIdTo: '7109', CheerCategory: '10', RoomId: '112', Anonymous: anonymous },
						'7108'
					)
				).status
			).toBe(200)
			return (await (await cheerHub().fetch('http://do/all')).json()) as Array<{
				playerId?: number
				playerIds?: number[]
				ephemeral?: boolean
				notificationType: string
				data: Record<string, unknown>
			}>
		}

		for (const id of [7108, 7109, 7120]) await standIn(id, 8800)
		await standIn(7121, 8801)

		// A signed cheer. Four sends: the PlayerCheer message that plays the cheer on the
		// target's client, then the ReputationUpdate for the target durably, the rest of their
		// instance ephemerally, and the giver's own credit refresh.
		const all = await framesFor('False')
		expect(all).toHaveLength(4)
		expect(all[0]).toMatchObject({
			playerId: 7109,
			notificationType: 2, // NotificationType.MessageReceived
			data: { FromPlayerId: 7108, ToPlayerId: 7109, Type: MessageType.PlayerCheer, Data: '10' },
		})
		expect(all[0]!.ephemeral).toBeFalsy()
		const signed = all.slice(1)
		expect(signed.every((f) => f.notificationType === 'ReputationUpdate')).toBe(true)

		// `AccountId` is who the frame is ABOUT, not who it goes to — the room hears about
		// 7109. The frame is 7109's RECORD: `SelectedCheer` is their pinned cheer (none), not
		// the category just given, and `IsCheerful` is the profile flag — the message above
		// is what plays the cheer.
		const played = {
			AccountId: 7109,
			IsCheerful: true,
			SelectedCheer: 0,
			CheerHelpful: 1,
		}
		expect(signed[0]).toMatchObject({ playerId: 7109, data: played })
		// The bystander and the giver see it; the target is not in the room list (they got
		// the durable copy), and 7121 is in another instance entirely.
		expect(signed[1]).toMatchObject({ playerIds: [7108, 7120], ephemeral: true, data: played })

		// The giver's second frame is about THEM: their record with the spent credit.
		expect(signed[2]).toMatchObject({
			playerId: 7108,
			data: {
				AccountId: 7108,
				IsCheerful: true,
				SelectedCheer: 0,
				CheerCredit: DAILY_CHEER_CREDIT - 1,
			},
		})

		// An anonymous cheer reaches exactly the same people and moves the same counter —
		// it just doesn't announce who gave it: the message is the anonymous type from
		// sender 0. The reputation frames are the same records as before.
		const allAnonymous = await framesFor('True')
		expect(allAnonymous).toHaveLength(4)
		expect(allAnonymous[0]).toMatchObject({
			playerId: 7109,
			notificationType: 2, // NotificationType.MessageReceived
			data: {
				FromPlayerId: 0,
				ToPlayerId: 7109,
				Type: MessageType.PlayerCheerAnonymous,
				Data: '10',
			},
		})
		const anonymous = allAnonymous.slice(1)
		expect(anonymous[0]).toMatchObject({
			playerId: 7109,
			data: { AccountId: 7109, IsCheerful: true, SelectedCheer: 0, CheerHelpful: 2 },
		})
		expect(anonymous[1]).toMatchObject({ playerIds: [7108, 7120], data: { IsCheerful: true } })

		// The frame carries only the fields the client's decoder has — no Noteriety or
		// subscriber counts, which live on the profile DTO alone.
		expect(Object.keys(anonymous[0]!.data).sort()).toEqual([
			'AccountId',
			'CheerCreative',
			'CheerCredit',
			'CheerGeneral',
			'CheerGreatHost',
			'CheerHelpful',
			'CheerSportsman',
			'IsCheerful',
			'SelectedCheer',
		])
	})

	test('a cheer with no room instance still reaches the player cheered', async () => {
		// Cheering from a profile screen: the giver has lobby presence (roomInstance null),
		// so there is no audience — but the target's own frame is not the room's to lose.
		await env.DB.prepare('INSERT OR REPLACE INTO presence (data) VALUES (?1)')
			.bind(
				JSON.stringify({
					accountId: 7130,
					roomInstance: null,
					statusVisibility: 0,
					deviceClass: 0,
					vrMovementMode: 0,
					platform: 0,
					appVersion: GAME_VERSION,
					expiresAt: Math.floor(Date.now() / 1000) + PRESENCE_TTL_SECONDS,
				})
			)
			.run()
		const cheerHub = () => env.RECFLARE_NOTIFICATIONS_HUB.getByName('global')
		await cheerHub().fetch('http://do/all', { method: 'DELETE' })

		expect((await cheer({ PlayerIdTo: '7131', CheerCategory: '40' }, '7130')).status).toBe(200)

		const frames = (await (await cheerHub().fetch('http://do/all')).json()) as Array<{
			playerId?: number
			ephemeral?: boolean
			data: Record<string, unknown>
		}>
		// Three sends — the target's cheer message and reputation, then the giver's
		// reputation — all durable and all addressed: nothing was broadcast.
		expect(frames.map((f) => f.playerId)).toEqual([7131, 7131, 7130])
		expect(frames.some((f) => f.ephemeral)).toBe(false)
		expect(frames[0]!.data).toMatchObject({
			ToPlayerId: 7131,
			Type: MessageType.PlayerCheer,
			Data: '40',
		})
		expect(frames[1]!.data).toMatchObject({ AccountId: 7131, CheerCreative: 1 })
	})

	test('SetSelectedCheer pins a cheer to the profile and pushes the record', async () => {
		const pin = async (CheerCategory: string, sub: string) =>
			exports.default.fetch(`${ORIGIN}/api/PlayerCheer/v1/SetSelectedCheer`, {
				method: 'POST',
				headers: { ...(await bearer(sub)), 'Content-Type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams({ CheerCategory }),
			})
		const hub = () => env.RECFLARE_NOTIFICATIONS_HUB.getByName('global')
		await hub().fetch('http://do/all', { method: 'DELETE' })

		// 7140 has never been cheered — pinning still works, creating their row.
		const res = await pin(String(CheerCategory.GreatHost), '7140')
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ Success: true, Message: null })
		expect(await getReputation(env.DB, 7140)).toMatchObject({
			SelectedCheer: CheerCategory.GreatHost,
			IsCheerful: true,
			CheerGreatHost: 0,
		})
		const frames = (await (await hub().fetch('http://do/all')).json()) as Array<{
			playerId?: number
			data: Record<string, unknown>
		}>
		expect(frames).toHaveLength(1)
		expect(frames[0]).toMatchObject({
			playerId: 7140,
			data: { AccountId: 7140, SelectedCheer: CheerCategory.GreatHost },
		})

		// The pin survives a cheer landing on the row, and a cheer's frame carries it.
		expect((await cheer({ PlayerIdTo: '7140', CheerCategory: '0' }, '7141')).status).toBe(200)
		expect(await reputationOf(7140)).toMatchObject({ CheerGeneral: 1 })
		expect(await getReputation(env.DB, 7140)).toMatchObject({
			SelectedCheer: CheerCategory.GreatHost,
		})

		// -1 (`None`) unpins, read back as 0.
		expect(await (await pin('-1', '7140')).json()).toEqual({ Success: true, Message: null })
		expect(await getReputation(env.DB, 7140)).toMatchObject({ SelectedCheer: 0 })
		// A category the picker offers but we hold no counter for pins too, and reads back
		// exactly as sent. Pinning is display: its counter stays 0, and only CHEERING is
		// restricted to the counted categories.
		expect(await (await pin('7', '7140')).json()).toEqual({ Success: true, Message: null })
		expect(await getReputation(env.DB, 7140)).toMatchObject({ SelectedCheer: 7 })
		// The employee badge (9000) is the one gated category: it is staff-only, so a plain
		// player's click is refused and the pin stays where it was.
		expect(await (await pin('9000', '7140')).json()).toEqual({
			Success: false,
			Message: 'Developer access is required for the employee badge',
		})
		expect(await getReputation(env.DB, 7140)).toMatchObject({ SelectedCheer: 7 })
		// Outside the picker's range: refused, and the pin stays where it was.
		expect(await (await pin('100001', '7140')).json()).toEqual({
			Success: false,
			Message: 'CheerCategory is not a cheer category',
		})
		expect(await (await pin('-2', '7140')).json()).toEqual({
			Success: false,
			Message: 'CheerCategory is not a cheer category',
		})
		expect(await getReputation(env.DB, 7140)).toMatchObject({ SelectedCheer: 7 })
		expect(await pin('0', '7140').then((r) => r.status)).toBe(200)
		expect(
			(
				await exports.default.fetch(`${ORIGIN}/api/PlayerCheer/v1/SetSelectedCheer`, {
					method: 'POST',
					body: new URLSearchParams({ CheerCategory: '0' }),
				})
			).status
		).toBe(401)
	})

	test('cheering needs a token', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/PlayerCheer/v1/create`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ PlayerIdTo: '7101', CheerCategory: '0' }),
		})
		expect(res.status).toBe(401)
	})

	test('the daily credit runs out and refills a day after the FIRST cheer', async () => {
		// Driven through spendCheerCredit with an injected clock: burning 20 cheers over HTTP
		// says nothing more than this does, and the rollover can't be tested any other way.
		const start = new Date('2026-08-25T09:00:00.000Z')
		const at = (hours: number) => new Date(start.getTime() + hours * 60 * 60 * 1000)

		// The first spend opens the window; the credit counts down to nothing.
		for (let spent = 1; spent <= DAILY_CHEER_CREDIT; spent++) {
			// Spread across the window — spending inside it must not slide the deadline.
			expect(await spendCheerCredit(env.DB, 7110, at(spent === 1 ? 0 : 12))).toBe(
				DAILY_CHEER_CREDIT - spent
			)
		}
		expect(await spendCheerCredit(env.DB, 7110, at(12))).toBeNull()
		expect(await getCheerCredit(env.DB, 7110, at(12))).toBe(0)

		// 23 hours in, still empty: the window is measured from the first cheer, not the last.
		expect(await spendCheerCredit(env.DB, 7110, at(23))).toBeNull()

		// A day after that first cheer it refills — lazily, on the spend itself, so nothing
		// has to run on a schedule.
		expect(await getCheerCredit(env.DB, 7110, at(24.5))).toBe(DAILY_CHEER_CREDIT)
		expect(await spendCheerCredit(env.DB, 7110, at(24.5))).toBe(DAILY_CHEER_CREDIT - 1)
		expect(await getCheerCredit(env.DB, 7110, at(25))).toBe(DAILY_CHEER_CREDIT - 1)
	})

	test('a player out of credit is refused, and the target keeps their counters', async () => {
		// Empty 7106's credit directly, then try to cheer over HTTP.
		for (let i = 0; i < DAILY_CHEER_CREDIT; i++) await spendCheerCredit(env.DB, 7106)
		const res = await cheer({ PlayerIdTo: '7107', CheerCategory: '10' }, '7106')
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({
			Success: false,
			Message: 'You are out of cheers for today',
		})
		expect(await reputationOf(7107)).toMatchObject({ CheerHelpful: 0 })
	})

	test('GET /api/activities/charades/v1/words/Charades returns the word bank', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/activities/charades/v1/words/Charades`)
		expect(res.status).toBe(200)
		const words = (await res.json()) as Array<{ Id: number; Difficulty: number; EN_US: string }>
		expect(Array.isArray(words)).toBe(true)
		expect(words.length).toBeGreaterThan(0)
		// Which bank that is depends on the day — the April Fools list replaces the ordinary
		// one on April 1st — so compare against the same selector the route uses rather than
		// hard-coding a word here. The two banks' contents are pinned below.
		expect(words).toEqual(charadesWordsFor())
	})

	test('serves the April Fools charades words on April 1st and the ordinary list otherwise', () => {
		// A replacement, not an addition: the joke list stands alone for the day, and its ids
		// start past the end of the ordinary one rather than overlapping it.
		const april = charadesWordsFor(new Date('2026-04-01T12:00:00Z'))
		expect(april[0]).toEqual({ Id: 1258, Difficulty: 10, EN_US: 'Nothing' })

		const ordinary = charadesWordsFor(new Date('2026-04-02T12:00:00Z'))
		expect(ordinary[0]).toEqual({ Id: 1, Difficulty: 0, EN_US: 'David Bowie' })
		expect(ordinary.some((w) => w.Id === april[0].Id)).toBe(false)

		// Every other day gets the ordinary list, including the edges of April 1 UTC and the
		// first of other months.
		expect(charadesWordsFor(new Date('2026-03-31T23:59:59Z'))).toBe(ordinary)
		expect(charadesWordsFor(new Date('2026-04-02T00:00:00Z'))).toBe(ordinary)
		expect(charadesWordsFor(new Date('2026-05-01T12:00:00Z'))).toBe(ordinary)
		expect(charadesWordsFor(new Date('2026-01-01T12:00:00Z'))).toBe(ordinary)

		// The window is the whole of April 1 in UTC, not local time.
		expect(charadesWordsFor(new Date('2026-04-01T00:00:00Z'))).toBe(april)
		expect(charadesWordsFor(new Date('2026-04-01T23:59:59Z'))).toBe(april)
	})

	// A fixed list, in render order — the client shows the buttons in the order they
	// arrive, so the order is part of the contract, not just the contents.
	test('GET /api/PlayerReporting/v1/voteToKickReasons serves the reasons in order', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/PlayerReporting/v1/voteToKickReasons`, {
			headers: await bearer(),
		})
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual([
			{ Reason: 'Discriminatory language', ReportCategory: 102 },
			{ Reason: 'Discriminatory behavior', ReportCategory: 102 },
			{ Reason: 'Threats or encouraging suicide', ReportCategory: 102 },
			{ Reason: 'Toxic behavior', ReportCategory: 102 },
			{ Reason: 'Sexual behavior in public', ReportCategory: 101 },
			{ Reason: 'Sexual language in public', ReportCategory: 101 },
			{ Reason: 'Non-consensual sexual behavior', ReportCategory: 101 },
			{ Reason: 'Player in walls or floor', ReportCategory: 103 },
			{ Reason: 'Friendly fire', ReportCategory: 103 },
			{ Reason: 'Microphone spam', ReportCategory: 103 },
			{ Reason: 'Abusing bugs or exploits', ReportCategory: 103 },
			{ Reason: 'Spawn camping', ReportCategory: 103 },
			{ Reason: 'Inactive in games (AFK)', ReportCategory: 6 },
			{ Reason: 'Prefab swapping', ReportCategory: 6 },
			{ Reason: 'Not following game rules', ReportCategory: 6 },
		])
	})

	test('GET /api/PlayerReporting/v1/voteToKickReasons is auth-gated', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/PlayerReporting/v1/voteToKickReasons`)
		expect(res.status).toBe(401)
	})

	test('POST /api/PlayerReporting/v1/referee says the caller is not one', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/PlayerReporting/v1/referee`, {
			method: 'POST',
		})
		expect(res.status).toBe(200)
		// A bare boolean, not an envelope or a list.
		expect(await res.json()).toBe(false)
	})

	test('GET /api/referee/files has no cases', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/referee/files`)
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual([])
	})

	// Unauthenticated by design — the client posts this before it has an account, so
	// there's no bearer token to check and nothing to attribute the id to.
	test('POST /api/PlayerReporting/v1/deviceId accepts an unauthenticated report', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/PlayerReporting/v1/deviceId`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({
				oldDeviceId: '491e8b9',
				newDeviceId: '491e8b9566cb1b593367c72860e978b3d5765326',
				platform: '0',
			}),
		})
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual([])
	})

	test('POST /api/playerReputation/v2/bulk returns a reputation per id', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/playerReputation/v2/bulk`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ Ids: '1,2,3' }),
		})
		expect(res.status).toBe(200)
		const reps = (await res.json()) as Array<{ AccountId: number; CheerCredit: number }>
		expect(reps.map((r) => r.AccountId)).toEqual([1, 2, 3])
		expect(reps.every((r) => r.CheerCredit === 20)).toBe(true)
	})

	test('POST /api/playerReputation/v2/bulk returns [] without ids', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/playerReputation/v2/bulk`, {
			method: 'POST',
		})
		expect(await res.json()).toEqual([])
	})

	test('GET /api/players/v2/progression/bulk?id= returns progression per id', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/players/v2/progression/bulk?id=1&id=2`)
		expect(res.status).toBe(200)
		const body = (await res.json()) as Array<{ PlayerId: number; Level: number }>
		expect(body.map((p) => p.PlayerId)).toEqual([1, 2])
		expect(body[0]).toMatchObject({ Level: 1, XP: 0 })
	})

	test('the bulk profile reads answer more ids than D1 will bind at once', async () => {
		// Both of these are asked about a whole friends list at once, which runs past D1's
		// 100-bound-parameter cap; unchunked, the statement fails and the endpoint 500s
		// rather than returning a short list.
		const ids = Array.from({ length: 250 }, (_, i) => 6000 + i)
		const query = ids.map((id) => `id=${id}`).join('&')

		const progression = await exports.default.fetch(
			`${ORIGIN}/api/players/v2/progression/bulk?${query}`
		)
		expect(progression.status).toBe(200)
		const levels = (await progression.json()) as Array<{ PlayerId: number }>
		expect(levels.map((p) => p.PlayerId)).toEqual(ids)

		const reputation = await exports.default.fetch(
			`${ORIGIN}/api/playerReputation/v2/bulk?${query}`
		)
		expect(reputation.status).toBe(200)
		const reps = (await reputation.json()) as Array<{ AccountId: number }>
		expect(reps.map((r) => r.AccountId)).toEqual(ids)
	})

	test('progression reads back the XP game rewards banked, levelled up', async () => {
		// The two workers share this table; `econ` writes it when a game reward is claimed (5 XP
		// at a time). Granted in one lump here to exercise a multi-level climb: 25 XP from level
		// 1 pays the 10 to reach 2 and the 10 to reach 3, leaving 5.
		expect(await addXp(env.DB, 4242, 25)).toEqual({
			progression: { PlayerId: 4242, Level: 3, XP: 5 },
			levelsGained: 2,
		})
		// The next 25 lands on 5: 10 to reach level 4, then 20 to reach 5, leaving nothing.
		await addXp(env.DB, 4242, 25)

		const single = await exports.default.fetch(`${ORIGIN}/api/players/v1/progression/4242`)
		expect(await single.json()).toEqual({ PlayerId: 4242, Level: 5, XP: 0 })

		// A player who has earned nothing has no row, and still gets a record — the bulk form
		// renders a card per id, so a missing one must not shorten the list.
		const bulk = await exports.default.fetch(
			`${ORIGIN}/api/players/v2/progression/bulk?id=4242&id=4243`
		)
		expect(await bulk.json()).toEqual([
			{ PlayerId: 4242, Level: 5, XP: 0 },
			{ PlayerId: 4243, Level: 1, XP: 0 },
		])
	})

	test('the level ladder the server uses is the one the client is served', async () => {
		// The client draws its bar against `LevelProgressionMaps` from this config; the server
		// levels by LEVEL_REQUIRED_XP. If they drift, the bar fills to a different mark than
		// the level-up fires at.
		const res = await exports.default.fetch(`${ORIGIN}/api/config/v2`)
		expect(res.status).toBe(200)
		const config = (await res.json()) as {
			LevelProgressionMaps: Array<{ Level: number; RequiredXp: number; GiftRarity: number }>
		}
		expect(config.LevelProgressionMaps.map((m) => m.RequiredXp)).toEqual([...LEVEL_REQUIRED_XP])
		// The config's own `GiftRarity` is deliberately NOT asserted against `LEVEL_REWARDS`:
		// it is a coarse per-band tier (flat 10 to level 14, 20 to 39, 30 to 49, 50 at the cap)
		// and we grant from the published per-level table instead, which disagrees in places —
		// level 15 is 2-Star there and 20 here. Only the XP costs have to match.
		expect(config.LevelProgressionMaps.map((m) => m.GiftRarity)).toHaveLength(LEVEL_REWARDS.length)
		// Indexed by level, so entry N is what a level-N player spends to reach N+1.
		expect(config.LevelProgressionMaps.map((m) => m.Level)).toEqual(
			LEVEL_REQUIRED_XP.map((_, level) => level)
		)
	})

	test('the config carries the room key limit', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/config/v2`)
		expect(res.status).toBe(200)
		const config = (await res.json()) as { RoomKeyConfig: { MaxKeysPerRoom: number } }
		expect(config.RoomKeyConfig).toEqual({ MaxKeysPerRoom: 50 })
	})

	test('the level rewards match the published reward table', async () => {
		// Rec Room's published level-reward table, spot-checked at the points where it turns:
		// consumables early, then clothing at a rising star rating (2★ = 10, 3★ = 20, 4★ = 30,
		// 5★ = 50). These are the levels an off-by-one in the table would move.
		expect(LEVEL_REWARDS[0]).toBe(0) // nobody reaches level 0
		expect([1, 3, 5, 6, 7, 9].map((level) => LEVEL_REWARDS[level])).toEqual([
			-1, -1, -1, -1, -1, -1,
		])
		expect([2, 4, 8, 10, 21].map((level) => LEVEL_REWARDS[level])).toEqual([10, 10, 10, 10, 10])
		expect([22, 30].map((level) => LEVEL_REWARDS[level])).toEqual([20, 20])
		expect([31, 35, 40, 49].map((level) => LEVEL_REWARDS[level])).toEqual([30, 30, 30, 30])
		expect(LEVEL_REWARDS[50]).toBe(50) // the only 5-Star in the progression
		// 51–140 : la queue ajoutée à l'échelle, même récompense que le haut du barème d'origine
		// (4 étoiles), et rien au-delà.
		expect(LEVEL_REWARDS.slice(51)).toHaveLength(90)
		expect(LEVEL_REWARDS.slice(51).every((reward) => reward === 30)).toBe(true)
		expect(LEVEL_REWARDS).toHaveLength(141)
	})

	test('the ladder matches the published XP curve', async () => {
		// Rec Room's own level-curve chart, read at its gridlines: cumulative XP to finish each
		// level. The per-level costs are easy to edit one at a time and hard to eyeball as a
		// curve, so the milestones are what actually pin the shape.
		const cumulative = LEVEL_REQUIRED_XP.reduce<number[]>((totals, cost, level) => {
			totals[level] = level === 0 ? 0 : (totals[level - 1] ?? 0) + cost
			return totals
		}, [])
		expect(cumulative[10]).toBe(170)
		expect(cumulative[20]).toBe(620)
		expect(cumulative[30]).toBe(1770)
		expect(cumulative[40]).toBe(5370)
		expect(cumulative[50]).toBe(16170)
	})

	test('levelling stops at the top of the ladder', async () => {
		// Nothing above MAX_LEVEL to buy, so a huge grant banks XP and stays put.
		expect(applyLevelUps(MAX_LEVEL, 100_000)).toEqual({ level: MAX_LEVEL, xp: 100_000 })
		// …and a grant that doesn't cover the current level's cost just accrues.
		expect(applyLevelUps(1, 9)).toEqual({ level: 1, xp: 9 })
	})

	test('POST /api/players/v2/progression/bulk returns an array', async () => {
		const res = await exports.default.fetch(`${ORIGIN}/api/players/v2/progression/bulk`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ Ids: '1,2,3' }),
		})
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual([])
	})


	test('GET /api/gameconfigs/v1/all enables world-marker beacons for every newer-client account', async () => {
		for (const version of ['20260323.14', '20250718.01']) {
			for (const accountId of ['42', '43']) {
				const res = await exports.default.fetch(`${ORIGIN}/api/gameconfigs/v1/all`, {
					headers: await bearer(accountId, undefined, version),
				})
				const entries = (await res.json()) as Array<{
					Key: string
					Value: string
					ActiveExperiments: string | null
				}>
				const configs = Object.fromEntries(entries.map((entry) => [entry.Key, entry]))
				for (const key of [
					'BeaconMVPEnabled',
					'AllowVRPlayerBeaconControls',
					'ReceiveAnnouncement',
				]) {
					expect(configs[`Retention.Coordinate.${key}`]).toMatchObject({
						Value: 'true',
						ActiveExperiments: null,
					})
				}
				expect(configs['Retention.Coordinate.BeaconDurationS']).toMatchObject({
					Value: '8',
					ActiveExperiments: null,
				})
				expect(configs['Retention.Coordinate.BeaconBeaconDurationS']).toBeUndefined()
				expect(
					entries.some(
						(entry) =>
							entry.Key.startsWith('Retention.Coordinate.') &&
							entry.ActiveExperiments?.includes('retention_2024q4_coordinate_')
					)
				).toBe(false)
			}
		}
	})

	test('GET /api/gameconfigs/v1/all enables only the 2026 Roomie companion', async () => {
		for (const version of ['20260323.14', '20250718.01']) {
			const res = await exports.default.fetch(`${ORIGIN}/api/gameconfigs/v1/all`, {
				headers: await bearer('42', undefined, version),
			})
			expect(res.status).toBe(200)
			const entries = (await res.json()) as Array<{ Key: string; Value: string }>
			const configs = Object.fromEntries(entries.map((entry) => [entry.Key, entry.Value]))
			expect(configs['RoomieAI.System.Enabled']).toBe(version === '20260323.14' ? 'true' : 'False')
			expect(configs['RoomieAI.SupportNoAIMode']).toBe('true')
			expect(configs['RoomieAI.SupportLowEnergyMode']).toBe('true')
			expect(entries.filter((entry) => entry.Key === 'RoomieAI.System.Enabled')).toHaveLength(1)
		}
	})

	test('employee badge is selectable only by a verified developer and remains a pin, not a giveable cheer', async () => {
		const pin = async (roles: string[]) =>
			exports.default.fetch(`${ORIGIN}/api/PlayerCheer/v1/SetSelectedCheer`, {
				method: 'POST',
				headers: await bearer('7145', roles),
				body: new URLSearchParams({ CheerCategory: '9000' }),
			})
		expect(await (await pin(['gameClient'])).json()).toMatchObject({ Success: false })
		expect((await getReputation(env.DB, 7145)).SelectedCheer).toBe(0)
		expect(await (await pin(['developer'])).json()).toMatchObject({ Success: true })
		expect((await getReputation(env.DB, 7145)).SelectedCheer).toBe(9000)
		expect(
			await (await cheer({ PlayerIdTo: '7146', CheerCategory: '9000' }, '7145')).json()
		).toMatchObject({ Success: false })
	})

})
