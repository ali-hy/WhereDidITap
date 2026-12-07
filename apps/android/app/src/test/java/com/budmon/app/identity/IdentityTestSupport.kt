// Shared test fixtures for identity's Android tests (test-architect): TP-1.34, TP-3.48, TP-3.49,
// TP-3.55, TP-3.57, TP-4.35, TP-4.38, TP-5.17.
// - testTokenStore(): the real TokenStore over an in-memory AES key (A-7, A-8, A-37).
// - ME and meJson(): one Me and its wire JSON (MeSchema; `twoStep` from Me's S-4 fields, A-99;
//   hasPassword, passwordUpdatedAt and confirmedUntil from Me's S-5 fields, A-113; `google` from
//   S-6's googleEmail, A-123; `theme` from S-7's Me.theme, A-24).
// - testThemeSettings(): a real ThemeSettingStore over its own temporary DataStore file (S-7, A-24);
//   current() reads its value.
// - eventually(): polls a condition (the repository runs on Dispatchers.IO, outside virtual time).
// - Wire JSON for S-3's auth answers (§5.2: SessionTokens, SignInResult, auth.refresh's output).
// - PathDispatcher: a MockWebServer dispatcher answering by path and recording each request.
// - A-119's wrong-factor texts (TP-5.26), compared as the user reads them.
package com.budmon.app.identity

import android.content.Context
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.test.core.app.ApplicationProvider
import com.budmon.app.identity.store.StoredSession
import com.budmon.app.identity.store.TokenCipher
import com.budmon.app.identity.store.TokenStore
import com.budmon.app.ui.theme.ThemeSetting
import com.budmon.app.ui.theme.ThemeSettingStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.RecordedRequest
import org.junit.Assert.fail
import java.io.File
import java.nio.file.Files
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import javax.crypto.KeyGenerator

fun testTokenStore(): TokenStore {
    val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
    val context: Context = ApplicationProvider.getApplicationContext()
    return TokenStore(context, TokenCipher { key })
}

val ME = Me(
    id = "0190a0b0-1c2d-7e3f-8a4b-5c6d7e8f9a01",
    email = "mona@example.com",
    displayName = "Mona Hassan",
    locale = "en",
    timeZone = "Africa/Cairo",
    baseCurrency = "EGP",
    status = "active",
    isOwner = false,
    theme = ThemeSetting.SYSTEM,
)

/** A real ThemeSettingStore over a fresh DataStore file of its own (absent value: SYSTEM). */
fun testThemeSettings(): ThemeSettingStore {
    val dir = Files.createTempDirectory("ui_prefs").toFile().apply { deleteOnExit() }
    val dataStore = PreferenceDataStoreFactory.create(
        scope = CoroutineScope(Dispatchers.IO + SupervisorJob()),
        produceFile = { File(dir, "ui_prefs.preferences_pb") },
    )
    return ThemeSettingStore(dataStore)
}

/** The store's value now. */
fun ThemeSettingStore.current(): ThemeSetting = runBlocking { setting.first() }

/**
 * `me`'s JSON as `me.get` answers it (MeSchema; S-5's fields from Me's, A-113). [google] is the
 * `google` value's JSON (S-6, A-123: from [Me.googleEmail] by default); null leaves the key out.
 */
fun meJson(
    me: Me = ME,
    google: String? = me.googleEmail?.let { """{"email":"$it"}""" } ?: "null",
): String {
    val googlePart = if (google == null) "" else "\"google\":$google,"
    return """
    {"id":"${me.id}","email":"${me.email}","displayName":"${me.displayName}","locale":"${me.locale}",
     "timeZone":"${me.timeZone}","theme":"${me.theme.wire}","baseCurrency":"${me.baseCurrency}","status":"${me.status}",
     "deletionScheduledFor":null,"isOwner":${me.isOwner},"hasPassword":${me.hasPassword},
     "passwordUpdatedAt":${jsonInstant(me.passwordUpdatedAt)},$googlePart
     "twoStep":{"enabled":${me.twoStepEnabled},"recoveryCodesLeft":${me.recoveryCodesLeft},
                "codesAcknowledged":${me.codesAcknowledged}},
     "confirmedUntil":${jsonInstant(me.confirmedUntil)},"sessionId":"0190a0b0-1c2d-7e3f-8a4b-5c6d7e8f9a02"}
    """.trimIndent()
}

/** An instant as the API writes it (ISO-8601, quoted), or `null`. */
fun jsonInstant(at: Instant?): String = if (at == null) "null" else "\"$at\""

/** A stored session expiring (refresh) at `refreshExpiresAt`. */
fun storedSession(refreshExpiresAt: Instant, userId: String = ME.id) = StoredSession(
    accessToken = "bma_" + "A".repeat(43),
    refreshToken = "bmr_" + "R".repeat(43),
    accessExpiresAt = refreshExpiresAt.minusSeconds(3600),
    refreshExpiresAt = refreshExpiresAt,
    userId = userId,
)

/** Calls `step` then checks `condition` until it holds, for up to `timeoutMs` of real time. */
fun eventually(what: String, timeoutMs: Long = 5_000, step: () -> Unit = {}, condition: () -> Boolean) {
    val deadline = System.nanoTime() + timeoutMs * 1_000_000
    while (System.nanoTime() < deadline) {
        step()
        if (condition()) return
        Thread.sleep(5)
    }
    fail("timed out waiting for $what")
}

// ---- S-3 wire JSON (§5.2) ----

const val PATH_SIGN_IN = "/api/v1/auth/sign-in"
const val PATH_SIGN_OUT = "/api/v1/auth/sign-out"
const val PATH_REFRESH = "/api/v1/auth/refresh"
const val PATH_ME = "/api/v1/me"

// ---- S-4 paths (§7) ----

const val PATH_VERIFY_TWO_STEP = "/api/v1/auth/two-step/verify"
const val PATH_CONFIRM = "/api/v1/me/confirm"
const val PATH_TWO_STEP_SETUP = "/api/v1/me/two-step/setup"
const val PATH_TWO_STEP_ENABLE = "/api/v1/me/two-step/enable"
const val PATH_ACK_CODES = "/api/v1/me/two-step/acknowledge-codes"
const val PATH_TWO_STEP_DISABLE = "/api/v1/me/two-step/disable"
const val PATH_RECOVERY_CODES = "/api/v1/me/two-step/recovery-codes"
const val PATH_REPLACE_START = "/api/v1/me/two-step/replace/start"
const val PATH_REPLACE_CONFIRM = "/api/v1/me/two-step/replace/confirm"

// ---- S-5 paths (§7, A-113) ----

const val PATH_PASSWORD_RESET_REQUEST = "/api/v1/auth/password-reset/request"
const val PATH_PASSWORD_CHANGE = "/api/v1/me/password/change"

/** A JSON answer. */
fun jsonResponse(body: String, code: Int = 200): MockResponse =
    MockResponse().setResponseCode(code).setHeader("Content-Type", "application/json").setBody(body)

/** A P-§5.1 error envelope, with `data` (a JSON object) when given. */
fun definedError(code: String, status: Int, data: String? = null): MockResponse {
    val dataPart = if (data == null) "" else ""","data":$data"""
    return jsonResponse("""{"defined":true,"code":"$code","status":$status,"message":"$code"$dataPart}""", status)
}

/** `401 UNAUTHENTICATED`, as the API answers a missing or expired access token. */
fun unauthenticated(): MockResponse = definedError("UNAUTHENTICATED", 401)

/** A gateway's 503 with no envelope (P-F-252: `Unavailable`). */
fun gateway503(): MockResponse = MockResponse().setResponseCode(503).setBody("Service Unavailable")

/** The session a 200 sign-in or refresh hands out (SessionTokens), and its stored form. */
data class WireTokens(
    val accessToken: String,
    val refreshToken: String,
    val accessExpiresAt: Instant,
    val refreshExpiresAt: Instant,
    val deviceToken: String?,
) {
    fun json(): String {
        val device = if (deviceToken == null) "null" else "\"$deviceToken\""
        return """{"accessToken":"$accessToken","refreshToken":"$refreshToken",""" +
            """"accessExpiresAt":"$accessExpiresAt","refreshExpiresAt":"$refreshExpiresAt","deviceToken":$device}"""
    }

    fun stored(userId: String) = StoredSession(accessToken, refreshToken, accessExpiresAt, refreshExpiresAt, userId)
}

/** Tokens whose values start with [tag] (one letter), so each set is recognisable in a header. */
fun wireTokens(tag: Char, deviceToken: String? = "bmd_" + tag.toString().repeat(43)) = WireTokens(
    accessToken = "bma_" + tag.toString().repeat(43),
    refreshToken = "bmr_" + tag.toString().repeat(43),
    accessExpiresAt = Instant.parse("2026-11-15T10:15:00Z"),
    refreshExpiresAt = Instant.parse("2026-12-15T10:00:00Z"),
    deviceToken = deviceToken,
)

/** `auth.signIn`'s `signed_in` answer. */
fun signedInJson(tokens: WireTokens): String =
    """{"status":"signed_in","recoveryCodesLeft":null,"tokens":${tokens.json()}}"""

/** `auth.verifyTwoStep`'s answer (SignInResult, always `signed_in`). */
fun verifiedJson(tokens: WireTokens, recoveryCodesLeft: Int? = null): String =
    """{"status":"signed_in","recoveryCodesLeft":${recoveryCodesLeft ?: "null"},"tokens":${tokens.json()}}"""

/** `auth.refresh`'s answer: `{ tokens, accessExpiresAt }`. */
fun refreshJson(tokens: WireTokens): String =
    """{"tokens":${tokens.json()},"accessExpiresAt":"${tokens.accessExpiresAt}"}"""

/** One request as the server saw it. */
data class SeenRequest(
    val path: String,
    val method: String,
    val authorization: String?,
    val client: String?,
    val body: String,
)

/**
 * Answers by path (404 for any other) and records every request. An answer gets the request,
 * so it can depend on its headers; tests replace entries before acting.
 */
class PathDispatcher : Dispatcher() {
    val seen = CopyOnWriteArrayList<SeenRequest>()
    val answers = ConcurrentHashMap<String, (SeenRequest) -> MockResponse>()

    override fun dispatch(request: RecordedRequest): MockResponse {
        val one = SeenRequest(
            path = request.path ?: "",
            method = request.method ?: "",
            authorization = request.getHeader("Authorization"),
            client = request.getHeader("X-Budmon-Client"),
            body = request.body.readUtf8(),
        )
        seen.add(one)
        return answers[one.path]?.invoke(one) ?: MockResponse().setResponseCode(404)
    }

    fun of(path: String): List<SeenRequest> = seen.filter { it.path == path }
}

// ---- TP-5.26 (A-119 Q-4, D-4): wrong-factor texts ----

const val CODE_WRONG = "That code didn't work. Check your app and try again."
const val RECOVERY_WRONG = "That recovery code didn't work. Check it, or try another one."
const val PASSWORD_WRONG = "That password is incorrect. Try again."
