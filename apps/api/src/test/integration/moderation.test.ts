import { env } from 'cloudflare:test'
import { exports } from 'cloudflare:workers'
import '../../api.app'
import { banFromReport, createReport, getActiveBan, getBansInForce, getReportById, getReportsAgainst, getTopReported, isPlayerBanned, searchReports } from '../../reports-db'
import { getWarningsAgainst } from '../../warnings-db'
import { beforeAll, describe, expect, test } from 'vitest'
import { ORIGIN, bearer, setupSchema } from './support/harness'

beforeAll(setupSchema)

describe('player reports', () => {
	const submit = async (fields: Record<string, string>, headers?: Record<string, string>) =>
		exports.default.fetch(`${ORIGIN}/api/PlayerReporting/v3/create`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
			body: new URLSearchParams(fields),
		})

	test('POST /api/PlayerReporting/v3/create records the report', async () => {
		const res = await submit(
			{
				PlayerIdReported: '205',
				ReportCategory: '100',
				Details: 'ya know',
				HeightReporter: '1.64',
				HeightReported: '1.65',
				RoomId: '58',
				RoomInstanceType: 'Public',
			},
			await bearer()
		)
		expect(res.status).toBe(200)
		// `error` is an empty string, not null — the real service's envelope. `value` is the
		// stored row, which the website's moderation panel opens the ban dialog on.
		const body = (await res.json()) as { success: boolean; error: string; value: unknown }
		expect(body).toMatchObject({ success: true, error: '' })

		const [row] = await getReportsAgainst(env.DB, 205)
		// The envelope carries the stored row itself, not just a success flag.
		expect(body.value).toEqual(row)
		expect(row).toMatchObject({
			// The reporter is the token's subject, not a body field.
			reporter_player_id: 42,
			reported_player_id: 205,
			report_category: 100,
			details: 'ya know',
			height_reporter: 1.64,
			height_reported: 1.65,
			room_id: 58,
			room_instance_type: 'Public',
		})
		expect(row?.created_at).toBeTruthy()
	})

	// Everything but the reported player is optional — a report raised outside a room
	// carries no RoomId, and 0 means "no room" rather than room zero.
	test('POST /api/PlayerReporting/v3/create stores absent fields as null', async () => {
		const res = await submit({ PlayerIdReported: '206', RoomId: '0' }, await bearer())
		expect(res.status).toBe(200)

		const [row] = await getReportsAgainst(env.DB, 206)
		expect(row).toMatchObject({
			reporter_player_id: 42,
			reported_player_id: 206,
			report_category: 0,
			details: null,
			height_reporter: null,
			height_reported: null,
			room_id: null,
			room_instance_type: null,
		})
	})

	// Append-only: a second report against the same player is a second row.
	test('POST /api/PlayerReporting/v3/create appends rather than dedupes', async () => {
		await submit({ PlayerIdReported: '207', Details: 'first' }, await bearer())
		await submit({ PlayerIdReported: '207', Details: 'second' }, await bearer())
		const rows = await getReportsAgainst(env.DB, 207)
		expect(rows).toHaveLength(2)
		// Newest first.
		expect(rows.map((r) => r.details)).toEqual(['second', 'first'])
	})

	test('POST /api/PlayerReporting/v3/create 401s without a bearer token', async () => {
		const res = await submit({ PlayerIdReported: '205' })
		expect(res.status).toBe(401)
	})

	test('POST /api/PlayerReporting/v3/create 400s without a reported player', async () => {
		const res = await submit({ Details: 'ya know' }, await bearer())
		expect(res.status).toBe(400)
		// Same envelope as the success branch — the client parses only one shape.
		expect(await res.json()).toEqual({ success: false, error: 'PlayerIdReported is required' })
	})

	// A report is filed unbanned; a moderator converting it into a ban is what the
	// `banned` / `ban_expires` columns are for. `match` and `auth` read exactly this.
	test('a report is filed unbanned', async () => {
		await submit({ PlayerIdReported: '210' }, await bearer())
		const [row] = await getReportsAgainst(env.DB, 210)
		expect(row).toMatchObject({ banned: 0, ban_expires: null })
		expect(await isPlayerBanned(env.DB, 210)).toBe(false)
	})

	test('banFromReport bans the reported player, permanently by default', async () => {
		await submit({ PlayerIdReported: '211', Details: 'the evidence' }, await bearer())
		const [row] = await getReportsAgainst(env.DB, 211)

		const banned = await banFromReport(env.DB, row!.id)
		expect(banned).toMatchObject({ banned: 1, ban_expires: null })
		// The report the ban was made from is still attached to it — the point of
		// banning on the row rather than in a table of its own.
		expect(banned?.details).toBe('the evidence')
		expect(await isPlayerBanned(env.DB, 211)).toBe(true)
		// It bans the REPORTED player, not the reporter who filed it.
		expect(await isPlayerBanned(env.DB, 42)).toBe(false)
	})

	// A timed ban lifts itself: nothing clears the flag, the expiry just passes.
	test('a ban with a past expiry is no longer in force', async () => {
		await submit({ PlayerIdReported: '212' }, await bearer())
		const [row] = await getReportsAgainst(env.DB, 212)
		await banFromReport(env.DB, row!.id, { banExpires: '2020-01-01T00:00:00.000Z' })

		expect(await isPlayerBanned(env.DB, 212)).toBe(false)
		// Still on the row, as the record that it happened.
		expect((await getReportsAgainst(env.DB, 212))[0]).toMatchObject({ banned: 1 })
		// And in force while it lasted.
		expect(await isPlayerBanned(env.DB, 212, new Date('2019-06-01T00:00:00.000Z'))).toBe(true)
	})

	test('a ban with a future expiry is in force', async () => {
		await submit({ PlayerIdReported: '213' }, await bearer())
		const [row] = await getReportsAgainst(env.DB, 213)
		const expires = new Date(Date.now() + 86_400_000).toISOString()
		await banFromReport(env.DB, row!.id, { banExpires: expires })

		expect(await isPlayerBanned(env.DB, 213)).toBe(true)
		expect((await getActiveBan(env.DB, 213))?.ban_expires).toBe(expires)
	})

	// Two bans in force: the longest-lasting one is the one reported, so a fresh short
	// ban can't shorten a standing permanent one.
	test('getActiveBan prefers the permanent ban', async () => {
		await submit({ PlayerIdReported: '214', Details: 'timed' }, await bearer())
		await submit({ PlayerIdReported: '214', Details: 'permanent' }, await bearer())
		const rows = await getReportsAgainst(env.DB, 214)
		const timed = rows.find((r) => r.details === 'timed')!
		const permanent = rows.find((r) => r.details === 'permanent')!
		await banFromReport(env.DB, timed.id, {
			banExpires: new Date(Date.now() + 3_600_000).toISOString(),
		})
		await banFromReport(env.DB, permanent.id)

		expect(await getActiveBan(env.DB, 214)).toMatchObject({ details: 'permanent' })
	})

	test('banFromReport with banned:false lifts the ban and clears the expiry', async () => {
		await submit({ PlayerIdReported: '215' }, await bearer())
		const [row] = await getReportsAgainst(env.DB, 215)
		await banFromReport(env.DB, row!.id, { banExpires: '2999-01-01T00:00:00.000Z' })
		expect(await isPlayerBanned(env.DB, 215)).toBe(true)

		const lifted = await banFromReport(env.DB, row!.id, { banned: false })
		expect(lifted).toMatchObject({ banned: 0, ban_expires: null })
		expect(await isPlayerBanned(env.DB, 215)).toBe(false)
	})

	// No such report — the caller can tell that from having banned nobody.
	test('banFromReport returns null for an unknown report', async () => {
		expect(await banFromReport(env.DB, 999_999)).toBeNull()
	})

	// The audit trail 0020 added: who handed the ban down, and when. `banned_at` is not
	// bookkeeping — it is what the client's block screen counts the ban from (see
	// `banBlockDetails`), which is why a lift has to clear it along with the flag.
	test('banFromReport records the acting moderator and the instant it landed', async () => {
		await submit({ PlayerIdReported: '216' }, await bearer())
		const [row] = await getReportsAgainst(env.DB, 216)
		// An unactioned report carries neither.
		expect(row).toMatchObject({ banned_by_player_id: null, banned_at: null })

		const before = Date.now()
		const banned = await banFromReport(env.DB, row!.id, { bannedBy: 9001 })
		expect(banned!.banned_by_player_id).toBe(9001)
		expect(Date.parse(banned!.banned_at!)).toBeGreaterThanOrEqual(before)
		// Stamped by the write, so it is the ban's own time rather than the report's.
		expect(banned!.banned_at).not.toBe(row!.created_at)

		// A lift clears all four together. Leaving `banned_at` behind on an unbanned row
		// would read as a ban to anything checking the timestamp.
		const lifted = await banFromReport(env.DB, row!.id, { banned: false })
		expect(lifted).toMatchObject({
			banned: 0,
			ban_expires: null,
			banned_by_player_id: null,
			banned_at: null,
		})
	})

	// The moderation READS — searchReports / getTopReported / getBansInForce. No endpoint
	// on this worker calls them: they back the staff panel `www` serves (`/api/staff/*`),
	// which imports them, because the panel is a recflare addition with no counterpart in
	// the real service while the SQL belongs with the table. Tested here, where the table
	// and its migrations live.
	describe('moderation reads', () => {
		test('searchReports filters, orders newest-first and counts the full match', async () => {
			const target = 3300
			await createReport(env.DB, {
				reporterPlayerId: 3301,
				reportedPlayerId: target,
				reportCategory: 101,
				details: 'one',
			})
			await createReport(env.DB, {
				reporterPlayerId: 3302,
				reportedPlayerId: target,
				reportCategory: 102,
				details: 'two',
			})
			await createReport(env.DB, { reporterPlayerId: 3301, reportedPlayerId: 3399 })

			const byPlayer = await searchReports(env.DB, { reportedPlayerId: target })
			expect(byPlayer.total).toBe(2)
			// `ORDER BY id DESC` — the id is AUTOINCREMENT, so it is already chronological
			// and is the primary key, where `created_at` is unindexed.
			expect(byPlayer.reports.map((r) => r.details)).toEqual(['two', 'one'])

			expect((await searchReports(env.DB, { reporterPlayerId: 3302 })).total).toBe(1)
			expect(
				(await searchReports(env.DB, { reportedPlayerId: target, reportCategory: 101 })).total
			).toBe(1)

			// `take` pages the ROWS; `total` stays the unpaged count of the same predicate, so
			// a pager can say "3–4 of 9" without asking twice.
			const page = await searchReports(env.DB, { reportedPlayerId: target }, { take: 1 })
			expect(page.reports).toHaveLength(1)
			expect(page.total).toBe(2)
		})

		test('searchReports filters on the ban FLAG, expired bans included', async () => {
			const report = await createReport(env.DB, {
				reporterPlayerId: 3311,
				reportedPlayerId: 3310,
			})
			// Banned, and the ban has since run out — so it is not in force, but it IS a
			// report that was actioned, which is what a moderator reviewing their own work
			// is looking for.
			await banFromReport(env.DB, report.id, { banExpires: '2020-01-01T00:00:00.000Z' })

			expect((await searchReports(env.DB, { reportedPlayerId: 3310, banned: true })).total).toBe(1)
			expect((await searchReports(env.DB, { reportedPlayerId: 3310, banned: false })).total).toBe(0)
			// An omitted filter is BOTH, not false.
			expect((await searchReports(env.DB, { reportedPlayerId: 3310 })).total).toBe(1)
		})

		test('searchReports windows on created_at, with an exclusive upper bound', async () => {
			const report = await createReport(env.DB, {
				reporterPlayerId: 3321,
				reportedPlayerId: 3320,
			})
			const filed = '2024-06-15T12:00:00.000Z'
			await env.DB.prepare('UPDATE report SET created_at = ?2 WHERE id = ?1')
				.bind(report.id, filed)
				.run()

			const inWindow = await searchReports(env.DB, {
				reportedPlayerId: 3320,
				from: '2024-06-01T00:00:00.000Z',
				to: '2024-07-01T00:00:00.000Z',
			})
			expect(inWindow.total).toBe(1)

			// `from` is inclusive, `to` exclusive — which is what makes day-boundary windows
			// composable rather than double-counting the row on the seam.
			expect((await searchReports(env.DB, { reportedPlayerId: 3320, from: filed })).total).toBe(1)
			expect((await searchReports(env.DB, { reportedPlayerId: 3320, to: filed })).total).toBe(0)
		})

		test('getTopReported ranks distinct reporters ahead of raw count', async () => {
			// Four reports from one person, against one player…
			for (let i = 0; i < 4; i++) {
				await createReport(env.DB, { reporterPlayerId: 3331, reportedPlayerId: 3330 })
			}
			// …and three reports from three different people, against another.
			for (const reporter of [3341, 3342, 3343]) {
				await createReport(env.DB, { reporterPlayerId: reporter, reportedPlayerId: 3340 })
			}

			const rows = await getTopReported(env.DB, { minReports: 3 })
			const feud = rows.find((r) => r.playerId === 3330)
			const real = rows.find((r) => r.playerId === 3340)
			expect(feud).toMatchObject({ reports: 4, distinctReporters: 1 })
			expect(real).toMatchObject({ reports: 3, distinctReporters: 3 })
			// Fewer reports, but from more people — so ahead. One player filing twenty
			// reports about someone they are feuding with must not top the queue.
			expect(rows.indexOf(real!)).toBeLessThan(rows.indexOf(feud!))
		})

		test('getTopReported windows, thresholds, and flags a ban in force', async () => {
			for (const reporter of [3351, 3352, 3353]) {
				await createReport(env.DB, { reporterPlayerId: reporter, reportedPlayerId: 3350 })
			}
			// Backdate them all a year, so only an all-time read sees them. The default
			// window is 30 days precisely so the queue is who is a problem NOW — an account
			// that collected reports last year and stopped would otherwise sit at the top
			// forever.
			await env.DB.prepare('UPDATE report SET created_at = ?1 WHERE reported_player_id = 3350')
				.bind(new Date(Date.now() - 365 * 86_400_000).toISOString())
				.run()

			expect(
				(await getTopReported(env.DB, { minReports: 1 })).map((r) => r.playerId)
			).not.toContain(3350)
			const allTime = await getTopReported(env.DB, { sinceDays: null, minReports: 1 })
			expect(allTime.map((r) => r.playerId)).toContain(3350)
			expect(allTime.find((r) => r.playerId === 3350)?.bannedNow).toBe(false)

			// A ban in force is decided in the same statement, so the queue can skip the
			// ones already dealt with.
			const [row] = await getReportsAgainst(env.DB, 3350)
			await banFromReport(env.DB, row!.id)
			const banned = await getTopReported(env.DB, { sinceDays: null, minReports: 1 })
			expect(banned.find((r) => r.playerId === 3350)?.bannedNow).toBe(true)
		})

		// The standing-bans list exists to catch MISTAKES, so it is ordered by when the ban
		// landed: the one most likely to be wrong is the one just handed down. Ordering by
		// severity instead would bury a fresh one-day ban under every permanent ban ever
		// issued.
		test('getBansInForce puts the most recently handed-down ban first', async () => {
			const first = await createReport(env.DB, { reporterPlayerId: 3371, reportedPlayerId: 3370 })
			const second = await createReport(env.DB, { reporterPlayerId: 3373, reportedPlayerId: 3372 })
			const third = await createReport(env.DB, { reporterPlayerId: 3375, reportedPlayerId: 3374 })

			// Handed down oldest-first, and deliberately mixed in severity: the permanent one
			// is banned FIRST, so an order by "longest lasting" would float it to the top.
			await banFromReport(env.DB, first.id)
			await env.DB.prepare('UPDATE report SET banned_at = ?2 WHERE id = ?1')
				.bind(first.id, '2024-01-01T00:00:00.000Z')
				.run()
			await banFromReport(env.DB, second.id, { banExpires: '2999-01-01T00:00:00.000Z' })
			await env.DB.prepare('UPDATE report SET banned_at = ?2 WHERE id = ?1')
				.bind(second.id, '2024-06-01T00:00:00.000Z')
				.run()
			await banFromReport(env.DB, third.id, { banExpires: '2999-01-01T00:00:00.000Z' })
			await env.DB.prepare('UPDATE report SET banned_at = ?2 WHERE id = ?1')
				.bind(third.id, '2025-01-01T00:00:00.000Z')
				.run()

			const ordered = (await getBansInForce(env.DB))
				.map((b) => b.id)
				.filter((id) => [first.id, second.id, third.id].includes(id))
			expect(ordered).toEqual([third.id, second.id, first.id])
		})

		// A ban set before 0020 added `banned_at` has only its report's date to sort by —
		// the same fallback the block screen uses. Without the coalesce every such row would
		// sort as NULL: all at one end, in no order at all.
		test('getBansInForce falls back to created_at for a ban with no banned_at', async () => {
			const old = await createReport(env.DB, { reporterPlayerId: 3381, reportedPlayerId: 3380 })
			const recent = await createReport(env.DB, { reporterPlayerId: 3383, reportedPlayerId: 3382 })
			// The pre-migration shape: banned, with no record of when.
			await env.DB.prepare(
				'UPDATE report SET banned = 1, banned_at = NULL, created_at = ?2 WHERE id = ?1'
			)
				.bind(old.id, '2023-01-01T00:00:00.000Z')
				.run()
			await banFromReport(env.DB, recent.id)

			const ordered = (await getBansInForce(env.DB))
				.map((b) => b.id)
				.filter((id) => [old.id, recent.id].includes(id))
			// The undated one sorts by its report's date, so it lands behind today's ban
			// rather than at an arbitrary end of the list.
			expect(ordered).toEqual([recent.id, old.id])
		})

		test('getBansInForce lists in-force bans only, and getReportById reads one row', async () => {
			const permanent = await createReport(env.DB, {
				reporterPlayerId: 3361,
				reportedPlayerId: 3360,
			})
			const expired = await createReport(env.DB, {
				reporterPlayerId: 3363,
				reportedPlayerId: 3362,
			})
			await banFromReport(env.DB, permanent.id, { bannedBy: 9002 })
			await banFromReport(env.DB, expired.id, { banExpires: '2020-01-01T00:00:00.000Z' })

			const ids = (await getBansInForce(env.DB)).map((b) => b.id)
			expect(ids).toContain(permanent.id)
			// A ban that has served its time is not in force, though the row stays as the
			// record that it happened — the same rule `getActiveBan` applies.
			expect(ids).not.toContain(expired.id)

			const one = await getReportById(env.DB, permanent.id)
			expect(one).toMatchObject({ id: permanent.id, banned: 1, banned_by_player_id: 9002 })
			expect(await getReportById(env.DB, 999_999)).toBeNull()
		})
	})

	// What the banned player is TOLD. The block screen reads this; it's the same row
	// matchmake and login refuse on, described rather than merely enforced.
	describe('moderationBlockDetails', () => {
		// All sixteen keys the 2025 client's decoder names, every one at its "none" value.
		const NOT_BLOCKED = {
			ReportCategory: -1,
			Duration: 0,
			GameSessionId: 0,
			IsHostKick: false,
			Message: null,
			PlayerIdReporter: null,
			IsBan: false,
			IsVoiceModAutoban: false,
			IsDeviceBan: false,
			IsWarning: false,
			VoteKickReason: null,
			TimeoutStartedAt: null,
			AssociatedAccountUsername: null,
			ShowCreatorCodeOfConduct: false,
			TopMessageOverride: null,
			BottomMessageOverride: null,
		}
		const details = async (method: string, sub: string) => {
			const res = await exports.default.fetch(
				`${ORIGIN}/api/PlayerReporting/v1/moderationBlockDetails`,
				{ method, headers: await bearer(sub) }
			)
			expect(res.status).toBe(200)
			return res.json()
		}

		// The client POSTs this with no body, despite it being a pure read; the route
		// answers GET as well, and both methods serve the same body.
		test.each(['GET', 'POST'])(
			'%s reports "not blocked" for an unbanned player',
			async (method) => {
				// A report against them that nobody acted on is not a block.
				await submit({ PlayerIdReported: '220' }, await bearer())
				// ReportCategory -1 = Unknown (0 is a real category). Message is null, not the
				// reference stub's empty string — the client tells "no message" from a blank one.
				expect(await details(method, '220')).toEqual(NOT_BLOCKED)
			}
		)

		test('401s without a bearer token', async () => {
			const res = await exports.default.fetch(
				`${ORIGIN}/api/PlayerReporting/v1/moderationBlockDetails`
			)
			expect(res.status).toBe(401)
		})

		// `Duration` is the seconds LEFT — the client counts it down from receipt. A permanent
		// ban runs for the largest span the int holds, and `TimeoutStartedAt` stays null: the
		// client does not pair it with `Duration` for a ban.
		test('describes a permanent ban', async () => {
			await submit(
				{ PlayerIdReported: '221', ReportCategory: '102', Details: 'slurs' },
				await bearer()
			)
			const [row] = await getReportsAgainst(env.DB, 221)
			await banFromReport(env.DB, row!.id)

			expect(await details('POST', '221')).toEqual({
				...NOT_BLOCKED,
				ReportCategory: 102,
				Duration: 2_147_483_647,
				IsBan: true,
				// A fixed message — the report's `details` are the reporter's words, and
				// the reporter is not shown to the player they reported (PlayerIdReporter
				// stays null).
				Message: 'Rule violation',
			})
		})

		// A fresh timed ban: the seconds left are (within the write's latency) the whole ban.
		test('describes a timed ban as the seconds left as of the request', async () => {
			await submit({ PlayerIdReported: '222', ReportCategory: '103' }, await bearer())
			const [row] = await getReportsAgainst(env.DB, 222)
			const banExpires = new Date(Date.now() + 3600 * 1000)
			await banFromReport(env.DB, row!.id, { banExpires: banExpires.toISOString() })

			// `Duration` is asserted as a range below, so it is left out of the object match
			// — NOT_BLOCKED carries a 0 for it, which would win over the real value.
			const { Duration: _duration, ...unblocked } = NOT_BLOCKED
			const body = (await details('GET', '222')) as Record<string, unknown>
			expect(body).toMatchObject({
				...unblocked,
				ReportCategory: 103,
				IsBan: true,
				Message: 'Rule violation',
				TimeoutStartedAt: null,
			})
			// Within a second of the hour: however long the write took has already elapsed.
			expect(body.Duration).toBeGreaterThan(3595)
			expect(body.Duration).toBeLessThanOrEqual(3600)
		})

		// The case the bug lived in: a player signing in AFTER the ban was handed down. The
		// client counts `Duration` down from the moment it receives it, so it must be what is
		// left NOW — not the ban's full span from `banned_at`, which read as the whole ban
		// still to run at every sign-in (and only looked right in the mid-session kick frame,
		// sent at the instant the span and the remainder are the same).
		test('counts down: a ban handed down a day ago has a day less to run', async () => {
			await submit({ PlayerIdReported: '224', ReportCategory: '102' }, await bearer())
			const [row] = await getReportsAgainst(env.DB, 224)
			// A seven-day ban handed down yesterday: six days left.
			const banned = await banFromReport(env.DB, row!.id, {
				banExpires: new Date(Date.now() + 6 * 86_400_000).toISOString(),
			})
			await env.DB.prepare('UPDATE report SET banned_at = ?2 WHERE id = ?1')
				.bind(row!.id, new Date(Date.now() - 86_400_000).toISOString())
				.run()

			const body = (await details('GET', '224')) as Record<string, unknown>
			expect(body.IsBan).toBe(true)
			expect(body.Duration).toBeGreaterThan(6 * 86_400 - 5)
			expect(body.Duration).toBeLessThanOrEqual(6 * 86_400)
			// The start is not on the wire at all: null, not `banned_at`.
			expect(body.TimeoutStartedAt).toBeNull()
			expect(banned!.banned_at).not.toBeNull()
		})

		// A row banned BEFORE 0020 added `banned_at` reads the same as any other: the
		// remainder needs only `ban_expires`.
		test('reads a ban with no recorded banned_at the same way', async () => {
			await submit({ PlayerIdReported: '225', ReportCategory: '101' }, await bearer())
			const [row] = await getReportsAgainst(env.DB, 225)
			await env.DB.prepare(
				`UPDATE report SET banned = 1, ban_expires = ?2, banned_at = NULL WHERE id = ?1`
			)
				.bind(row!.id, new Date(Date.now() + 3600 * 1000).toISOString())
				.run()

			const { Duration: _duration, ...unblocked } = NOT_BLOCKED
			const body = (await details('GET', '225')) as Record<string, unknown>
			expect(body).toMatchObject({
				...unblocked,
				ReportCategory: 101,
				IsBan: true,
				Message: 'Rule violation',
			})
			expect(body.Duration).toBeGreaterThan(3595)
			expect(body.Duration).toBeLessThanOrEqual(3600)
		})

		// A ban that has served its time is not a block, even though the row still says
		// `banned = 1` — the same rule `getActiveBan` applies for matchmake and login.
		test('reports "not blocked" once a ban has expired', async () => {
			await submit({ PlayerIdReported: '223' }, await bearer())
			const [row] = await getReportsAgainst(env.DB, 223)
			await banFromReport(env.DB, row!.id, { banExpires: '2020-01-01T00:00:00.000Z' })

			expect(await details('GET', '223')).toEqual(NOT_BLOCKED)
		})

		// Le ban posé depuis le SITE (`econ` `POST /api/site/ban`) ne vit pas dans `report`
		// mais sur le blob du compte. Sans cette lecture, un joueur banni depuis le site était
		// refusé au login sans jamais voir l'écran qui explique son ban.
		test('describes a ban set from the site', async () => {
			await env.DB.prepare('INSERT OR IGNORE INTO account (data) VALUES (?1)')
				.bind(
					JSON.stringify({
						accountId: 226,
						username: 'SiteBanned',
						banned: 1,
						banReason: 'Triche',
						banUntil: null,
					})
				)
				.run()

			expect(await details('POST', '226')).toEqual({
				...NOT_BLOCKED,
				// 6 = conduite en jeu : un ban du site n'a pas de signalement à citer.
				ReportCategory: 6,
				Duration: 2_147_483_647,
				IsBan: true,
				// Le motif écrit par l'administration du site nomme le ban.
				Message: 'Triche',
				// La ligne d'aide renvoie vers Rec Blue, pas vers le support de Rec Room.
				BottomMessageOverride: 'Pour toute information, contacte-nous sur recblue.net',
			})
		})

		test('counts down a site ban and ignores an expired one', async () => {
			await env.DB.prepare('INSERT OR IGNORE INTO account (data) VALUES (?1)')
				.bind(
					JSON.stringify({
						accountId: 227,
						username: 'SiteTimed',
						banned: 1,
						banUntil: new Date(Date.now() + 3600 * 1000).toISOString(),
					})
				)
				.run()

			const {
				Duration: _duration,
				BottomMessageOverride: _help,
				...unblocked
			} = NOT_BLOCKED
			const body = (await details('GET', '227')) as Record<string, unknown>
			// Sans motif écrit par l'administration, c'est le message fixe des bans de
			// signalement que l'écran affiche.
			expect(body).toMatchObject({
				...unblocked,
				ReportCategory: 6,
				IsBan: true,
				Message: 'Rule violation',
				BottomMessageOverride: 'Pour toute information, contacte-nous sur recblue.net',
			})
			expect(body.Duration).toBeGreaterThan(3595)
			expect(body.Duration).toBeLessThanOrEqual(3600)

			// Une date de fin passée lève le ban sans que personne n'ait à le retirer.
			await env.DB.prepare(
				`UPDATE account SET data = json_set(data, '$.banUntil', '2020-01-01T00:00:00.000Z')
				 WHERE account_id = 227`
			).run()
			expect(await details('GET', '227')).toEqual(NOT_BLOCKED)
		})

		// Le bouton « Ban appeal code » : la route manquait, le client affichait donc
		// « An error occurred » sous son propre écran de bannissement.
		test('serves a ban appeal code', async () => {
			const anon = await exports.default.fetch(`${ORIGIN}/api/banappeal/generateCode`)
			expect(anon.status).toBe(401)

			const res = await exports.default.fetch(`${ORIGIN}/api/banappeal/generateCode`, {
				headers: await bearer('228'),
			})
			expect(res.status).toBe(200)
			const body = (await res.json()) as { success?: boolean; error?: string; value?: string }
			expect(body.success).toBe(true)
			expect(body.error).toBe('')
			// Le client fait `new Uri(value)` puis l'ouvre : une chaîne qui n'est pas une URI
			// absolue levait `UriFormatException` au clic. Le bouton ouvre donc le client
			// mail vers le support Rec Blue, le code en objet.
			expect(body.value).toMatch(
				/^mailto:support@recblue\.net\?subject=Ban%20appeal%20[A-Z0-9]{8}$/
			)
		})
	})
})


describe('player warnings', () => {
	const MOD = ['gameClient', 'moderator']

	const issue = async (fields: Record<string, string>, headers?: Record<string, string>) =>
		exports.default.fetch(`${ORIGIN}/api/playerwarnings`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
			body: new URLSearchParams(fields),
		})

	test('POST /api/playerwarnings records the warning', async () => {
		const res = await issue(
			{
				WarnedPlayerId: '205',
				ReportCategory: '101',
				DisplayReason: 'Sexual gestures',
				ModeratorNote: 'dfg',
			},
			await bearer('42', MOD)
		)
		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({ success: true, error: '' })

		const [row] = await getWarningsAgainst(env.DB, 205)
		expect(row).toMatchObject({
			// The moderator is the token's subject, not a body field.
			moderator_player_id: 42,
			warned_player_id: 205,
			report_category: 101,
			display_reason: 'Sexual gestures',
			moderator_note: 'dfg',
		})
		expect(row?.created_at).toBeTruthy()
	})

	test('POST /api/playerwarnings stores absent fields as null', async () => {
		const res = await issue({ WarnedPlayerId: '206' }, await bearer('42', MOD))
		expect(res.status).toBe(200)

		const [row] = await getWarningsAgainst(env.DB, 206)
		expect(row).toMatchObject({
			warned_player_id: 206,
			report_category: 0,
			display_reason: null,
			moderator_note: null,
		})
	})

	// Append-only, like reports: warning the same player twice is two rows.
	test('POST /api/playerwarnings appends rather than dedupes', async () => {
		await issue({ WarnedPlayerId: '207', ModeratorNote: 'first' }, await bearer('42', MOD))
		await issue({ WarnedPlayerId: '207', ModeratorNote: 'second' }, await bearer('42', MOD))
		const rows = await getWarningsAgainst(env.DB, 207)
		expect(rows).toHaveLength(2)
		// Newest first.
		expect(rows.map((r) => r.moderator_note)).toEqual(['second', 'first'])
	})

	test('POST /api/playerwarnings 401s without a bearer token', async () => {
		const res = await issue({ WarnedPlayerId: '205' })
		expect(res.status).toBe(401)
	})

	// A valid token is not enough — a plain player's carries neither staff role.
	// Nothing is written on the rejected branch.
	test('POST /api/playerwarnings 403s without a staff role', async () => {
		for (const roles of [undefined, ['gameClient']]) {
			const res = await issue({ WarnedPlayerId: '208' }, await bearer('42', roles))
			expect(res.status).toBe(403)
			expect(await res.json()).toEqual({ success: false, error: 'Forbidden' })
		}
		expect(await getWarningsAgainst(env.DB, 208)).toHaveLength(0)
	})

	// `developer` gets in as well as `moderator` — staff hold both.
	test('POST /api/playerwarnings accepts the developer role', async () => {
		const res = await issue(
			{ WarnedPlayerId: '209' },
			await bearer('42', ['gameClient', 'developer'])
		)
		expect(res.status).toBe(200)
		expect(await getWarningsAgainst(env.DB, 209)).toHaveLength(1)
	})

	test('POST /api/playerwarnings 400s without a warned player', async () => {
		const res = await issue({ ModeratorNote: 'dfg' }, await bearer('42', MOD))
		expect(res.status).toBe(400)
		expect(await res.json()).toEqual({ success: false, error: 'WarnedPlayerId is required' })
	})
})
