import XCTest
@testable import TimeTrackerCore

final class ModelsAndAPITests: XCTestCase {
    func testDecodesTimeEntriesFromBackendFixture() throws {
        let entries = try JSONDecoder().decode([TTTimeEntry].self, from: fixture("time_entries"))
        XCTAssertEqual(entries.count, 3)
        XCTAssertEqual(entries[0].id, 4558000486)
        XCTAssertEqual(entries[0].projectId, 190000554)
        XCTAssertEqual(entries[0].duration, 11520)
        XCTAssertEqual(entries[0].start, date("2026-09-15T14:55:00Z"))
        XCTAssertEqual(entries[0].stop, date("2026-09-15T18:07:00Z"))
        XCTAssertFalse(entries[0].isRunning)
        XCTAssertEqual(entries[1].elapsed(), 1500)
    }

    func testDecodesRunningEntryWithFractionalSeconds() throws {
        let e = try JSONDecoder().decode(TTTimeEntry.self, from: fixture("running_entry"))
        XCTAssertTrue(e.isRunning)
        XCTAssertNil(e.stop)
        XCTAssertLessThan(e.duration, 0)
        XCTAssertEqual(e.tags, ["meeting"])
        XCTAssertEqual(e.tagIds, [18000001])
        XCTAssertEqual(e.elapsed(now: e.start.addingTimeInterval(90)), 90)
    }

    func testDecodesProjectsClientsTagsSession() throws {
        let projects = try JSONDecoder().decode([TTProject].self, from: fixture("projects"))
        XCTAssertFalse(projects.isEmpty)
        XCTAssertEqual(projects[0].id, 200000454)
        XCTAssertEqual(projects[0].active, false)
        XCTAssertEqual(try JSONDecoder().decode([TTClient].self, from: fixture("clients")).first?.name, "Acme Apps")
        XCTAssertEqual(try JSONDecoder().decode([TTTag].self, from: fixture("tags")).first?.name, "meeting")
        let s = try JSONDecoder().decode(TTSession.self, from: fixture("session"))
        XCTAssertEqual(s.user.fullname, "Max Member")
        XCTAssertEqual(s.workspaces.first?.id, 1100001)
        XCTAssertEqual(s.workspaces.first?.admin, false)
    }

    func testDecodesReminderStatusAndFavoritesAndPreferences() throws {
        let r = try JSONDecoder().decode(ReminderStatus.self, from: fixture("reminder_status"))
        XCTAssertEqual(r.state, .due)
        XCTAssertEqual(r.deadlineLabel, "12 PM CET")
        XCTAssertEqual(r.deadline, date("2026-10-22T10:00:00Z"))
        let favs = try JSONDecoder().decode([TTFavorite].self, from: fixture("favorites"))
        XCTAssertEqual(favs.map(\.favoriteId), [12, 13])
        let prefs = try JSONDecoder().decode(PreferencesDict.self, from: fixture("preferences"))
        XCTAssertEqual(prefs["idle_minutes"]?.intValue, 7)
        let rules = AutoTrackRule.decodeList(prefs["autotracker_rules"])
        XCTAssertEqual(rules, [AutoTrackRule(keyword: "Figma", projectId: 150000409, description: "Design")])
        let sched = TrackReminderSchedule(preferences: prefs)
        XCTAssertEqual(sched.intervalMinutes, 45); XCTAssertEqual(sched.fromMinutes, 9 * 60 + 30); XCTAssertEqual(sched.weekdays, [1, 2, 3, 4])
    }

    func testUnknownReminderStateDoesNotFailDecoding() throws {
        let r = try JSONDecoder().decode(ReminderStatus.self, from: Data(#"{"state":"weird"}"#.utf8))
        XCTAssertEqual(r.state, .unknown)
    }

    func testEntryRoundTrip() throws {
        let e = entry(start: "2026-10-22T08:00:00Z", stop: "2026-10-22T09:30:00Z")
        let back = try JSONDecoder().decode(TTTimeEntry.self, from: JSONEncoder().encode(e))
        XCTAssertEqual(back.start, e.start); XCTAssertEqual(back.duration, 5400); XCTAssertEqual(back.tagIds, [3])
    }

    func testOnlyLatestWorkSignInCanCommitAfterAnAsyncWait() {
        let generation = WorkSignInGeneration()
        generation.advance()
        let older = generation.freshnessCheck()
        XCTAssertTrue(older())
        generation.advance()
        let newer = generation.freshnessCheck()

        // The older validation can return before the newer one has connected.
        XCTAssertFalse(older())
        XCTAssertTrue(newer())
        // If the newer validation completes first, the older one is still stale.
        XCTAssertFalse(older())
        generation.advance()
        XCTAssertFalse(newer())
    }

    func testConnectLink() {
        let l = ConnectLink(url: URL(string: "timetracker://connect?token=abc123&base=https%3A%2F%2Ftt.example.com")!)
        XCTAssertEqual(l?.token, "abc123"); XCTAssertEqual(l?.base?.absoluteString, "https://tt.example.com")
        XCTAssertNil(ConnectLink(url: URL(string: "timetracker://connect?base=https://x")!))
        XCTAssertNil(ConnectLink(url: URL(string: "https://connect?token=a")!))
        XCTAssertNil(ConnectLink(url: URL(string: "timetracker://other?token=a")!))
        XCTAssertNil(ConnectLink(url: URL(string: "timetracker://connect?token=a&base=javascript:alert(1)")!)?.base)
    }

    func testBasicAuthHeaderAndStartRequest() async throws {
        XCTAssertEqual(APIClient.basicAuth(token: "tok"), "Basic " + Data("tok:api_token".utf8).base64EncodedString())
        let t = MockTransport { req in
            XCTAssertEqual(req.value(forHTTPHeaderField: "Authorization"), APIClient.basicAuth(token: "tok"))
            return (200, try fixture("running_entry"))
        }
        let c = APIClient(baseURL: URL(string: "https://x.test/")!, token: "tok", transport: t)
        let e = try await c.createEntry(NewEntry(workspaceId: 1100001, description: "Hi", projectId: 5, start: date("2026-10-22T08:00:00Z")))
        XCTAssertEqual(e.id, 4558000499)
        let call = t.calls[0]
        XCTAssertEqual(call.method, "POST"); XCTAssertEqual(call.path, "/api/v9/workspaces/1100001/time_entries")
        let body = try JSONSerialization.jsonObject(with: call.body!) as! [String: Any]
        XCTAssertEqual(body["duration"] as? Int, -1)
        XCTAssertNil(body["stop"])
        XCTAssertEqual(body["start"] as? String, "2026-10-22T08:00:00Z")
        XCTAssertEqual(body["project_id"] as? Int, 5)
    }

    func testCurrentEntryNullAndErrors() async throws {
        let t = MockTransport { _ in (200, Data("null".utf8)) }
        let c = APIClient(baseURL: URL(string: "https://x.test")!, token: "t", transport: t)
        let cur = try await c.currentEntry()
        XCTAssertNil(cur)
        let bad = APIClient(baseURL: URL(string: "https://x.test")!, token: "t", transport: MockTransport { _ in (403, Data(#""Incorrect username and/or password""#.utf8)) })
        do { _ = try await bad.me(); XCTFail() } catch { XCTAssertEqual(error as? APIError, .unauthorized) }
        let srv = APIClient(baseURL: URL(string: "https://x.test")!, token: "t", transport: MockTransport { _ in (400, Data(#""Start time cannot be in the future""#.utf8)) })
        do { _ = try await srv.me(); XCTFail() } catch {
            XCTAssertEqual(error as? APIError, .http(status: 400, message: "Start time cannot be in the future"))
            XCTAssertFalse((error as! APIError).isTransient)
        }
        XCTAssertTrue(APIError.http(status: 503, message: "").isTransient)
        XCTAssertTrue(APIError.network("x").isTransient)
    }

    func testRunningEntriesReturnsEveryActiveTimer() async throws {
        let t = MockTransport { req in
            XCTAssertEqual(req.url?.path, "/api/v9/me/time_entries/running")
            let entries = [entry(id: 1, start: "2026-10-22T08:00:00Z", stop: nil),
                           entry(id: 2, start: "2026-10-22T07:50:00Z", stop: nil)]
            return (200, try JSONEncoder().encode(entries))
        }
        let c = APIClient(baseURL: URL(string: "https://x.test")!, token: "t", transport: t)
        let entries = try await c.runningEntries()
        XCTAssertEqual(entries.map(\.id), [1, 2])
        XCTAssertTrue(entries.allSatisfy(\.isRunning))
    }

    func testRunningEntriesFallsBackToCurrentOnOlderServers() async throws {
        let t = MockTransport { req in
            if req.url?.path.hasSuffix("/running") == true {
                return (422, Data(#"{"detail":[{"loc":["path","te_id"],"type":"int_parsing"}]}"#.utf8))
            }
            XCTAssertEqual(req.url?.path, "/api/v9/me/time_entries/current")
            return (200, try fixture("running_entry"))
        }
        let c = APIClient(baseURL: URL(string: "https://x.test")!, token: "t", transport: t)
        let entries = try await c.runningEntries()
        XCTAssertEqual(entries.map(\.id), [4558000499])
    }

    func testCreatesWorkspaceTagAndDecodesItsId() async throws {
        let t = MockTransport { req in
            XCTAssertEqual(req.url?.path, "/api/v9/workspaces/1/tags")
            XCTAssertEqual(req.httpMethod, "POST")
            let body = try XCTUnwrap(req.httpBody)
            XCTAssertEqual(try JSONDecoder().decode([String: String].self, from: body), ["name": "AI"])
            return (200, Data(#"{"id":8,"name":"AI","workspace_id":1}"#.utf8))
        }
        let c = APIClient(baseURL: URL(string: "https://x.test")!, token: "member", transport: t)
        let tag = try await c.createTag(workspaceId: 1, name: "AI")
        XCTAssertEqual(tag, TTTag(id: 8, name: "AI", workspaceId: 1))
    }

    func testUpdatePatchClearsProjectAndStopUsesPut() async throws {
        let t = MockTransport { _ in (200, try fixture("running_entry")) }
        let c = APIClient(baseURL: URL(string: "https://x.test")!, token: "t", transport: t)
        _ = try await c.updateEntry(workspaceId: 1, id: 2, patch: EntryPatch(clearProject: true))
        let body = try JSONSerialization.jsonObject(with: t.calls[0].body!) as! [String: Any]
        XCTAssertTrue(body["project_id"] is NSNull)
        _ = try await c.stopEntry(workspaceId: 1, id: 2, at: date("2026-10-22T09:00:00Z"))
        XCTAssertEqual(t.calls[1].method, "PUT")
        _ = try await c.stopEntry(workspaceId: 1, id: 2)
        XCTAssertEqual(t.calls[2].method, "PATCH"); XCTAssertEqual(t.calls[2].path, "/api/v9/workspaces/1/time_entries/2/stop")
    }

    func testMergeAppliesDeletions() {
        let a = entry(id: 1, start: "2026-10-22T08:00:00Z", stop: "2026-10-22T09:00:00Z")
        let b = entry(id: 2, start: "2026-10-22T09:00:00Z", stop: "2026-10-22T10:00:00Z")
        var deleted = a; deleted.serverDeletedAt = date("2026-10-22T11:00:00Z")
        var edited = b; edited.description = "Edited"
        let merged = Totals.merge([a, b], with: [deleted, edited])
        XCTAssertEqual(merged.map(\.id), [2]); XCTAssertEqual(merged[0].description, "Edited")
    }

    func testTotalsClipToRange() {
        let cal = gregorian("Europe/Madrid")
        let day = cal.startOfDay(for: date("2026-10-22T10:00:00Z"))
        let e = [entry(id: 1, start: "2026-10-21T21:00:00Z", stop: "2026-10-21T23:00:00Z"),  // 23:00-01:00 local, straddles midnight
                 entry(id: 2, start: "2026-10-22T08:00:00Z", stop: "2026-10-22T09:00:00Z")]
        XCTAssertEqual(Totals.seconds(of: e, from: day, to: day.addingTimeInterval(86400)), 3600 + 3600)
        let monday = Totals.startOfWeek(date("2026-10-22T10:00:00Z"), firstWeekday: 2, calendar: cal)
        XCTAssertEqual(cal.component(.weekday, from: monday), 2)
    }

    func testRecentDaysClipsCarryOverAtLocalMidnightAcrossDST() {
        let cal = gregorian("Europe/Madrid")
        let spring = entry(start: "2026-03-28T22:00:00Z", stop: "2026-03-29T23:00:00Z")
        let springDays = Totals.recentDays(of: [spring], now: date("2026-03-30T09:00:00Z"),
                                           days: 3, calendar: cal)
        XCTAssertEqual(springDays.map(\.day), [date("2026-03-29T22:00:00Z"), date("2026-03-28T23:00:00Z"),
                                                date("2026-03-27T23:00:00Z")])
        XCTAssertEqual(springDays.map(\.seconds), [3600, 23 * 3600, 3600])

        let fall = entry(start: "2026-10-24T22:00:00Z", stop: "2026-10-25T23:00:00Z")
        let fallDays = Totals.recentDays(of: [fall], now: date("2026-10-25T21:00:00Z"),
                                         days: 3, calendar: cal)
        XCTAssertEqual(fallDays.map(\.seconds), [25 * 3600])
    }

    func testWeekHonorsBeginningOfWeekAndDST() {
        let cal = gregorian("Europe/Madrid")
        let sunday = date("2026-03-29T12:00:00Z")
        let mondayWeek = Totals.week(containing: sunday, beginningOfWeek: 1, calendar: cal)
        XCTAssertEqual(mondayWeek.start, date("2026-03-22T23:00:00Z"))
        XCTAssertEqual(mondayWeek.end, date("2026-03-29T22:00:00Z"))
        for first in [0, 7] {
            let sundayWeek = Totals.week(containing: sunday, beginningOfWeek: first, calendar: cal)
            XCTAssertEqual(sundayWeek.start, date("2026-03-28T23:00:00Z"))
            XCTAssertEqual(sundayWeek.end, date("2026-04-04T22:00:00Z"))
        }
    }

    func testImportMirrorsProjectAfterRawMerges() throws {
        var imported = entry(id: 1, start: "2026-11-20T10:00:00Z", stop: "2026-11-20T11:00:00Z")
        imported.userId = 12
        imported.source = "toggl-import"
        var native = imported
        native.id = 2
        native.source = "timetracker"
        let decoded = try JSONDecoder().decode(TTTimeEntry.self, from: JSONEncoder().encode(native))
        XCTAssertEqual(decoded.source, "timetracker")
        let raw = Totals.merge([imported], with: [decoded])
        XCTAssertEqual(Totals.withoutImportMirrors(raw).map(\.id), [1])

        var duplicate = native
        duplicate.id = 3
        XCTAssertEqual(Totals.withoutImportMirrors(raw + [duplicate]).count, 3)
        duplicate.createdWith = "duplicate"
        XCTAssertEqual(Set(Totals.withoutImportMirrors(raw + [duplicate]).map(\.id)), [1, 3])

        imported.serverDeletedAt = date("2026-11-21T10:00:00Z")
        XCTAssertEqual(Totals.withoutImportMirrors(Totals.merge(raw, with: [imported])).map(\.id), [2])
    }
}
