// S-6 test fixtures (identity LLD §8.2's S-6 block, A-123), owned by the test-architect.
// - FakeGoogleClient: the injectable GoogleCredentialClient; records each signIn and answers from
//   `answer` (a Token by default); `hold()` makes the next answers wait for `release()`.
// - UNKNOWN_TEXTS: ApiError.Unknown's texts.
// - S-6 paths (§7) and wire JSON for auth.googleAndroid's GoogleResult answers.
package com.budmon.app.identity

import android.app.Activity
import com.budmon.app.core.error.Operation
import com.budmon.app.core.error.UiText
import com.budmon.app.core.network.ApiError
import com.budmon.app.identity.google.GoogleCredentialClient
import com.budmon.app.identity.google.GoogleCredentialResult
import io.mockk.mockk
import kotlinx.coroutines.CompletableDeferred
import java.util.concurrent.CopyOnWriteArrayList

/** The ID token the fake hands out unless a test says otherwise. */
const val GOOGLE_ID_TOKEN = "eyJhbGciOiJSUzI1NiJ9.google-id-token.sig"

/** A nonce as the server issues it. */
const val GOOGLE_NONCE = "nonce-from-the-server-0123456789abcdefABCDEF"

/**
 * "ApiError.Unknown's text" (§8.2's S-6 block) for any operation: the block doesn't say which
 * operation those lines use (reported to the planner), so tests accept each one's text.
 */
val UNKNOWN_TEXTS: Set<UiText> = Operation.entries.map { IdentityErrorMessages.forError(ApiError.Unknown, it) }.toSet()

/** Any Activity: the fake never touches it (§8.2's S-6 block). */
fun anyActivity(): Activity = mockk(relaxed = true)

class FakeGoogleClient(
    override val isAvailable: Boolean = true,
) : GoogleCredentialClient {
    /** One signIn call: its nonce and oneTap flag. */
    data class Call(val nonce: String, val oneTap: Boolean)

    val calls = CopyOnWriteArrayList<Call>()

    /** The next answers; a Token for [GOOGLE_ID_TOKEN] by default. */
    var answer: () -> GoogleCredentialResult = { GoogleCredentialResult.Token(GOOGLE_ID_TOKEN) }

    private var gate: CompletableDeferred<Unit>? = null

    /** Makes signIn wait until [release]. */
    fun hold() {
        gate = CompletableDeferred()
    }

    fun release() {
        gate?.complete(Unit)
    }

    override suspend fun signIn(
        activity: Activity,
        nonce: String,
        oneTap: Boolean,
    ): GoogleCredentialResult {
        calls += Call(nonce, oneTap)
        gate?.await()
        return answer()
    }
}

// ---- S-6 paths (§7) ----

const val PATH_AUTH_GOOGLE_NONCE = "/api/v1/auth/google/nonce"
const val PATH_AUTH_GOOGLE_ANDROID = "/api/v1/auth/google/android"
const val PATH_ME_GOOGLE_NONCE = "/api/v1/me/google/nonce"
const val PATH_ME_GOOGLE_ANDROID = "/api/v1/me/google/android"
const val PATH_ME_GOOGLE_DISCONNECT = "/api/v1/me/google/disconnect"
const val PATH_PASSWORD_ADD = "/api/v1/me/password/add"
const val PATH_ACCEPT = "/api/v1/invitations/accept"

// ---- GoogleResult answers (§5.1; every Android result carries returnTo "/", A-123) ----

/** `auth.googleAndroid`'s `signed_in`, with `googleLinked: true` when [googleLinked]. */
fun googleSignedInJson(
    tokens: WireTokens,
    googleLinked: Boolean = false,
): String {
    val linked = if (googleLinked) ""","googleLinked":true""" else ""
    return """{"status":"signed_in","recoveryCodesLeft":null,"tokens":${tokens.json()},"returnTo":"/"$linked}"""
}

/** `auth.googleAndroid`'s `two_step_required`. */
fun googleTwoStepJson(
    challengeToken: String,
    expiresAt: String,
): String = """{"status":"two_step_required","challengeToken":"$challengeToken","expiresAt":"$expiresAt","returnTo":"/"}"""

/** `auth.googleAndroid`'s `sign_up`. */
fun googleSignUpJson(
    ticket: String,
    googleEmail: String,
    suggestedName: String?,
): String {
    val name = if (suggestedName == null) "null" else "\"$suggestedName\""
    return """{"status":"sign_up","signUpTicket":"$ticket","googleEmail":"$googleEmail","suggestedName":$name,"returnTo":"/"}"""
}
