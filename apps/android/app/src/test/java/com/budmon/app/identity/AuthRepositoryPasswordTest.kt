// F-204's S-5 wrappers (identity LLD §5.2, §7, §8.2's S-5 signatures, A-113): requestPasswordReset,
// changePassword and Me's hasPassword, passwordUpdatedAt and confirmedUntil. TP-5.17, plus TP-5.17x.
// Setup per TP-5.17 (as TP-4.38): Robolectric; MockWebServer; the real AuthRepository and TokenStore
// (in-memory key, resetAll() first), with F-202 on the client as AppModule's. Bodies are compared
// as JSON objects, so a missing or extra key fails.
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
package com.budmon.app.identity

import com.budmon.app.core.network.ApiError
import com.budmon.app.identity.net.AuthInterceptor
import com.budmon.app.identity.store.TokenStore
import io.mockk.mockk
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.time.Instant

private const val NEW_PASSWORD = "violet staircase umbrella"

@RunWith(RobolectricTestRunner::class)
class AuthRepositoryPasswordTest {
    private val server = MockWebServer()
    private val http = PathDispatcher()
    private val store: TokenStore = testTokenStore()
    private lateinit var baseUrl: HttpUrl
    private lateinit var repository: AuthRepository

    /** The session stored before the authed calls (`me.*`). */
    private val stored = storedSession(Instant.parse("2026-12-15T10:00:00Z"))

    private val updatedAt = Instant.parse("2026-11-01T10:00:00Z")
    private val confirmedUntil = Instant.parse("2026-11-15T10:20:00Z")

    @Before
    fun setUp() {
        runBlocking { store.resetAll() }
        http.answers[PATH_PASSWORD_RESET_REQUEST] = { jsonResponse("""{"ok":true}""") }
        http.answers[PATH_PASSWORD_CHANGE] = { jsonResponse("""{"revokedOthers":2}""") }
        http.answers[PATH_ME] = { jsonResponse(meJson(ME)) }
        server.dispatcher = http
        server.start()
        baseUrl = server.url("/")
        val client = OkHttpClient.Builder().addInterceptor(AuthInterceptor(store, baseUrl)).build()
        repository = AuthRepository(client, baseUrl, store, mockk(relaxed = true))
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    private fun body(request: SeenRequest): JsonObject = Json.parseToJsonElement(request.body).jsonObject

    private fun signedIn() = runBlocking { store.save(stored) }

    /** The ApiException [block] throws. */
    private suspend fun apiErrorOf(block: suspend () -> Unit): ApiError {
        try {
            block()
        } catch (e: ApiException) {
            return e.error
        }
        fail("expected an ApiException")
        error("unreachable")
    }

    // ---- auth.requestPasswordReset ----

    @Test
    fun `TP-5_17 requestPasswordReset(a@x_test) with 200 - POST auth-password-reset-request, body exactly {email}`() = runBlocking {
        repository.requestPasswordReset("a@x.test")

        val request = http.of(PATH_PASSWORD_RESET_REQUEST).single()
        assertEquals("POST", request.method)
        assertEquals(buildJsonObject { put("email", "a@x.test") }, body(request))
    }

    @Test
    fun `TP-5_17x requestPasswordReset with 204 and no body - returns (any 2xx, the body isn't read)`() = runBlocking {
        http.answers[PATH_PASSWORD_RESET_REQUEST] = { MockResponse().setResponseCode(204) }

        repository.requestPasswordReset("a@x.test")

        assertEquals(1, http.of(PATH_PASSWORD_RESET_REQUEST).size)
    }

    @Test
    fun `TP-5_17x requestPasswordReset answered 429 RATE_LIMITED - that ApiException`() = runBlocking {
        http.answers[PATH_PASSWORD_RESET_REQUEST] = { definedError("RATE_LIMITED", 429, """{"retryAfterSeconds":60}""") }

        val error = apiErrorOf { repository.requestPasswordReset("a@x.test") }

        assertEquals("RATE_LIMITED", (error as ApiError.Defined).key)
        assertEquals(429, error.status)
    }

    // ---- me.changePassword ----

    @Test
    fun `TP-5_17 changePassword(pw, false) with 200 revokedOthers 2 - POST me-password-change, body exactly {newPassword, signOutOthers false}, returns 2`() =
        runBlocking {
            signedIn()

            val revoked = repository.changePassword(NEW_PASSWORD, false)

            val request = http.of(PATH_PASSWORD_CHANGE).single()
            assertEquals("POST", request.method)
            assertEquals("Bearer ${stored.accessToken}", request.authorization)
            val expected = buildJsonObject {
                put("newPassword", NEW_PASSWORD)
                put("signOutOthers", false)
            }
            assertEquals(expected, body(request))
            assertEquals(2, revoked)
        }

    @Test
    fun `TP-5_17 changePassword with 200 {} - returns 0`() = runBlocking {
        signedIn()
        http.answers[PATH_PASSWORD_CHANGE] = { jsonResponse("{}") }

        assertEquals(0, repository.changePassword(NEW_PASSWORD, false))
    }

    @Test
    fun `TP-5_17x changePassword(pw, true) - signOutOthers true is sent (both keys always)`() = runBlocking {
        signedIn()

        repository.changePassword(NEW_PASSWORD, true)

        val expected = buildJsonObject {
            put("newPassword", NEW_PASSWORD)
            put("signOutOthers", true)
        }
        assertEquals(expected, body(http.of(PATH_PASSWORD_CHANGE).single()))
    }

    @Test
    fun `TP-5_17x changePassword with revokedOthers not an int - returns 0`() = runBlocking {
        signedIn()
        http.answers[PATH_PASSWORD_CHANGE] = { jsonResponse("""{"revokedOthers":"two"}""") }

        assertEquals(0, repository.changePassword(NEW_PASSWORD, false))
    }

    @Test
    fun `TP-5_17 changePassword answered 400 PASSWORD_REUSED - ApiException(Defined(PASSWORD_REUSED))`() = runBlocking {
        signedIn()
        http.answers[PATH_PASSWORD_CHANGE] = { definedError("PASSWORD_REUSED", 400) }

        val error = apiErrorOf { repository.changePassword(NEW_PASSWORD, false) }

        assertEquals(ApiError.Defined("PASSWORD_REUSED", 400, null), error)
    }

    // ---- Me's S-5 fields ----

    @Test
    fun `TP-5_17 getMe with hasPassword, passwordUpdatedAt and confirmedUntil set - the three fields parsed`() = runBlocking {
        signedIn()
        val withPassword = ME.copy(hasPassword = true, passwordUpdatedAt = updatedAt, confirmedUntil = confirmedUntil)
        http.answers[PATH_ME] = { jsonResponse(meJson(withPassword)) }

        val me = repository.getMe()

        assertEquals(true, me.hasPassword)
        assertEquals(updatedAt, me.passwordUpdatedAt)
        assertEquals(confirmedUntil, me.confirmedUntil)
        assertEquals(withPassword, me)
    }

    @Test
    fun `TP-5_17 getMe with passwordUpdatedAt and confirmedUntil null - nulls`() = runBlocking {
        signedIn()
        val googleOnly = ME.copy(hasPassword = false, passwordUpdatedAt = null, confirmedUntil = null)
        http.answers[PATH_ME] = { jsonResponse(meJson(googleOnly)) }

        val me = repository.getMe()

        assertEquals(false, me.hasPassword)
        assertNull(me.passwordUpdatedAt)
        assertNull(me.confirmedUntil)
    }

    @Test
    fun `TP-5_17x getMe with passwordUpdatedAt and confirmedUntil absent - nulls`() = runBlocking {
        signedIn()
        val json = meJson(ME.copy(hasPassword = true))
            .replace(""""passwordUpdatedAt":null,""", "")
            .replace(""""confirmedUntil":null,""", "")
        check(!json.contains("passwordUpdatedAt") && !json.contains("confirmedUntil")) { json }
        http.answers[PATH_ME] = { jsonResponse(json) }

        val me = repository.getMe()

        assertEquals(true, me.hasPassword)
        assertNull(me.passwordUpdatedAt)
        assertNull(me.confirmedUntil)
    }

    @Test
    fun `TP-5_17x getMe with an unparseable confirmedUntil - ApiException(ApiError Unknown), as parseInstant`() = runBlocking {
        signedIn()
        val json = meJson(ME).replace(""""confirmedUntil":null""", """"confirmedUntil":"soon"""")
        check(json.contains("\"soon\"")) { json }
        http.answers[PATH_ME] = { jsonResponse(json) }

        val error = apiErrorOf { repository.getMe() }

        assertEquals(ApiError.Unknown, error)
    }

    @Test
    fun `TP-5_17x Me's S-5 fields default to no password, null, null`() {
        assertEquals(false, ME.hasPassword)
        assertNull(ME.passwordUpdatedAt)
        assertNull(ME.confirmedUntil)
    }
}
