// F-204's S-7 wrapper updateProfile and Me.theme (identity LLD §8.2's S-7 block, A-137, A-138).
// TP-7.36 rows (a) to (e), plus TP-7.36x.
// Setup per TP-7.36 (as TP-7.33x): Robolectric; MockWebServer; the real AuthRepository and TokenStore
// (in-memory key, resetAll() first), with F-202 on the client as AppModule's. Bodies are compared as
// exact strings: the LLD fixes the keys and their order (ProfilePatch's field order).
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
package com.budmon.app.identity

import com.budmon.app.core.network.ApiError
import com.budmon.app.identity.net.AuthInterceptor
import com.budmon.app.identity.store.TokenStore
import com.budmon.app.ui.theme.ThemeSetting
import io.mockk.mockk
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.time.Instant

private const val PATH_PROFILE = "/api/v1/me/profile"

@RunWith(RobolectricTestRunner::class)
class AuthRepositoryProfileTest {
    private val server = MockWebServer()
    private val http = PathDispatcher()
    private val store: TokenStore = testTokenStore()
    private lateinit var repository: AuthRepository

    /** The session stored before the authed calls (`me.*`). */
    private val stored = storedSession(Instant.parse("2026-12-15T10:00:00Z"))

    @Before
    fun setUp() {
        runBlocking {
            store.resetAll()
            store.save(stored)
        }
        http.answers[PATH_PROFILE] = { jsonResponse(meJson(ME)) }
        http.answers[PATH_ME] = { jsonResponse(meJson(ME)) }
        server.dispatcher = http
        server.start()
        val baseUrl = server.url("/")
        val client = OkHttpClient.Builder().addInterceptor(AuthInterceptor(store, baseUrl)).build()
        repository = AuthRepository(client, baseUrl, store, mockk(relaxed = true))
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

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

    @Test
    fun `TP-7_36 (a) updateProfile(displayName Mona, theme DARK) - one POST me-profile, body exactly {displayName, theme dark}`() = runBlocking {
        repository.updateProfile(ProfilePatch(displayName = "Mona", theme = ThemeSetting.DARK))

        val request = http.of(PATH_PROFILE).single()
        assertEquals("POST", request.method)
        assertEquals("""{"displayName":"Mona","theme":"dark"}""", request.body)
        assertEquals("Bearer ${stored.accessToken}", request.authorization)
        assertEquals(1, http.seen.size)
    }

    @Test
    fun `TP-7_36 (b) updateProfile(locale, timeZone, baseCurrency) - body exactly those three, in that order`() = runBlocking {
        repository.updateProfile(ProfilePatch(locale = "en", timeZone = "Africa/Cairo", baseCurrency = "EUR"))

        val request = http.of(PATH_PROFILE).single()
        assertEquals("""{"locale":"en","timeZone":"Africa/Cairo","baseCurrency":"EUR"}""", request.body)
    }

    @Test
    fun `TP-7_36x every field - body has all five in ProfilePatch's order, theme as its wire value`() = runBlocking {
        repository.updateProfile(
            ProfilePatch(
                displayName = "Mona",
                locale = "en-XA",
                timeZone = "Asia/Dubai",
                baseCurrency = "USD",
                theme = ThemeSetting.SYSTEM,
            ),
        )

        assertEquals(
            """{"displayName":"Mona","locale":"en-XA","timeZone":"Asia/Dubai","baseCurrency":"USD","theme":"system"}""",
            http.of(PATH_PROFILE).single().body,
        )
    }

    @Test
    fun `TP-7_36x an all-null patch posts {} (no client check)`() = runBlocking {
        repository.updateProfile(ProfilePatch())

        assertEquals("{}", http.of(PATH_PROFILE).single().body)
    }

    @Test
    fun `TP-7_36x a name with quotes and non-ASCII letters is sent as JSON text`() = runBlocking {
        repository.updateProfile(ProfilePatch(displayName = "Mona \"M\" منى"))

        val body = Json.parseToJsonElement(http.of(PATH_PROFILE).single().body).jsonObject
        assertEquals(setOf("displayName"), body.keys)
        assertEquals("Mona \"M\" منى", body.getValue("displayName").jsonPrimitive.content)
    }

    @Test
    fun `TP-7_36 (c) (a) answered with ME theme DARK - returns ME theme DARK`() = runBlocking {
        val answer = ME.copy(displayName = "Mona", theme = ThemeSetting.DARK)
        http.answers[PATH_PROFILE] = { jsonResponse(meJson(answer)) }

        val me = repository.updateProfile(ProfilePatch(displayName = "Mona", theme = ThemeSetting.DARK))

        assertEquals(answer, me)
    }

    @Test
    fun `TP-7_36x updateProfile's answer is read with getMe's mapping (S-4 to S-6 fields too)`() = runBlocking {
        val answer = ME.copy(
            theme = ThemeSetting.LIGHT,
            twoStepEnabled = true,
            recoveryCodesLeft = 7,
            codesAcknowledged = false,
            hasPassword = true,
            passwordUpdatedAt = Instant.parse("2026-11-01T10:00:00Z"),
            confirmedUntil = Instant.parse("2026-11-15T10:20:00Z"),
            googleEmail = "mona.h@gmail.example",
        )
        http.answers[PATH_PROFILE] = { jsonResponse(meJson(answer)) }

        val me = repository.updateProfile(ProfilePatch(theme = ThemeSetting.LIGHT))

        assertEquals(answer, me)
    }

    @Test
    fun `TP-7_36 (d) getMe without theme, then with theme purple - SYSTEM both times`() = runBlocking {
        val dark = meJson(ME.copy(theme = ThemeSetting.DARK))
        val withoutTheme = dark.replace(""""theme":"dark",""", "")
        assertFalse("the fixture has no theme key", withoutTheme.contains("\"theme\""))
        http.answers[PATH_ME] = { jsonResponse(withoutTheme) }

        assertEquals(ThemeSetting.SYSTEM, repository.getMe().theme)

        http.answers[PATH_ME] = { jsonResponse(dark.replace(""""theme":"dark"""", """"theme":"purple"""")) }

        assertEquals(ThemeSetting.SYSTEM, repository.getMe().theme)
    }

    @Test
    fun `TP-7_36x Me theme defaults to SYSTEM when not given`() {
        val me = Me(
            id = ME.id,
            email = ME.email,
            displayName = ME.displayName,
            locale = ME.locale,
            timeZone = ME.timeZone,
            baseCurrency = ME.baseCurrency,
            status = ME.status,
            isOwner = ME.isOwner,
        )

        assertEquals(ThemeSetting.SYSTEM, me.theme)
    }

    @Test
    fun `TP-7_36 (e) updateProfile answered 400 VALIDATION_FAILED - ApiException with Defined(VALIDATION_FAILED, 400, data)`() = runBlocking {
        val issues = """{"issues":[{"path":["timeZone"],"code":"invalid_time_zone","message":"Invalid time zone"}]}"""
        http.answers[PATH_PROFILE] = { definedError("VALIDATION_FAILED", 400, issues) }

        val error = apiErrorOf { repository.updateProfile(ProfilePatch(timeZone = "Mars/Base")) }

        error as ApiError.Defined
        assertEquals("VALIDATION_FAILED", error.key)
        assertEquals(400, error.status)
        val data = error.data
        assertNotNull(data)
        val issue = (data!!.getValue("issues") as JsonArray).single().jsonObject
        assertEquals("invalid_time_zone", issue.getValue("code").jsonPrimitive.content)
    }
}
