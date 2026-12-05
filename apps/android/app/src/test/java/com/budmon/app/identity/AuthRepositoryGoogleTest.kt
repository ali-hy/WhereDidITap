// F-204's S-6 wrappers (identity LLD §8.2's S-6 block, A-123): googleNonce, googleAndroid,
// meGoogleAndroid, disconnectGoogle, addPassword, acceptInvitationWithGoogle, Me.googleEmail,
// verifyTwoStep's googleLinked and commitSignIn's usedGoogleBefore. TP-6.41's repository rows,
// TP-6.40's addPassword body, plus TP-6.41x.
// Setup as TP-4.38: Robolectric; MockWebServer; the real AuthRepository and TokenStore (in-memory
// key, resetAll() first), with F-202 on the client as AppModule's. Bodies are compared as JSON
// objects, so a missing or extra key fails.
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
package com.budmon.app.identity

import android.os.Build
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
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.time.Instant

private const val ADDED_PASSWORD = "pebble harbour lighthouse"
private const val TICKET = "bmt_TTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTTT"
private const val INVITATION = "bmi_Ab-_cdEFghIJklMNopQRstUVwxYZ0123456789-_abc"
private const val CHALLENGE_TOKEN = "bmc_CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC"

@RunWith(RobolectricTestRunner::class)
class AuthRepositoryGoogleTest {
    private val server = MockWebServer()
    private val http = PathDispatcher()
    private val store: TokenStore = testTokenStore()
    private lateinit var baseUrl: HttpUrl
    private lateinit var repository: AuthRepository

    private val stored = storedSession(Instant.parse("2026-12-15T10:00:00Z"))
    private val tokens = wireTokens('G')
    private val device = "bmd_" + "K".repeat(43)
    private val confirmedUntil = Instant.parse("2026-11-15T10:20:00Z")

    @Before
    fun setUp() {
        runBlocking { store.resetAll() }
        http.answers[PATH_AUTH_GOOGLE_NONCE] = { jsonResponse("""{"nonce":"$GOOGLE_NONCE","expiresAt":"2026-11-15T10:10:00.000Z"}""") }
        http.answers[PATH_ME_GOOGLE_NONCE] = { jsonResponse("""{"nonce":"$GOOGLE_NONCE","expiresAt":"2026-11-15T10:10:00.000Z"}""") }
        http.answers[PATH_AUTH_GOOGLE_ANDROID] = { jsonResponse(googleSignedInJson(tokens)) }
        http.answers[PATH_ME_GOOGLE_ANDROID] = { jsonResponse("""{"status":"linked","returnTo":"/"}""") }
        http.answers[PATH_ME_GOOGLE_DISCONNECT] = { jsonResponse("""{"ok":true}""") }
        http.answers[PATH_PASSWORD_ADD] = { jsonResponse("""{"ok":true}""") }
        http.answers[PATH_ACCEPT] = { jsonResponse(signedInJson(tokens)) }
        http.answers[PATH_VERIFY_TWO_STEP] = { jsonResponse(verifiedJson(tokens)) }
        http.answers[PATH_ME] = { jsonResponse(meJson(ME)) }
        http.answers[PATH_SIGN_OUT] = { jsonResponse("""{"ok":true}""") }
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

    private suspend fun apiErrorOf(block: suspend () -> Unit): ApiError {
        try {
            block()
        } catch (e: ApiException) {
            return e.error
        }
        fail("expected an ApiException")
        error("unreachable")
    }

    // ---- googleNonce ----

    @Test
    fun `TP-6_41 googleNonce(SignIn) - POST auth-google-nonce, body exactly {intent sign_in}, returns the nonce`() = runBlocking {
        val nonce = repository.googleNonce(GoogleIntent.SignIn)

        val request = http.of(PATH_AUTH_GOOGLE_NONCE).single()
        assertEquals("POST", request.method)
        assertEquals(buildJsonObject { put("intent", "sign_in") }, body(request))
        assertEquals(GOOGLE_NONCE, nonce)
        assertTrue(http.of(PATH_ME_GOOGLE_NONCE).isEmpty())
    }

    @Test
    fun `TP-6_41 googleNonce(SignUp) - POST auth-google-nonce, body exactly {intent sign_up}`() = runBlocking {
        repository.googleNonce(GoogleIntent.SignUp)

        assertEquals(buildJsonObject { put("intent", "sign_up") }, body(http.of(PATH_AUTH_GOOGLE_NONCE).single()))
        assertTrue(http.of(PATH_ME_GOOGLE_NONCE).isEmpty())
    }

    @Test
    fun `TP-6_41 googleNonce(Link) - POST me-google-nonce with the stored token, body exactly {intent link}`() = runBlocking {
        signedIn()

        val nonce = repository.googleNonce(GoogleIntent.Link)

        val request = http.of(PATH_ME_GOOGLE_NONCE).single()
        assertEquals("Bearer ${stored.accessToken}", request.authorization)
        assertEquals(buildJsonObject { put("intent", "link") }, body(request))
        assertEquals(GOOGLE_NONCE, nonce)
        assertTrue(http.of(PATH_AUTH_GOOGLE_NONCE).isEmpty())
    }

    @Test
    fun `TP-6_41 googleNonce(Confirm) - POST me-google-nonce, body exactly {intent confirm}`() = runBlocking {
        signedIn()

        repository.googleNonce(GoogleIntent.Confirm)

        assertEquals(buildJsonObject { put("intent", "confirm") }, body(http.of(PATH_ME_GOOGLE_NONCE).single()))
    }

    @Test
    fun `TP-6_41x googleNonce with a missing, then a blank nonce - ApiException(Unknown)`() = runBlocking {
        http.answers[PATH_AUTH_GOOGLE_NONCE] = { jsonResponse("""{"expiresAt":"2026-11-15T10:10:00.000Z"}""") }
        val missing = apiErrorOf { repository.googleNonce(GoogleIntent.SignIn) }
        http.answers[PATH_AUTH_GOOGLE_NONCE] = { jsonResponse("""{"nonce":"  ","expiresAt":"2026-11-15T10:10:00.000Z"}""") }
        val blank = apiErrorOf { repository.googleNonce(GoogleIntent.SignIn) }

        assertEquals(ApiError.Unknown, missing)
        assertEquals(ApiError.Unknown, blank)
    }

    // ---- googleAndroid ----

    @Test
    fun `TP-6_41 googleAndroid(t) with a last email and its device token stored - body exactly {idToken, tokenDelivery body, deviceModel, deviceToken}`() =
        runBlocking {
            store.saveLastEmail(ME.email)
            store.saveDeviceToken(ME.email, device)

            repository.googleAndroid("t")

            val request = http.of(PATH_AUTH_GOOGLE_ANDROID).single()
            assertEquals("POST", request.method)
            val expected = buildJsonObject {
                put("idToken", "t")
                put("tokenDelivery", "body")
                put("deviceModel", Build.MODEL.take(100))
                put("deviceToken", device)
            }
            assertEquals(expected, body(request))
        }

    @Test
    fun `TP-6_41 googleAndroid(t, invitationToken) - invitationToken added`() = runBlocking {
        store.saveLastEmail(ME.email)
        store.saveDeviceToken(ME.email, device)

        repository.googleAndroid("t", invitationToken = INVITATION)

        val expected = buildJsonObject {
            put("idToken", "t")
            put("invitationToken", INVITATION)
            put("tokenDelivery", "body")
            put("deviceModel", Build.MODEL.take(100))
            put("deviceToken", device)
        }
        assertEquals(expected, body(http.of(PATH_AUTH_GOOGLE_ANDROID).single()))
    }

    @Test
    fun `TP-6_41x googleAndroid with no last email - no deviceToken key`() = runBlocking {
        store.saveDeviceToken("someone.else@example.com", device)

        repository.googleAndroid("t")

        val sent = body(http.of(PATH_AUTH_GOOGLE_ANDROID).single())
        assertFalse(sent.containsKey("deviceToken"))
        assertFalse(sent.containsKey("invitationToken"))
    }

    @Test
    fun `TP-6_41 googleAndroid answering signed_in with googleLinked true - Ready(viaGoogle, googleLinked true), me read with the new token, nothing stored`() =
        runBlocking {
            http.answers[PATH_AUTH_GOOGLE_ANDROID] = { jsonResponse(googleSignedInJson(tokens, googleLinked = true)) }

            val outcome = repository.googleAndroid("t")

            val ready = outcome as GoogleSignInOutcome.Ready
            assertTrue(ready.googleLinked)
            assertTrue(ready.pending.viaGoogle)
            assertEquals(ME, ready.pending.me)
            assertEquals(tokens.stored(userId = ME.id), ready.pending.session)
            assertEquals(tokens.deviceToken, ready.pending.deviceToken)
            assertEquals("Bearer ${tokens.accessToken}", http.of(PATH_ME).single().authorization)
            assertNull(store.read())
        }

    @Test
    fun `TP-6_41 googleAndroid answering signed_in without googleLinked - Ready(viaGoogle, googleLinked false)`() = runBlocking {
        val ready = repository.googleAndroid("t") as GoogleSignInOutcome.Ready

        assertFalse(ready.googleLinked)
        assertTrue(ready.pending.viaGoogle)
    }

    @Test
    fun `TP-6_41 googleAndroid answering two_step_required - TwoStepRequired(challengeToken, expiresAt)`() = runBlocking {
        http.answers[PATH_AUTH_GOOGLE_ANDROID] = { jsonResponse(googleTwoStepJson(CHALLENGE_TOKEN, "2026-11-15T10:05:00.000Z")) }

        val outcome = repository.googleAndroid("t")

        assertEquals(GoogleSignInOutcome.TwoStepRequired(CHALLENGE_TOKEN, Instant.parse("2026-11-15T10:05:00Z")), outcome)
        assertTrue(http.of(PATH_ME).isEmpty())
    }

    @Test
    fun `TP-6_41 googleAndroid answering sign_up - SignUp(ticket, googleEmail, suggestedName), toString omits the ticket`() = runBlocking {
        http.answers[PATH_AUTH_GOOGLE_ANDROID] = { jsonResponse(googleSignUpJson(TICKET, "gia@gmail.example", "Gia Google")) }

        val outcome = repository.googleAndroid("t", invitationToken = INVITATION)

        assertEquals(GoogleSignInOutcome.SignUp(TICKET, "gia@gmail.example", "Gia Google"), outcome)
        assertFalse(outcome.toString().contains(TICKET))
    }

    @Test
    fun `TP-6_41x googleAndroid answering sign_up with suggestedName null - SignUp with null`() = runBlocking {
        http.answers[PATH_AUTH_GOOGLE_ANDROID] = { jsonResponse(googleSignUpJson(TICKET, "gia@gmail.example", null)) }

        assertEquals(GoogleSignInOutcome.SignUp(TICKET, "gia@gmail.example", null), repository.googleAndroid("t"))
    }

    @Test
    fun `TP-6_41x googleAndroid answering signed_in without tokens, or another status - ApiException(Unknown)`() = runBlocking {
        http.answers[PATH_AUTH_GOOGLE_ANDROID] = { jsonResponse("""{"status":"signed_in","recoveryCodesLeft":null,"tokens":null,"returnTo":"/"}""") }
        val noTokens = apiErrorOf { repository.googleAndroid("t") }
        http.answers[PATH_AUTH_GOOGLE_ANDROID] = { jsonResponse("""{"status":"linked","returnTo":"/"}""") }
        val other = apiErrorOf { repository.googleAndroid("t") }

        assertEquals(ApiError.Unknown, noTokens)
        assertEquals(ApiError.Unknown, other)
    }

    @Test
    fun `TP-6_41x googleAndroid answering 404 GOOGLE_ACCOUNT_UNKNOWN - that ApiException with data email`() = runBlocking {
        http.answers[PATH_AUTH_GOOGLE_ANDROID] = { definedError("GOOGLE_ACCOUNT_UNKNOWN", 404, """{"email":"new@gmail.example"}""") }

        val error = apiErrorOf { repository.googleAndroid("t") } as ApiError.Defined

        assertEquals("GOOGLE_ACCOUNT_UNKNOWN", error.key)
        assertEquals(buildJsonObject { put("email", "new@gmail.example") }, error.data)
    }

    // ---- commitSignIn after Google ----

    @Test
    fun `TP-6_41x commitSignIn of a viaGoogle sign-in sets usedGoogleBefore, a password one doesn't`() = runBlocking {
        val google = (repository.googleAndroid("t") as GoogleSignInOutcome.Ready).pending
        assertFalse(store.usedGoogleBefore())

        repository.commitSignIn(google.copy(viaGoogle = false))
        val afterPassword = store.usedGoogleBefore()
        repository.commitSignIn(google)

        assertFalse(afterPassword)
        assertTrue(store.usedGoogleBefore())
        assertEquals(tokens.stored(userId = ME.id), store.read())
    }

    // ---- meGoogleAndroid, disconnectGoogle, addPassword ----

    @Test
    fun `TP-6_41 meGoogleAndroid(t) - POST me-google-android, body exactly {idToken t}, linked → Linked`() = runBlocking {
        signedIn()

        val outcome = repository.meGoogleAndroid("t")

        val request = http.of(PATH_ME_GOOGLE_ANDROID).single()
        assertEquals("Bearer ${stored.accessToken}", request.authorization)
        assertEquals(buildJsonObject { put("idToken", "t") }, body(request))
        assertEquals(MeGoogleOutcome.Linked, outcome)
    }

    @Test
    fun `TP-6_41 meGoogleAndroid answering confirmed - Confirmed(confirmedUntil)`() = runBlocking {
        signedIn()
        http.answers[PATH_ME_GOOGLE_ANDROID] = {
            jsonResponse("""{"status":"confirmed","confirmedUntil":"2026-11-15T10:20:00.000Z","returnTo":"/"}""")
        }

        assertEquals(MeGoogleOutcome.Confirmed(confirmedUntil), repository.meGoogleAndroid("t"))
    }

    @Test
    fun `TP-6_41x meGoogleAndroid answering another status - ApiException(Unknown)`() = runBlocking {
        signedIn()
        http.answers[PATH_ME_GOOGLE_ANDROID] = { jsonResponse(googleSignedInJson(tokens)) }

        assertEquals(ApiError.Unknown, apiErrorOf { repository.meGoogleAndroid("t") })
    }

    @Test
    fun `TP-6_41 disconnectGoogle() - POST me-google-disconnect, body exactly {}`() = runBlocking {
        signedIn()

        repository.disconnectGoogle()

        val request = http.of(PATH_ME_GOOGLE_DISCONNECT).single()
        assertEquals("POST", request.method)
        assertEquals("Bearer ${stored.accessToken}", request.authorization)
        assertEquals(JsonObject(emptyMap()), body(request))
    }

    @Test
    fun `TP-6_40 addPassword(p…) - POST me-password-add, body exactly {newPassword}`() = runBlocking {
        signedIn()

        repository.addPassword(ADDED_PASSWORD)

        val request = http.of(PATH_PASSWORD_ADD).single()
        assertEquals("POST", request.method)
        assertEquals("Bearer ${stored.accessToken}", request.authorization)
        assertEquals(buildJsonObject { put("newPassword", ADDED_PASSWORD) }, body(request))
    }

    @Test
    fun `TP-6_40x addPassword answering 409 PASSWORD_ALREADY_SET - that ApiException`() = runBlocking {
        signedIn()
        http.answers[PATH_PASSWORD_ADD] = { definedError("PASSWORD_ALREADY_SET", 409) }

        assertEquals("PASSWORD_ALREADY_SET", (apiErrorOf { repository.addPassword(ADDED_PASSWORD) } as ApiError.Defined).key)
    }

    // ---- acceptInvitationWithGoogle ----

    @Test
    fun `TP-6_41 acceptInvitationWithGoogle - method {kind google, ticket}, no password, a PendingSignIn with viaGoogle`() = runBlocking {
        val pending = repository.acceptInvitationWithGoogle(INVITATION, ME.email, "Mona Hassan", "en", "Africa/Cairo", "EGP", TICKET)

        val sent = body(http.of(PATH_ACCEPT).single())
        val expected = buildJsonObject {
            put("token", INVITATION)
            put("displayName", "Mona Hassan")
            put("locale", "en")
            put("timeZone", "Africa/Cairo")
            put("baseCurrency", "EGP")
            put(
                "method",
                buildJsonObject {
                    put("kind", "google")
                    put("ticket", TICKET)
                },
            )
            put("tokenDelivery", "body")
            put("deviceModel", Build.MODEL.take(100))
        }
        assertEquals(expected, sent)
        assertTrue(pending?.viaGoogle == true)
        assertEquals(ME, pending?.me)
        assertNull(store.read())
    }

    // ---- verifyTwoStep after Google ----

    @Test
    fun `TP-6_41x verifyTwoStep of a viaGoogle challenge answering googleLinked true - googleLinked true and a viaGoogle PendingSignIn`() =
        runBlocking {
            http.answers[PATH_VERIFY_TWO_STEP] = {
                jsonResponse("""{"status":"signed_in","recoveryCodesLeft":null,"tokens":${tokens.json()},"googleLinked":true}""")
            }
            val challenge = TwoStepChallenge(CHALLENGE_TOKEN, Instant.parse("2026-11-15T10:05:00Z"), ME.email, null, viaGoogle = true)

            val verified = repository.verifyTwoStep(challenge, "123456", null)

            assertTrue(verified.googleLinked)
            assertTrue(verified.pending.viaGoogle)
        }

    @Test
    fun `TP-6_41x verifyTwoStep without googleLinked - googleLinked false`() = runBlocking {
        val challenge = TwoStepChallenge(CHALLENGE_TOKEN, Instant.parse("2026-11-15T10:05:00Z"), ME.email, "pw", viaGoogle = false)

        val verified = repository.verifyTwoStep(challenge, "123456", null)

        assertFalse(verified.googleLinked)
        assertFalse(verified.pending.viaGoogle)
    }

    // ---- Me.googleEmail ----

    @Test
    fun `TP-6_41 getMe with google {email} - googleEmail set, google null - null, google absent - null`() = runBlocking {
        signedIn()
        http.answers[PATH_ME] = { jsonResponse(meJson(ME, google = """{"email":"g@gmail.example"}""")) }
        val linked = repository.getMe()
        http.answers[PATH_ME] = { jsonResponse(meJson(ME, google = "null")) }
        val unlinked = repository.getMe()
        http.answers[PATH_ME] = { jsonResponse(meJson(ME, google = null)) }
        val absent = repository.getMe()

        assertEquals("g@gmail.example", linked.googleEmail)
        assertNull(unlinked.googleEmail)
        assertNull(absent.googleEmail)
    }
}
