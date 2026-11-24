import { env } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import { GAME_VERSION, MessageType, PRESENCE_TTL_SECONDS } from '@repo/domain'
import '../../api.app'
import { beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { ORIGIN, bearer, setupSchema } from './support/harness'

beforeAll(setupSchema)

describe('instant kick', () => {
	// The game session the kick names, and one belonging to the same room that must be
	// left out of it.
	const SESSION = 1013781
	const OTHER_SESSION = 1013782

	const hub = () => env.RECFLARE_NOTIFICATIONS_HUB.getByName('global')

	// Room instances are written by the `match` worker; seeded straight into the table
	// here, the way the presence rows below are.
	const seedInstance = async (roomInstanceId: number, maxCapacity = 0, isFull = false) =>
		env.DB.prepare('INSERT OR REPLACE INTO room_instance (data) VALUES (?1)')
			.bind(
				JSON.stringify({
					roomInstanceId,
					ownerAccountId: 42,
					roomId: 4,
					subRoomId: 4,
					location: '',
					dataBlob: '',
					eventId: 0,
					photonRegionId: 'us',
					photonRoomId: `photon-${roomInstanceId}`,
					name: '',
					maxCapacity,
					isFull,
					isPrivate: false,
					isInProgress: false,
					roomCode: '',
					roomInstanceType: 0,
					clubId: 0,
					EncryptVoiceChat: false,
					matchmakingPolicy: 0,
					allowNewUsers: true,
					joinDisabled: false,
					gameVersion: GAME_VERSION,
					createdAt: new Date().toISOString(),
				})
			)
			.run()

	const standIn = async (accountId: number, roomInstanceId: number) =>
		env.DB.prepare('INSERT OR REPLACE INTO presence (data) VALUES (?1)')
			.bind(
				JSON.stringify({
					accountId,
					roomInstance: { roomInstanceId, roomId: 4 },
					statusVisibility: 0,
					deviceClass: 0,
					vrMovementMode: 0,
					platform: 0,
					appVersion: GAME_VERSION,
					expiresAt: Math.floor(Date.now() / 1000) + PRESENCE_TTL_SECONDS,
				})
			)
			.run()

	const isPresent = async (accountId: number) =>
		(await env.DB.prepare('SELECT COUNT(*) AS n FROM presence WHERE account_id = ?1')
			.bind(accountId)
			.first<{ n: number }>())!.n === 1

	// A kick no longer deletes presence — it moves the player into their own dorm — so
	// "kicked" is "no longer standing in that session", not "gone".
	const inSession = async (accountId: number, roomInstanceId: number) =>
		(await env.DB.prepare(
			`SELECT COUNT(*) AS n FROM presence
				 WHERE account_id = ?1 AND json_extract(data, '$.roomInstance.roomInstanceId') = ?2`
		)
			.bind(accountId, roomInstanceId)
			.first<{ n: number }>())!.n === 1

	/** The instance a player's presence says they are standing in. */
	const presenceInstance = async (accountId: number) =>
		JSON.parse(
			(await env.DB.prepare('SELECT data FROM presence WHERE account_id = ?1')
				.bind(accountId)
				.first<{ data: string }>())!.data
		).roomInstance as { roomInstanceId: number; roomInstanceType: number; isPrivate: boolean }

	const isFull = async (roomInstanceId: number) =>
		(await env.DB.prepare('SELECT is_full AS full FROM room_instance WHERE id = ?1')
			.bind(roomInstanceId)
			.first<{ full: number }>())!.full === 1

	const kick = async (body: unknown, sub = '42') =>
		exports.default.fetch(`${ORIGIN}/api/PlayerReporting/v1/instantKick`, {
			method: 'POST',
			headers: { ...(await bearer(sub)), 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		})

	const frames = async () =>
		(await (await hub().fetch('http://do/all')).json()) as Array<{
			playerIds?: number[]
			ephemeral?: boolean
			notificationType: number
			data: Record<string, unknown>
		}>

	test('the room’s creator kicks a player out of the session they name', async () => {
		await hub().fetch('http://do/all', { method: 'DELETE' })
		// A full two-player instance: 205 is kicked, 206 stays.
		await seedInstance(SESSION, 2, true)
		await standIn(205, SESSION)
		await standIn(206, SESSION)

		const res = await kick({ GameSessionId: SESSION, PlayerIds: [205] })
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ success: true, error: '' })

		// Out of the session — and into their own DORM, rather than having their presence
		// deleted: with nothing to read the client lands not knowing where it is and loads the
		// dorm a second time. 206 is untouched.
		expect(await inSession(205, SESSION)).toBe(false)
		expect(await isPresent(205)).toBe(true)
		const dorm = await presenceInstance(205)
		// The OFFLINE dorm: the sentinel instance id, not a `room_instance` row. A kicked player
		// is not joining a session, and minting one per kick would put live dorm sessions on the
		// books that nothing ever joins.
		expect(dorm.roomInstanceId).toBe(-2)
		expect(dorm.roomInstanceType).toBe(2) // RoomInstanceType.Dormroom
		expect(dorm.isPrivate).toBe(true)
		expect(await inSession(206, SESSION)).toBe(true)
		// The instance lost a player, so it is no longer full.
		expect(await isFull(SESSION)).toBe(false)

		// One EPHEMERAL ModerationKick, addressed to the kicked player only. `IsBan` is
		// false — this ejects them from the session and nothing more.
		expect(await frames()).toEqual([
			{
				playerIds: [205],
				ephemeral: true,
				notificationType: 22, // NotificationType.ModerationKick
				data: {
					ReportCategory: -1, // KickReportCategory.Moderator
					Duration: 0,
					GameSessionId: SESSION,
					IsHostKick: true,
					Message: 'You have been kicked from KickRoom.',
					PlayerIdReporter: 42,
					IsBan: false,
					IsVoiceModAutoban: false,
					IsWarning: false,
					VoteKickReason: '',
					TimeoutStartedAt: null,
				},
			},
		])
	})

	// The gate that stops a creator kicking a stranger out of somebody else's session by
	// naming their account id.
	test('a player who is not in that session is skipped in silence', async () => {
		await hub().fetch('http://do/all', { method: 'DELETE' })
		await seedInstance(SESSION)
		await seedInstance(OTHER_SESSION)
		await standIn(207, OTHER_SESSION)

		// 207 stands in another instance; 208 is offline entirely.
		const res = await kick({ GameSessionId: SESSION, PlayerIds: [207, 208] })
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ success: true, error: '' })
		expect(await isPresent(207)).toBe(true)
		expect(await frames()).toEqual([])
	})

	test('a room moderator may kick; a host, a stranger and no token may not', async () => {
		await seedInstance(SESSION)
		await standIn(209, SESSION)

		// 43 holds Moderator (20) on the room.
		expect((await kick({ GameSessionId: SESSION, PlayerIds: [209] }, '43')).status).toBe(200)
		expect(await inSession(209, SESSION)).toBe(false)

		await standIn(209, SESSION)
		// 44 is only a Host (10), and 99 holds nothing at all.
		for (const sub of ['44', '99']) {
			const res = await kick({ GameSessionId: SESSION, PlayerIds: [209] }, sub)
			expect(res.status, sub).toBe(403)
			expect(await res.json()).toEqual({ success: false, error: 'Forbidden' })
		}
		expect(await inSession(209, SESSION)).toBe(true)

		const anon = await exports.default.fetch(`${ORIGIN}/api/PlayerReporting/v1/instantKick`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ GameSessionId: SESSION, PlayerIds: [209] }),
		})
		expect(anon.status).toBe(401)
	})

	// Otherwise a moderator could throw the room's own creator out of it.
	test('the room’s staff — and the caller — cannot be kicked', async () => {
		await hub().fetch('http://do/all', { method: 'DELETE' })
		await seedInstance(SESSION)
		await standIn(42, SESSION)
		await standIn(43, SESSION)

		// 43 (a moderator) names the creator, a fellow moderator and themselves.
		const res = await kick({ GameSessionId: SESSION, PlayerIds: [42, 43] }, '43')
		expect(res.status).toBe(200)
		expect(await inSession(42, SESSION)).toBe(true)
		expect(await inSession(43, SESSION)).toBe(true)
		expect(await frames()).toEqual([])
	})

	test('an unknown session 404s, and the body must name a session and players', async () => {
		await seedInstance(SESSION)
		const unknown = await kick({ GameSessionId: 999999, PlayerIds: [205] })
		expect(unknown.status).toBe(404)
		expect(await unknown.json()).toEqual({
			success: false,
			error: 'This game session does not exist!',
		})

		for (const [body, error] of [
			[{ PlayerIds: [205] }, 'GameSessionId is required'],
			[{ GameSessionId: 'nope', PlayerIds: [205] }, 'GameSessionId is required'],
			[{ GameSessionId: SESSION }, 'PlayerIds is required'],
			[{ GameSessionId: SESSION, PlayerIds: [] }, 'PlayerIds is required'],
			[{ GameSessionId: SESSION, PlayerIds: ['205'] }, 'PlayerIds is required'],
		] as Array<[unknown, string]>) {
			const res = await kick(body)
			expect(res.status, error).toBe(400)
			expect(await res.json()).toEqual({ success: false, error })
		}

		// A body that isn't JSON at all is the same shape, not a crash.
		const broken = await exports.default.fetch(`${ORIGIN}/api/PlayerReporting/v1/instantKick`, {
			method: 'POST',
			headers: { ...(await bearer()), 'Content-Type': 'application/json' },
			body: 'not json',
		})
		expect(broken.status).toBe(400)
		expect(await broken.json()).toEqual({ success: false, error: 'Invalid request body' })
	})
})


describe('room mod kick', () => {
	// A session of KickRoom (room 4, owned by 42, co-owned by 45), a second session of the
	// same room, and a session of RecCenter (room 2, owned by 1) — somebody else's room.
	const SESSION = 1074859
	const SAME_ROOM_SESSION = 1074860
	const OTHER_ROOM_SESSION = 1074861

	const hub = () => env.RECFLARE_NOTIFICATIONS_HUB.getByName('global')

	const seedInstance = async (
		roomInstanceId: number,
		roomId: number,
		maxCapacity = 0,
		isFull = false
	) =>
		env.DB.prepare('INSERT OR REPLACE INTO room_instance (data) VALUES (?1)')
			.bind(
				JSON.stringify({
					roomInstanceId,
					ownerAccountId: 42,
					roomId,
					subRoomId: roomId,
					maxCapacity,
					isFull,
					gameVersion: GAME_VERSION,
					createdAt: new Date().toISOString(),
				})
			)
			.run()

	const standIn = async (accountId: number, roomInstanceId: number, roomId = 4) =>
		env.DB.prepare('INSERT OR REPLACE INTO presence (data) VALUES (?1)')
			.bind(
				JSON.stringify({
					accountId,
					roomInstance: { roomInstanceId, roomId },
					expiresAt: Math.floor(Date.now() / 1000) + PRESENCE_TTL_SECONDS,
				})
			)
			.run()

	// A kick no longer deletes presence — it moves the player into their own dorm — so
	// "kicked" is "no longer standing in that session", not "gone".
	const inSession = async (accountId: number, roomInstanceId: number) =>
		(await env.DB.prepare(
			`SELECT COUNT(*) AS n FROM presence
				 WHERE account_id = ?1 AND json_extract(data, '$.roomInstance.roomInstanceId') = ?2`
		)
			.bind(accountId, roomInstanceId)
			.first<{ n: number }>())!.n === 1

	/** The instance a player's presence says they are standing in. */
	const presenceInstance = async (accountId: number) =>
		JSON.parse(
			(await env.DB.prepare('SELECT data FROM presence WHERE account_id = ?1')
				.bind(accountId)
				.first<{ data: string }>())!.data
		).roomInstance as { roomInstanceId: number; roomInstanceType: number; isPrivate: boolean }

	// The client's form body.
	const modKick = async (fields: Record<string, string>, sub = '42', roles?: string[]) =>
		exports.default.fetch(`${ORIGIN}/api/PlayerReporting/v1/roomModKick`, {
			method: 'POST',
			headers: {
				...(await bearer(sub, roles)),
				'Content-Type': 'application/x-www-form-urlencoded',
			},
			body: new URLSearchParams(fields).toString(),
		})

	const frames = async () =>
		(await (await hub().fetch('http://do/all')).json()) as Array<{
			playerIds?: number[]
			ephemeral?: boolean
			data: Record<string, unknown>
		}>

	test('the room’s owner kicks a player out of the session they are in, with a reason', async () => {
		await hub().fetch('http://do/all', { method: 'DELETE' })
		// A full one-seat instance that 205 is filling.
		await seedInstance(SESSION, 4, 1, true)
		await standIn(205, SESSION)

		// The client's body, verbatim.
		const res = await modKick({ PlayerId: '205', GameSessionId: String(SESSION), Reason: 'test' })
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ success: true, error: '' })

		// Out of the session and into their own dorm — not deleted.
		expect(await inSession(205, SESSION)).toBe(false)
		const kickedTo = await presenceInstance(205)
		expect(kickedTo.roomInstanceId).toBe(-2) // the offline dorm sentinel
		expect(kickedTo.roomInstanceType).toBe(2) // Dormroom
		const full = await env.DB.prepare('SELECT is_full AS f FROM room_instance WHERE id = ?1')
			.bind(SESSION)
			.first<{ f: number }>()
		expect(full!.f).toBe(0)

		expect(await frames()).toEqual([
			expect.objectContaining({
				playerIds: [205],
				ephemeral: true,
				data: expect.objectContaining({
					GameSessionId: SESSION,
					IsHostKick: true,
					IsBan: false,
					PlayerIdReporter: 42,
					Message: 'You have been kicked from KickRoom. Reason: test',
				}),
			}),
		])
	})

	// The whole reason for the presence check: authority over one room must never reach a
	// session somewhere else.
	test('a player who is not standing in that exact session is not kicked', async () => {
		await hub().fetch('http://do/all', { method: 'DELETE' })
		await seedInstance(SESSION, 4)
		await seedInstance(SAME_ROOM_SESSION, 4)
		await seedInstance(OTHER_ROOM_SESSION, 2)

		// In another instance of the SAME room, in a different room entirely, and offline.
		await standIn(206, SAME_ROOM_SESSION)
		await standIn(207, OTHER_ROOM_SESSION, 2)
		for (const playerId of ['206', '207', '208']) {
			const res = await modKick({ PlayerId: playerId, GameSessionId: String(SESSION) }, '42')
			expect(res.status, playerId).toBe(200)
			expect(await res.json(), playerId).toEqual({
				success: false,
				error: 'That player is not in this game session!',
			})
		}
		expect(await inSession(206, SAME_ROOM_SESSION)).toBe(true)
		expect(await inSession(207, OTHER_ROOM_SESSION)).toBe(true)

		// Naming the OTHER room's session instead doesn't help: 42 has no authority there.
		const cross = await modKick(
			{ PlayerId: '207', GameSessionId: String(OTHER_ROOM_SESSION) },
			'42'
		)
		expect(cross.status).toBe(403)
		expect(await inSession(207, OTHER_ROOM_SESSION)).toBe(true)
		expect(await frames()).toEqual([])
	})

	test('a co-owner or a staff role may kick; a room moderator, a host and a stranger may not', async () => {
		await seedInstance(SESSION, 4)

		// 45 co-owns the room.
		await standIn(209, SESSION)
		expect(
			await (await modKick({ PlayerId: '209', GameSessionId: String(SESSION) }, '45')).json()
		).toEqual({ success: true, error: '' })
		expect(await inSession(209, SESSION)).toBe(false)

		// 999 has no role on the room but carries the staff `moderator` role — and is not the
		// host, so the frame says so.
		await hub().fetch('http://do/all', { method: 'DELETE' })
		await standIn(209, SESSION)
		const staff = await modKick({ PlayerId: '209', GameSessionId: String(SESSION) }, '999', [
			'gameClient',
			'moderator',
		])
		expect(await staff.json()).toEqual({ success: true, error: '' })
		expect(await inSession(209, SESSION)).toBe(false)
		expect((await frames())[0].data).toMatchObject({ IsHostKick: false, PlayerIdReporter: 999 })

		// 43 is the room's Moderator (20) — enough for instantKick, not for this. 44 is a Host,
		// 99 holds nothing.
		await standIn(209, SESSION)
		for (const sub of ['43', '44', '99']) {
			const res = await modKick({ PlayerId: '209', GameSessionId: String(SESSION) }, sub)
			expect(res.status, sub).toBe(403)
			expect(await res.json()).toEqual({ success: false, error: 'Forbidden' })
		}
		expect(await inSession(209, SESSION)).toBe(true)

		const anon = await exports.default.fetch(`${ORIGIN}/api/PlayerReporting/v1/roomModKick`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: `PlayerId=209&GameSessionId=${SESSION}`,
		})
		expect(anon.status).toBe(401)
	})

	test('nobody kicks themselves or an owner of the room', async () => {
		await seedInstance(SESSION, 4)
		await standIn(42, SESSION)
		await standIn(45, SESSION)

		expect(
			await (await modKick({ PlayerId: '42', GameSessionId: String(SESSION) }, '42')).json()
		).toEqual({ success: false, error: 'You cannot kick yourself!' })
		// A co-owner cannot throw out the owner, and staff cannot throw out a co-owner.
		expect(
			await (await modKick({ PlayerId: '42', GameSessionId: String(SESSION) }, '45')).json()
		).toEqual({ success: false, error: 'You cannot kick an owner of this room!' })
		expect(
			await (
				await modKick({ PlayerId: '45', GameSessionId: String(SESSION) }, '999', ['moderator'])
			).json()
		).toEqual({ success: false, error: 'You cannot kick an owner of this room!' })
		expect(await inSession(42, SESSION)).toBe(true)
		expect(await inSession(45, SESSION)).toBe(true)
	})

	test('an unknown session 404s, and the body must name a session and a player', async () => {
		const unknown = await modKick({ PlayerId: '205', GameSessionId: '999999' })
		expect(unknown.status).toBe(404)
		expect(await unknown.json()).toEqual({
			success: false,
			error: 'This game session does not exist!',
		})

		for (const [fields, error] of [
			[{ PlayerId: '205' }, 'GameSessionId is required'],
			[{ PlayerId: '205', GameSessionId: 'nope' }, 'GameSessionId is required'],
			[{ GameSessionId: String(SESSION) }, 'PlayerId is required'],
		] as Array<[Record<string, string>, string]>) {
			const res = await modKick(fields)
			expect(res.status, error).toBe(400)
			expect(await res.json()).toEqual({ success: false, error })
		}
	})
})


describe('vote to kick', () => {
	// Two live sessions, so a vote called in one can be checked against a player in the
	// other. The gate is presence alone; `room_instance` is read only to name the room in a
	// carried vote's kick frame.
	const SESSION = 1014079
	const OTHER_SESSION = 1014080
	// The tally tests get sessions of their own: ballots are appended and never pruned, so
	// votes cast by the tests above would otherwise be counted into theirs.
	const TALLY_SESSION = 1014081
	const REVOTE_SESSION = 1014082
	const TIE_SESSION = 1014083

	// Every test calls votes as 42, and calling is throttled per caller — with the ballots of
	// the test before still there, each call after the first would be refused with a 429, or
	// land as an answer to a vote still open from earlier.
	beforeEach(async () => {
		await env.DB.prepare('DELETE FROM room_vote').run()
	})

	const hub = () => env.RECFLARE_NOTIFICATIONS_HUB.getByName('global')

	const standIn = async (accountId: number, roomInstanceId: number) =>
		env.DB.prepare('INSERT OR REPLACE INTO presence (data) VALUES (?1)')
			.bind(
				JSON.stringify({
					accountId,
					roomInstance: { roomInstanceId, roomId: 4 },
					statusVisibility: 0,
					deviceClass: 0,
					vrMovementMode: 0,
					platform: 0,
					appVersion: GAME_VERSION,
					expiresAt: Math.floor(Date.now() / 1000) + PRESENCE_TTL_SECONDS,
				})
			)
			.run()

	const isPresent = async (accountId: number) =>
		(await env.DB.prepare(
			"SELECT COUNT(*) AS n FROM presence WHERE json_extract(data, '$.accountId') = ?1"
		)
			.bind(accountId)
			.first<{ n: number }>())!.n === 1

	// A carried vote moves the player into their own dorm rather than deleting their presence,
	// so "kicked" is "no longer standing in that session".
	const inSession = async (accountId: number, roomInstanceId: number) =>
		(await env.DB.prepare(
			`SELECT COUNT(*) AS n FROM presence
				 WHERE json_extract(data, '$.accountId') = ?1
					 AND json_extract(data, '$.roomInstance.roomInstanceId') = ?2`
		)
			.bind(accountId, roomInstanceId)
			.first<{ n: number }>())!.n === 1

	/** Every ballot cast against one player in one session, oldest first. */
	const ballots = async (gameSessionId: number, playerId: number) =>
		(
			await env.DB.prepare(
				'SELECT * FROM room_vote WHERE game_session_id = ?1 AND player_id = ?2 ORDER BY id'
			)
				.bind(gameSessionId, playerId)
				.all<{
					voter_id: number
					response: number
					player_id: number
					voted_at: string
					init: number
				}>()
		).results

	// The body the client posts: `PlayerId=205&Response=True&Reason=…&GameSessionId=…`.
	const vote = async (fields: Record<string, string>, sub = '42') =>
		exports.default.fetch(`${ORIGIN}/api/PlayerReporting/v3/voteToKick`, {
			method: 'POST',
			headers: { ...(await bearer(sub)), 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams(fields),
		})

	const frames = async () =>
		(await (await hub().fetch('http://do/all')).json()) as Array<{
			playerId?: number
			ephemeral?: boolean
			notificationType: number
			data: Record<string, unknown>
		}>

	const FIELDS = {
		PlayerId: '205',
		Response: 'True',
		Reason: 'Inactive in games (AFK)',
		GameSessionId: String(SESSION),
	}

	test('the vote goes to everyone in the session except the caller', async () => {
		await hub().fetch('http://do/all', { method: 'DELETE' })
		// 42 calls the vote, 205 is voted on, 206 is a bystander; 207 stands elsewhere.
		await standIn(42, SESSION)
		await standIn(205, SESSION)
		await standIn(206, SESSION)
		await standIn(207, OTHER_SESSION)

		const res = await vote(FIELDS)
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ success: true, error: '' })

		// One frame each for 205 and 206 — the player voted on gets it too (the vote is
		// called in front of them), the caller does not, and 207 is in another session.
		//
		// `FromPlayerId` is the player being VOTED ON (205), NOT the caller (42): the client
		// raises its prompt about whoever that names, so the caller there asks the room to kick
		// the wrong player. `Data` is the REASON as plain text — it is what the prompt shows,
		// and it used to be a JSON blob of the ids, which players saw printed on the prompt. It
		// is still a string on the wire: an object fails the client's decoder
		// (`expected:'String Begin Token', actual:'{'`) and takes the whole notification with it.
		const message = {
			ephemeral: true,
			notificationType: 2, // NotificationType.MessageReceived
			data: {
				FromPlayerId: 205,
				Type: MessageType.VoteToKick,
				Data: 'Inactive in games (AFK)',
			},
		}
		const sent = await frames()
		expect(sent).toHaveLength(2)
		expect(sent).toContainEqual({
			...message,
			playerId: 205,
			data: { ...message.data, ToPlayerId: 205 },
		})
		expect(sent).toContainEqual({
			...message,
			playerId: 206,
			data: { ...message.data, ToPlayerId: 206 },
		})
	})

	test('a vote with no reason still goes out, with an empty Data', async () => {
		await hub().fetch('http://do/all', { method: 'DELETE' })
		await standIn(42, SESSION)
		await standIn(205, SESSION)
		await standIn(206, SESSION)

		const { Reason: _reason, ...noReason } = FIELDS
		expect((await vote(noReason)).status).toBe(200)
		const sent = await frames()
		expect(sent).toHaveLength(2)
		expect(sent.every((f) => f.data.Data === '')).toBe(true)
		// Still about the player voted on, reason or no reason.
		expect(sent.every((f) => f.data.FromPlayerId === 205)).toBe(true)
	})

	// A vote is recorded whether or not it carries — the row is the record of who asked.
	test('the caller’s ballot is recorded', async () => {
		await standIn(42, SESSION)
		await standIn(205, SESSION)
		await standIn(206, SESSION)
		const before = await ballots(SESSION, 205)

		expect((await vote(FIELDS)).status).toBe(200)
		const after = await ballots(SESSION, 205)
		expect(after).toHaveLength(before.length + 1)
		expect(after.at(-1)).toMatchObject({ voter_id: 42, response: 1, player_id: 205 })
		expect(typeof after.at(-1)!.voted_at).toBe('string')

		// `Response=False` is recorded as a no rather than dropped.
		expect((await vote({ ...FIELDS, Response: 'False' }, '206')).status).toBe(200)
		expect((await ballots(SESSION, 205)).at(-1)).toMatchObject({ voter_id: 206, response: 0 })
	})

	// The point of the tally: enough of the room says yes and the player goes, without any
	// moderator being involved.
	test('a majority of the room carries the vote and kicks the player', async () => {
		await hub().fetch('http://do/all', { method: 'DELETE' })
		// Three in the session: 42 calls it on 210, 211 is the other voter.
		for (const id of [42, 210, 211]) await standIn(id, TALLY_SESSION)
		const fields = { ...FIELDS, PlayerId: '210', GameSessionId: String(TALLY_SESSION) }

		// One yes of three is not a majority — the room is asked instead.
		expect((await vote(fields)).status).toBe(200)
		expect(await inSession(210, TALLY_SESSION)).toBe(true)
		expect((await frames()).every((f) => f.notificationType === 2)).toBe(true)

		// The second yes carries it: 2 of 3 is strictly more than half.
		await hub().fetch('http://do/all', { method: 'DELETE' })
		expect((await vote(fields, '211')).status).toBe(200)

		// Kicked exactly as a staff kick does it — out of the session and into their own dorm,
		// their presence rewritten rather than deleted...
		expect(await inSession(210, TALLY_SESSION)).toBe(false)
		expect(await isPresent(210)).toBe(true)
		expect(await inSession(210, -2)).toBe(true) // the offline dorm sentinel
		// ...and ONE ephemeral ModerationKick, no vote prompt: the question is answered.
		const sent = await frames()
		expect(sent).toHaveLength(1)
		expect(sent[0]).toMatchObject({
			playerIds: [210],
			ephemeral: true,
			notificationType: 22, // NotificationType.ModerationKick
			data: {
				ReportCategory: 10, // KickReportCategory.VoteKick — the ROOM removed them
				IsHostKick: false,
				IsBan: false, // nothing stops them coming back
				Duration: 0,
				GameSessionId: TALLY_SESSION,
				PlayerIdReporter: 211, // whose ballot carried it
				VoteKickReason: 'Inactive in games (AFK)',
			},
		})
	})

	// Otherwise one player could carry a vote alone by posting it repeatedly.
	test('re-posting a vote cannot carry it, and a voter may change their mind', async () => {
		for (const id of [42, 212, 213]) await standIn(id, REVOTE_SESSION)
		const fields = { ...FIELDS, PlayerId: '212', GameSessionId: String(REVOTE_SESSION) }

		// Three yes votes from one voter is still one voter.
		for (let i = 0; i < 3; i++) expect((await vote(fields)).status).toBe(200)
		expect(await ballots(REVOTE_SESSION, 212)).toHaveLength(3)
		expect(await inSession(212, REVOTE_SESSION)).toBe(true)

		// 213 says yes — 2 of 3 — and it carries.
		expect((await vote(fields, '213')).status).toBe(200)
		expect(await inSession(212, REVOTE_SESSION)).toBe(false)
	})

	test('a tie is not a majority', async () => {
		// Four in the session, so two yes votes are exactly half.
		for (const id of [42, 214, 215, 216]) await standIn(id, TIE_SESSION)
		const fields = { ...FIELDS, PlayerId: '214', GameSessionId: String(TIE_SESSION) }

		expect((await vote(fields)).status).toBe(200)
		expect((await vote(fields, '215')).status).toBe(200)
		expect(await inSession(214, TIE_SESSION)).toBe(true)

		// The third yes is more than half, and carries.
		expect((await vote(fields, '216')).status).toBe(200)
		expect(await inSession(214, TIE_SESSION)).toBe(false)
	})

	test('both players have to be standing in the session', async () => {
		await hub().fetch('http://do/all', { method: 'DELETE' })
		await standIn(42, OTHER_SESSION)
		await standIn(205, SESSION)

		// The caller is somewhere else — a vote can't be called into a session you're not in.
		const away = await vote(FIELDS)
		expect(away.status).toBe(403)
		expect(await away.json()).toEqual({
			success: false,
			error: 'You are not in that game session!',
		})

		// And with the caller present, the player voted on has to be there too — offline,
		// or standing elsewhere, both refuse.
		await standIn(42, SESSION)
		await standIn(205, OTHER_SESSION)
		const elsewhere = await vote(FIELDS)
		expect(elsewhere.status).toBe(403)
		expect(await elsewhere.json()).toEqual({
			success: false,
			error: 'That player is not in that game session!',
		})
		expect((await vote({ ...FIELDS, PlayerId: '208' })).status).toBe(403)

		// Nothing was put to the room on any of those.
		expect(await frames()).toEqual([])
	})

	test('the body must name a player and a session, and the call needs a token', async () => {
		await standIn(42, SESSION)
		await standIn(205, SESSION)

		for (const [fields, error] of [
			[{ Response: 'True', GameSessionId: String(SESSION) }, 'PlayerId is required'],
			[{ PlayerId: 'nope', GameSessionId: String(SESSION) }, 'PlayerId is required'],
			[{ PlayerId: '205', Response: 'True' }, 'GameSessionId is required'],
			[{ PlayerId: '205', GameSessionId: 'nope' }, 'GameSessionId is required'],
		] as Array<[Record<string, string>, string]>) {
			const res = await vote(fields)
			expect(res.status, error).toBe(400)
			expect(await res.json()).toEqual({ success: false, error })
		}

		const anon = await exports.default.fetch(`${ORIGIN}/api/PlayerReporting/v3/voteToKick`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams(FIELDS),
		})
		expect(anon.status).toBe(401)
	})

	// A vote called with nobody else there is a no-op rather than an error: the caller and
	// the player voted on are both here, so the gate passes, and there is simply no room
	// to put it to.
	test('a session holding only the two of them sends nothing', async () => {
		await hub().fetch('http://do/all', { method: 'DELETE' })
		await standIn(42, SESSION)
		await standIn(205, SESSION)
		await env.DB.prepare('DELETE FROM presence WHERE account_id NOT IN (42, 205)').run()

		const res = await vote(FIELDS)
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ success: true, error: '' })
		// 205 is still in the session, so they still hear it — only the caller is dropped.
		expect((await frames()).map((f) => f.playerId)).toEqual([205])
	})

	// The client posts the call and every answer alike; only the call raises the prompt.
	test('the first ballot calls the vote, and answers to it put nothing to the room', async () => {
		await hub().fetch('http://do/all', { method: 'DELETE' })
		for (const id of [42, 205, 206, 207, 208]) await standIn(id, SESSION)

		expect((await vote(FIELDS)).status).toBe(200)
		expect(await frames()).toHaveLength(4)

		await hub().fetch('http://do/all', { method: 'DELETE' })
		expect((await vote({ ...FIELDS, Response: 'False' }, '206')).status).toBe(200)
		expect((await vote(FIELDS, '207')).status).toBe(200)
		expect(await frames()).toEqual([])

		expect((await ballots(SESSION, 205)).map((b) => [b.voter_id, b.init])).toEqual([
			[42, 1],
			[206, 0],
			[207, 0],
		])
	})

	test('a player may not call vote after vote', async () => {
		for (const id of [42, 205, 206, 207, 208]) await standIn(id, SESSION)

		expect((await vote(FIELDS)).status).toBe(200)
		// Another vote, on another player — still a CALL, so still refused.
		const again = await vote({ ...FIELDS, PlayerId: '206' })
		expect(again.status).toBe(429)
		expect(await again.json()).toEqual({
			success: false,
			error: 'You are calling votes too quickly!',
		})
		// Answering someone else's vote is never throttled...
		expect((await vote({ ...FIELDS, PlayerId: '206' }, '207')).status).toBe(200)
		expect((await vote({ ...FIELDS, PlayerId: '206' })).status).toBe(200)
		// ...and neither is re-voting in their own.
		expect((await vote(FIELDS)).status).toBe(200)

		// Once the cooldown has passed, they may call again.
		await env.DB.prepare(
			"UPDATE room_vote SET voted_at = '2000-01-01T00:00:00.000Z' WHERE voter_id = 42 AND init = 1"
		).run()
		expect((await vote({ ...FIELDS, PlayerId: '208' })).status).toBe(200)
	})

	test('a "no" cannot call a vote', async () => {
		await hub().fetch('http://do/all', { method: 'DELETE' })
		await standIn(42, SESSION)
		await standIn(205, SESSION)
		await standIn(206, SESSION)

		const res = await vote({ ...FIELDS, Response: 'False' })
		expect(res.status).toBe(409)
		expect(await res.json()).toEqual({ success: false, error: 'There is no vote in progress!' })
		expect(await ballots(SESSION, 205)).toEqual([])
		expect(await frames()).toEqual([])
	})

	// Otherwise yes ballots from a vote that failed would carry the next one on the same player.
	test('an expired vote’s ballots do not count toward the next', async () => {
		for (const id of [42, 217, 218, 219]) await standIn(id, TALLY_SESSION)
		const fields = { ...FIELDS, PlayerId: '217', GameSessionId: String(TALLY_SESSION) }

		// 42 calls it: one yes of four. Then the vote expires.
		expect((await vote(fields)).status).toBe(200)
		await env.DB.prepare("UPDATE room_vote SET voted_at = '2000-01-01T00:00:00.000Z'").run()

		// 218 calls a fresh one — counting 42's old yes, that would be two of four... and 219's
		// yes would make three and carry it. Without it, 219 makes two of four: a tie.
		expect((await vote(fields, '218')).status).toBe(200)
		expect((await vote(fields, '219')).status).toBe(200)
		expect(await inSession(217, TALLY_SESSION)).toBe(true)
		expect((await ballots(TALLY_SESSION, 217)).map((b) => b.init)).toEqual([1, 1, 0])
	})
})
