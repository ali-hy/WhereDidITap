// F-204: suspend wrappers for me.get, auth.signUpOptions, invitations.preview and accept (S-1),
// sign-in and sign-out (S-3), two-step verification (S-4), and password reset and change (S-5).
package com.budmon.app.identity

import android.os.Build
import com.budmon.app.core.network.ApiError
import com.budmon.app.core.network.ApiErrorParser
import com.budmon.app.core.network.apiRoot
import com.budmon.app.core.update.UpdateRepository
import com.budmon.app.identity.net.ExplicitAuth
import com.budmon.app.identity.net.RefreshFailedException
import com.budmon.app.identity.store.StoredSession
import com.budmon.app.identity.store.TokenStore
import com.budmon.app.ui.theme.ThemeSetting
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.net.SocketTimeoutException
import java.time.Instant
import javax.inject.Inject
import javax.inject.Named
import javax.inject.Singleton

/** A failed call, as P-F-252's [ApiError]. */
class ApiException(val error: ApiError) :
    Exception("ApiError ${if (error is ApiError.Defined) error.key else error::class.simpleName}")

data class Me(
    val id: String,
    val email: String,
    val displayName: String,
    val locale: String,
    val timeZone: String,
    val baseCurrency: String,
    val status: String,
    val isOwner: Boolean,
    val twoStepEnabled: Boolean = false,
    val recoveryCodesLeft: Int = 0,
    val codesAcknowledged: Boolean = true,
    val hasPassword: Boolean = false,
    val passwordUpdatedAt: Instant? = null,
    val confirmedUntil: Instant? = null,
    val googleEmail: String? = null,
    val theme: ThemeSetting = ThemeSetting.SYSTEM,
)

/** The fields me.updateProfile changes; a null field is left out of the request. */
data class ProfilePatch(
    val displayName: String? = null,
    val locale: String? = null,
    val timeZone: String? = null,
    val baseCurrency: String? = null,
    val theme: ThemeSetting? = null,
)

/** What the two-step screen needs from the first factor; [password] lets it offer to save it. */
data class TwoStepChallenge(
    val token: String,
    val expiresAt: Instant,
    val email: String,
    val password: String?,
    val viaGoogle: Boolean = false,
) {
    // The token and password never reach a log.
    override fun toString(): String = "TwoStepChallenge(expiresAt=$expiresAt)"
}

/** A TOTP secret to enrol: grouped for typing, plus the `otpauth://` URI for the QR code. */
data class TwoStepSecret(
    val secret: String,
    val otpauthUri: String,
    val expiresAt: Instant,
) {
    override fun toString(): String = "TwoStepSecret(expiresAt=$expiresAt)"
}

data class TwoStepVerified(
    val pending: PendingSignIn,
    val recoveryCodesLeft: Int?,
    val googleLinked: Boolean = false,
) {
    // The pending sign-in holds the session's tokens.
    override fun toString(): String = "TwoStepVerified(recoveryCodesLeft=$recoveryCodesLeft)"
}

/** A sign-in the server accepted, held until the outbox owner check lets it be stored (A-69). */
data class PendingSignIn(
    val session: StoredSession,
    val deviceToken: String?,
    val me: Me,
    val viaGoogle: Boolean = false,
)

enum class GoogleIntent(val wire: String) { SignIn("sign_in"), SignUp("sign_up"), Link("link"), Confirm("confirm") }

sealed interface GoogleSignInOutcome {
    data class Ready(val pending: PendingSignIn, val googleLinked: Boolean) : GoogleSignInOutcome

    data class TwoStepRequired(val challengeToken: String, val expiresAt: Instant) : GoogleSignInOutcome

    data class SignUp(val ticket: String, val googleEmail: String, val suggestedName: String?) : GoogleSignInOutcome {
        // The ticket never reaches a log.
        override fun toString(): String = "SignUp(googleEmail=$googleEmail)"
    }
}

sealed interface MeGoogleOutcome {
    data object Linked : MeGoogleOutcome

    data class Confirmed(val confirmedUntil: Instant) : MeGoogleOutcome
}

sealed interface SignInOutcome {
    data class Ready(val pending: PendingSignIn) : SignInOutcome

    data class TwoStepRequired(val challengeToken: String, val expiresAt: Instant) : SignInOutcome
}

/** The session in a `tokens` object. */
internal fun JsonObject.toStoredSession(userId: String): StoredSession {
    fun text(key: String) = (this[key] as? JsonPrimitive)?.contentOrNull ?: ""
    return StoredSession(
        accessToken = text("accessToken"),
        refreshToken = text("refreshToken"),
        accessExpiresAt = Instant.parse(text("accessExpiresAt")),
        refreshExpiresAt = Instant.parse(text("refreshExpiresAt")),
        userId = userId,
    )
}

data class SignUpOptions(val currencies: List<String>, val locales: List<String>)

data class InvitationPreview(
    val email: String,
    val inviterName: String?,
    val expiresAt: Instant,
    val origin: String,
)

@Singleton
class AuthRepository
@Inject
constructor(
    private val client: OkHttpClient,
    @Named("apiBaseUrl") private val baseUrl: HttpUrl,
    private val tokenStore: TokenStore,
    private val updates: UpdateRepository,
) {
    private val json = Json { ignoreUnknownKeys = true }
    private val jsonType = "application/json".toMediaType()

    private fun url(path: String): HttpUrl = apiRoot(baseUrl).resolve(path)!!

    /** Runs [request]; a 2xx body is returned as JSON (or ignored with [readBody] false), anything else throws [ApiException]. */
    private suspend fun call(
        request: Request,
        readBody: Boolean = true,
    ): JsonObject {
        val (code, body) =
            try {
                withContext(Dispatchers.IO) {
                    client.newCall(request).execute().use { it.code to it.body.bytes() }
                }
            } catch (e: RefreshFailedException) {
                throw ApiException(e.error)
            } catch (_: SocketTimeoutException) {
                throw ApiException(ApiError.Timeout)
            } catch (_: IOException) {
                throw ApiException(ApiError.Network)
            }
        if (code in 200..299) {
            if (!readBody) return JsonObject(emptyMap())
            return try {
                json.parseToJsonElement(body.toString(Charsets.UTF_8)).jsonObject
            } catch (_: IllegalArgumentException) {
                throw ApiException(ApiError.Unknown)
            }
        }
        val error = ApiErrorParser.parse(code, body)
        if (error is ApiError.Defined && error.key == "CLIENT_UPDATE_REQUIRED") {
            val min = (error.data?.get("minimumVersion") as? JsonPrimitive)?.contentOrNull?.toIntOrNull()
            updates.markRequired(min)
        }
        throw ApiException(error)
    }

    private fun post(
        path: String,
        body: JsonObject,
    ): Request = Request.Builder().url(url(path)).post(body.toString().toRequestBody(jsonType)).build()

    private fun JsonObject.str(key: String): String = (this[key] as? JsonPrimitive)?.contentOrNull ?: ""

    private fun JsonObject.strOrNull(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.contentOrNull

    private fun JsonObject.flag(key: String): Boolean = (this[key] as? JsonPrimitive)?.booleanOrNull ?: false

    private fun JsonElement.strings(): List<String> =
        (this as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull } ?: emptyList()

    /** [accessToken], when given, authorises this call instead of the stored session. */
    suspend fun getMe(accessToken: String? = null): Me {
        val request = Request.Builder().url(url("me")).get()
        if (accessToken != null) request.header("Authorization", "Bearer $accessToken").tag(ExplicitAuth::class.java, ExplicitAuth)
        return call(request.build()).toMe()
    }

    /** Saves the non-null fields of [patch]; returns the stored user. */
    suspend fun updateProfile(patch: ProfilePatch): Me {
        val body =
            buildJsonObject {
                patch.displayName?.let { put("displayName", it) }
                patch.locale?.let { put("locale", it) }
                patch.timeZone?.let { put("timeZone", it) }
                patch.baseCurrency?.let { put("baseCurrency", it) }
                patch.theme?.let { put("theme", it.wire) }
            }
        return call(post("me/profile", body)).toMe()
    }

    private fun JsonObject.toMe(): Me {
        val o = this
        val twoStep = o["twoStep"] as? JsonObject
        return Me(
            id = o.str("id"),
            email = o.str("email"),
            displayName = o.str("displayName"),
            locale = o.str("locale"),
            timeZone = o.str("timeZone"),
            baseCurrency = o.str("baseCurrency"),
            status = o.str("status"),
            isOwner = o.flag("isOwner"),
            twoStepEnabled = twoStep?.flag("enabled") ?: false,
            recoveryCodesLeft = (twoStep?.get("recoveryCodesLeft") as? JsonPrimitive)?.intOrNull ?: 0,
            codesAcknowledged = twoStep?.get("codesAcknowledged")?.let { (it as? JsonPrimitive)?.booleanOrNull } ?: true,
            hasPassword = o.flag("hasPassword"),
            passwordUpdatedAt = o.strOrNull("passwordUpdatedAt")?.let(::parseInstant),
            confirmedUntil = o.strOrNull("confirmedUntil")?.let(::parseInstant),
            googleEmail = (o["google"] as? JsonObject)?.strOrNull("email"),
            theme = ThemeSetting.fromWire(o.strOrNull("theme")),
        )
    }

    suspend fun signUpOptions(): SignUpOptions {
        val o = call(Request.Builder().url(url("auth/sign-up-options")).get().build())
        val currencies = o["currencies"]?.jsonArray?.mapNotNull { (it as? JsonObject)?.str("code") } ?: emptyList()
        return SignUpOptions(currencies, o["locales"]?.strings() ?: emptyList())
    }

    suspend fun previewInvitation(token: String): InvitationPreview {
        val o = call(post("invitations/preview", buildJsonObject { put("token", token) }))
        return InvitationPreview(
            email = o.str("email"),
            inviterName = o.strOrNull("inviterName"),
            expiresAt = Instant.parse(o.str("expiresAt")),
            origin = o.str("origin"),
        )
    }

    /**
     * Creates the account with a password. Nothing is stored: the result is held until
     * [commitSignIn]. Null when the account exists but its user couldn't be read.
     */
    suspend fun acceptInvitation(
        token: String,
        email: String,
        displayName: String,
        locale: String,
        timeZone: String,
        baseCurrency: String,
        password: String,
    ): PendingSignIn? {
        val body =
            buildJsonObject {
                put("token", token)
                put("displayName", displayName)
                put("locale", locale)
                put("timeZone", timeZone)
                put("baseCurrency", baseCurrency)
                put(
                    "method",
                    buildJsonObject {
                        put("kind", "password")
                        put("password", password)
                    },
                )
                put("tokenDelivery", "body")
                put("deviceModel", Build.MODEL.take(MODEL_MAX))
            }
        val result = call(post("invitations/accept", body))
        val tokens = result["tokens"] as? JsonObject ?: throw ApiException(ApiError.Unknown)
        return try {
            pendingFrom(tokens)
        } catch (_: ApiException) {
            null
        }
    }

    /** `me` with the new access token, as a [PendingSignIn]; a failure ends the new session and rethrows. */
    private suspend fun pendingFrom(
        tokens: JsonObject,
        viaGoogle: Boolean = false,
    ): PendingSignIn {
        val session =
            try {
                tokens.toStoredSession(userId = "")
            } catch (_: java.time.format.DateTimeParseException) {
                throw ApiException(ApiError.Unknown)
            }
        val me =
            try {
                getMe(session.accessToken)
            } catch (e: ApiException) {
                abandon(session.accessToken)
                throw e
            }
        return PendingSignIn(session.copy(userId = me.id), tokens.strOrNull("deviceToken"), me, viaGoogle)
    }

    /** Signs in with a password; nothing is stored until [commitSignIn]. */
    suspend fun signIn(
        email: String,
        password: String,
    ): SignInOutcome {
        val trimmed = email.trim()
        val body =
            buildJsonObject {
                put("email", trimmed)
                put("password", password)
                put("tokenDelivery", "body")
                put("deviceModel", Build.MODEL.take(MODEL_MAX))
                tokenStore.deviceTokenFor(trimmed)?.let { put("deviceToken", it) }
            }
        val result = call(post("auth/sign-in", body))
        return when (result.strOrNull("status")) {
            "signed_in" -> {
                val tokens = result["tokens"] as? JsonObject ?: throw ApiException(ApiError.Unknown)
                SignInOutcome.Ready(pendingFrom(tokens))
            }

            "two_step_required" ->
                try {
                    SignInOutcome.TwoStepRequired(result.str("challengeToken"), Instant.parse(result.str("expiresAt")))
                } catch (_: java.time.format.DateTimeParseException) {
                    throw ApiException(ApiError.Unknown)
                }

            else -> throw ApiException(ApiError.Unknown)
        }
    }

    /** Completes a sign-in with the second factor; nothing is stored until [commitSignIn]. */
    suspend fun verifyTwoStep(
        challenge: TwoStepChallenge,
        code: String?,
        recoveryCode: String?,
    ): TwoStepVerified {
        val body =
            buildJsonObject {
                put("challengeToken", challenge.token)
                if (code != null) put("code", code)
                if (recoveryCode != null) put("recoveryCode", recoveryCode)
                put("tokenDelivery", "body")
                put("deviceModel", Build.MODEL.take(MODEL_MAX))
                tokenStore.deviceTokenFor(challenge.email)?.let { put("deviceToken", it) }
            }
        val result = call(post("auth/two-step/verify", body))
        val tokens = result["tokens"] as? JsonObject ?: throw ApiException(ApiError.Unknown)
        val left = (result["recoveryCodesLeft"] as? JsonPrimitive)?.intOrNull
        return TwoStepVerified(pendingFrom(tokens, challenge.viaGoogle), left, result.flag("googleLinked"))
    }

    /** `me.confirm` with one factor; returns when the confirmation lasts until. */
    suspend fun confirm(
        password: String? = null,
        code: String? = null,
        recoveryCode: String? = null,
    ): Instant {
        val body =
            buildJsonObject {
                if (password != null) put("password", password)
                if (code != null) put("code", code)
                if (recoveryCode != null) put("recoveryCode", recoveryCode)
            }
        return parseInstant(call(post("me/confirm", body)).str("confirmedUntil"))
    }

    private fun parseInstant(text: String): Instant =
        try {
            Instant.parse(text)
        } catch (_: java.time.format.DateTimeParseException) {
            throw ApiException(ApiError.Unknown)
        }

    private fun JsonObject.toSecret() =
        TwoStepSecret(str("secret"), str("otpauthUri"), parseInstant(str("expiresAt")))

    private suspend fun postEmpty(path: String): JsonObject = call(post(path, JsonObject(emptyMap())))

    suspend fun twoStepSetup(): TwoStepSecret = postEmpty("me/two-step/setup").toSecret()

    /** Turns two-step on; returns the ten recovery codes, shown once. */
    suspend fun twoStepEnable(code: String): List<String> =
        call(post("me/two-step/enable", buildJsonObject { put("code", code) }))["recoveryCodes"]?.strings() ?: emptyList()

    suspend fun acknowledgeRecoveryCodes() {
        postEmpty("me/two-step/acknowledge-codes")
    }

    suspend fun twoStepDisable(
        code: String?,
        recoveryCode: String?,
    ) {
        val body =
            buildJsonObject {
                if (code != null) put("code", code)
                if (recoveryCode != null) put("recoveryCode", recoveryCode)
            }
        call(post("me/two-step/disable", body))
    }

    suspend fun regenerateRecoveryCodes(): List<String> = postEmpty("me/two-step/recovery-codes")["recoveryCodes"]?.strings() ?: emptyList()

    suspend fun twoStepReplaceStart(): TwoStepSecret = postEmpty("me/two-step/replace/start").toSecret()

    suspend fun twoStepReplaceConfirm(code: String) {
        call(post("me/two-step/replace/confirm", buildJsonObject { put("code", code) }))
    }

    /** Asks for a reset link; any 2xx is success and the body isn't read. */
    suspend fun requestPasswordReset(email: String) {
        call(post("auth/password-reset/request", buildJsonObject { put("email", email) }), readBody = false)
    }

    /** `me.changePassword`; returns how many other sessions it ended (0 when the answer lacks it). */
    suspend fun changePassword(
        newPassword: String,
        signOutOthers: Boolean,
    ): Int {
        val body =
            buildJsonObject {
                put("newPassword", newPassword)
                put("signOutOthers", signOutOthers)
            }
        return (call(post("me/password/change", body))["revokedOthers"] as? JsonPrimitive)?.intOrNull ?: 0
    }

    /** Stores the session, the device token and the email, once the owner check allowed it. */
    suspend fun commitSignIn(pending: PendingSignIn) {
        tokenStore.save(pending.session)
        pending.deviceToken?.let { tokenStore.saveDeviceToken(pending.me.email, it) }
        tokenStore.saveLastEmail(pending.me.email)
        if (pending.viaGoogle) tokenStore.setUsedGoogleBefore(true)
    }

    /** A one-time nonce for a Google ID token; sign-in and sign-up use the public route, link and confirm the signed-in one. */
    suspend fun googleNonce(intent: GoogleIntent): String {
        val path = if (intent == GoogleIntent.SignIn || intent == GoogleIntent.SignUp) "auth/google/nonce" else "me/google/nonce"
        val nonce = call(post(path, buildJsonObject { put("intent", intent.wire) })).strOrNull("nonce")
        if (nonce.isNullOrBlank()) throw ApiException(ApiError.Unknown)
        return nonce
    }

    /** Signs in (or starts a sign-up) with a Google ID token; nothing is stored until [commitSignIn]. */
    suspend fun googleAndroid(
        idToken: String,
        invitationToken: String? = null,
    ): GoogleSignInOutcome {
        val body =
            buildJsonObject {
                put("idToken", idToken)
                if (invitationToken != null) put("invitationToken", invitationToken)
                put("tokenDelivery", "body")
                put("deviceModel", Build.MODEL.take(MODEL_MAX))
                // The account isn't known yet: the last signed-in email's device token is offered.
                tokenStore.lastEmail()?.let { email -> tokenStore.deviceTokenFor(email) }?.let { put("deviceToken", it) }
            }
        val result = call(post("auth/google/android", body))
        return when (result.strOrNull("status")) {
            "signed_in" -> {
                val tokens = result["tokens"] as? JsonObject ?: throw ApiException(ApiError.Unknown)
                GoogleSignInOutcome.Ready(pendingFrom(tokens, viaGoogle = true), result.flag("googleLinked"))
            }

            "two_step_required" ->
                GoogleSignInOutcome.TwoStepRequired(result.str("challengeToken"), parseInstant(result.str("expiresAt")))

            "sign_up" ->
                GoogleSignInOutcome.SignUp(result.str("signUpTicket"), result.str("googleEmail"), result.strOrNull("suggestedName"))

            else -> throw ApiException(ApiError.Unknown)
        }
    }

    /** Links or confirms with a Google ID token for the signed-in user. */
    suspend fun meGoogleAndroid(idToken: String): MeGoogleOutcome {
        val result = call(post("me/google/android", buildJsonObject { put("idToken", idToken) }))
        return when (result.strOrNull("status")) {
            "linked" -> MeGoogleOutcome.Linked
            "confirmed" -> MeGoogleOutcome.Confirmed(parseInstant(result.str("confirmedUntil")))
            else -> throw ApiException(ApiError.Unknown)
        }
    }

    suspend fun disconnectGoogle() {
        postEmpty("me/google/disconnect")
    }

    suspend fun addPassword(newPassword: String) {
        call(post("me/password/add", buildJsonObject { put("newPassword", newPassword) }), readBody = false)
    }

    /** As [acceptInvitation], with the Google sign-up ticket in place of a password. */
    suspend fun acceptInvitationWithGoogle(
        token: String,
        email: String,
        displayName: String,
        locale: String,
        timeZone: String,
        baseCurrency: String,
        ticket: String,
    ): PendingSignIn? {
        val body =
            buildJsonObject {
                put("token", token)
                put("displayName", displayName)
                put("locale", locale)
                put("timeZone", timeZone)
                put("baseCurrency", baseCurrency)
                put(
                    "method",
                    buildJsonObject {
                        put("kind", "google")
                        put("ticket", ticket)
                    },
                )
                put("tokenDelivery", "body")
                put("deviceModel", Build.MODEL.take(MODEL_MAX))
            }
        val result = call(post("invitations/accept", body))
        val tokens = result["tokens"] as? JsonObject ?: throw ApiException(ApiError.Unknown)
        return try {
            pendingFrom(tokens, viaGoogle = true)
        } catch (_: ApiException) {
            null
        }
    }

    /** Ends a sign-in that won't be stored; a failure is ignored. */
    suspend fun abandonSignIn(pending: PendingSignIn) {
        abandon(pending.session.accessToken)
    }

    private suspend fun abandon(accessToken: String) {
        try {
            call(signOutRequest(accessToken))
        } catch (_: ApiException) {
            // Best effort: the session expires on its own.
        }
    }

    private fun signOutRequest(accessToken: String?): Request {
        val request = Request.Builder().url(url("auth/sign-out")).post("{}".toRequestBody(jsonType))
        if (accessToken != null) request.header("Authorization", "Bearer $accessToken").tag(ExplicitAuth::class.java, ExplicitAuth)
        return request.build()
    }

    /** Ends the stored session on the server and clears it; any other failure keeps it. */
    suspend fun signOut() {
        try {
            call(signOutRequest(null))
        } catch (e: ApiException) {
            val error = e.error
            if (!(error is ApiError.Defined && error.key == "UNAUTHENTICATED")) throw e
        }
        tokenStore.clear()
    }

    private companion object {
        const val MODEL_MAX = 100
    }
}
