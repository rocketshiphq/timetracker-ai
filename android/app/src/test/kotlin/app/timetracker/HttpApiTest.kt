package app.timetracker

import app.timetracker.data.*
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import java.time.Instant
import java.util.Base64

class HttpApiTest {
    private lateinit var server: MockWebServer
    private lateinit var api: HttpApi

    @Before fun setUp() { server = MockWebServer().also { it.start() }; api = HttpApi(server.url("/").toString(), "tok123") }
    @After fun tearDown() { server.shutdown() }

    private fun json(body: String, code: Int = 200) = MockResponse().setResponseCode(code).setHeader("Content-Type", "application/json").setBody(body)

    @Test fun sendsBasicAuthAndDecodesSession() = runTest {
        server.enqueue(json("""{"user":{"id":7,"email":"a@b.c","fullname":"A B","default_workspace_id":3},"workspaces":[{"id":3,"name":"W"}]}"""))
        val s = api.session()
        val req = server.takeRequest()
        assertEquals("/tt/v1/session", req.path)
        assertEquals("Basic " + Base64.getEncoder().encodeToString("tok123:api_token".toByteArray()), req.getHeader("Authorization"))
        assertEquals("A B", s.user.displayName); assertEquals(3L, s.workspaces.single().id)
    }

    @Test fun startTimerBodyUsesDurationMinusOne() = runTest {
        server.enqueue(json("""{"id":9,"workspace_id":3,"start":"2026-10-20T09:00:00Z","stop":null,"duration":-1,"description":"hi"}"""))
        val e = api.createEntry(NewEntry(3, "hi", projectId = 4, tagIds = listOf(1, 2), billable = true, start = Instant.parse("2026-10-20T09:00:00Z")))
        val req = server.takeRequest()
        assertEquals("POST", req.method); assertEquals("/api/v9/workspaces/3/time_entries", req.path)
        val b = TTJson.parseToJsonElement(req.body.readUtf8()).jsonObject
        assertEquals(JsonPrimitive(-1), b["duration"]); assertEquals(JsonPrimitive(4), b["project_id"])
        assertEquals(JsonPrimitive("Time Tracker for Android"), b["created_with"]); assertFalse("stop" in b)
        assertTrue(e.isRunning)
    }

    @Test fun unavailableOfflineCreateEndpointNeverFallsBackToAnUnkeyedRequest() = runTest {
        server.enqueue(json("""{"detail":"Not Found"}""", 404))
        val draft = NewEntry(3, "Offline", projectId = 4, start = Instant.parse("2026-10-20T09:00:00Z"))
        val receipt = OfflineCreateReceipt(7, "tmp-" + "0".repeat(32))
        val error = runCatching { api.createEntry(draft, receipt) }.exceptionOrNull() as ApiException
        assertEquals(404, error.status)
        assertTrue(error.message.contains("server must support offline sync"))
        val request = server.takeRequest()
        val url = request.requestUrl!!
        assertEquals("POST", request.method)
        assertEquals("/api/v9/workspaces/3/offline-replay/v1", url.encodedPath)
        assertEquals("7", url.queryParameter("expected_user_id"))
        assertEquals("create", url.queryParameter("operation"))
        assertEquals(receipt.operationId, url.queryParameter("offline_id"))
        assertEquals(JsonPrimitive(4), TTJson.parseToJsonElement(request.body.readUtf8()).jsonObject["project_id"])
        assertEquals(1, server.requestCount)
    }

    @Test fun manualEntryBodyHasStopAndDuration() = runTest {
        server.enqueue(json("""{"id":9,"workspace_id":3,"start":"2026-10-20T09:00:00Z","stop":"2026-10-20T10:00:00Z","duration":3600}"""))
        api.createEntry(NewEntry(3, "m", start = Instant.parse("2026-10-20T09:00:00Z"), stop = Instant.parse("2026-10-20T10:00:00Z")))
        val b = TTJson.parseToJsonElement(server.takeRequest().body.readUtf8()).jsonObject
        assertEquals(JsonPrimitive(3600L), b["duration"]); assertEquals(JsonPrimitive("2026-10-20T10:00:00Z"), b["stop"])
    }

    @Test fun updateSendsNullProjectAndBase() = runTest {
        server.enqueue(json("""{"id":9,"workspace_id":3,"start":"2026-10-20T09:00:00Z","stop":null}"""))
        val base = buildJsonObject { put("project_id", 4) }
        api.updateEntry(3, 9, EntryPatch(clearProject = true, description = "z"), base)
        val req = server.takeRequest()
        assertEquals("PUT", req.method); assertEquals("/api/v9/workspaces/3/time_entries/9", req.path)
        val b = TTJson.parseToJsonElement(req.body.readUtf8()).jsonObject
        assertEquals(JsonNull, b["project_id"]); assertEquals(JsonPrimitive("z"), b["description"])
        assertEquals(JsonPrimitive(4), b["_base"]!!.jsonObject["project_id"])
    }

    @Test fun updateWithoutBaseOmitsIt() = runTest {
        server.enqueue(json("""{"id":9,"workspace_id":3,"start":"2026-10-20T09:00:00Z"}"""))
        api.updateEntry(3, 9, EntryPatch(billable = true))
        assertFalse("_base" in TTJson.parseToJsonElement(server.takeRequest().body.readUtf8()).jsonObject)
    }

    @Test fun currentEntryNullBody() = runTest {
        server.enqueue(json("null")); assertNull(api.currentEntry())
    }

    @Test fun entriesQuery() = runTest {
        server.enqueue(json("[]"))
        api.entries(Instant.parse("2026-10-01T00:00:00Z"), Instant.parse("2026-10-22T00:00:00Z"))
        val path = server.takeRequest().path!!
        assertTrue(path.startsWith("/api/v9/me/time_entries?")); assertTrue("start_date=2026-10-01T00%3A00%3A00Z" in path)
    }

    @Test fun errorMapping() = runTest {
        server.enqueue(json("\"Incorrect username and/or password\"", 403))
        assertEquals(ApiException.Kind.UNAUTHORIZED, runCatching { api.session() }.exceptionOrNull().let { (it as ApiException).kind })
        server.enqueue(json("\"Fill out the required fields: project\"", 400))
        val e = runCatching { api.entries(Instant.EPOCH, Instant.EPOCH) }.exceptionOrNull() as ApiException
        assertEquals(400, e.status); assertNotNull(e.requiredFieldsMessage); assertFalse(e.isTransient)
        server.enqueue(json("\"oops\"", 503))
        assertTrue((runCatching { api.tags() }.exceptionOrNull() as ApiException).isTransient)
        server.enqueue(json("{not json"))
        assertEquals(ApiException.Kind.DECODING, (runCatching { api.tags() }.exceptionOrNull() as ApiException).kind)
    }

    @Test fun networkFailureIsTransient() = runTest {
        server.shutdown()
        val e = runCatching { api.session() }.exceptionOrNull() as ApiException
        assertEquals(ApiException.Kind.NETWORK, e.kind); assertTrue(e.isTransient)
    }

    @Test fun streamParsesTimeEntryEvents() = runBlocking {
        val sse = ": hello\n\nid: 1\nevent: time_entries\ndata: [{\"id\":5,\"workspace_id\":3,\"start\":\"2026-10-20T09:00:00Z\",\"description\":\"live\"}]\n\n" +
            "event: ping\ndata: {}\n\n"
        server.enqueue(MockResponse().setHeader("Content-Type", "text/event-stream").setBody(sse))
        val lists = api.streamEntries(1700000000).toList()
        assertEquals(1, lists.size); assertEquals("live", lists.single().single().description)
        assertEquals("/tt/v1/stream?since=1700000000", server.takeRequest().path)
    }

    @Test fun streamUnauthorizedThrows() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(401))
        val e = runCatching { api.streamEntries(0).toList() }.exceptionOrNull() as ApiException
        assertEquals(ApiException.Kind.UNAUTHORIZED, e.kind)
    }

    @Test fun preferencesRoundTrip() = runTest {
        server.enqueue(json("""{"reminder_enabled":true}"""))
        assertEquals(JsonPrimitive(true), api.preferences()["reminder_enabled"])
    }
}
