// F-212: the invitation flow's state, from the preview to the new account (password or Google).
package com.budmon.app.identity

import android.app.Activity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.budmon.app.R
import com.budmon.app.core.error.Operation
import com.budmon.app.core.error.UiText
import com.budmon.app.core.network.ApiError
import com.budmon.app.identity.google.GoogleCredentialClient
import com.budmon.app.identity.google.GoogleCredentialResult
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.time.Instant
import java.time.ZoneId
import java.util.Currency
import java.util.Locale
import javax.inject.Inject

sealed interface InviteProblem {
    data class Expired(val at: Instant?) : InviteProblem

    data object Revoked : InviteProblem

    data class Used(val recent: Boolean) : InviteProblem

    data object Invalid : InviteProblem

    /** Anything else: shown through the error mapping, with Try again. */
    data class Failed(val error: ApiError) : InviteProblem
}

sealed interface InviteState {
    data object Checking : InviteState

    data class Join(val preview: InvitationPreview) : InviteState

    data class SetUp(val preview: InvitationPreview, val options: SignUpOptions) : InviteState

    /** [origin] is the invitation's origin, when known; the screen decides the ask line from it. */
    data class Problem(
        val problem: InviteProblem,
        val inviter: String?,
        val origin: String? = null,
    ) : InviteState
}

private const val MIN_PASSWORD = 12
private const val MAX_PASSWORD = 128
private const val MAX_NAME = 80

/** A field's error as a string resource, or null. */
typealias FieldError = Int?

@HiltViewModel
class InviteViewModel
@Inject
constructor(
    private val repository: AuthRepository,
    private val guard: OutboxOwnerGuard,
    private val google: GoogleCredentialClient = GoogleCredentialClient.Unavailable,
) : ViewModel() {
    var state by mutableStateOf<InviteState>(InviteState.Checking)
        private set

    var name by mutableStateOf("")
    var password by mutableStateOf("")
    var currency by mutableStateOf<String?>(null)
    var timeZone by mutableStateOf<String?>(ZoneId.systemDefault().id)
    var language by mutableStateOf<String?>(null)
    var nameError by mutableStateOf<FieldError>(null)
    var passwordError by mutableStateOf<FieldError>(null)
    var currencyError by mutableStateOf<FieldError>(null)
    var timeZoneError by mutableStateOf<FieldError>(null)

    /** A message for a failure that has no field (rate limit, outage, no room). */
    var formError by mutableStateOf<UiText?>(null)
        private set
    var busy by mutableStateOf(false)
        private set

    /** The number of another user's entries to ask about after the account was created, or null. */
    var ownerDialog by mutableStateOf<Int?>(null)
        private set

    /** The dialog button that is running, or null. */
    var ownerBusy by mutableStateOf<OwnerChoice?>(null)
        private set

    private var pendingSignIn: PendingSignIn? = null

    /** The Google sign-up ticket, in memory only. */
    private var ticket: String? = null

    val googleAvailable: Boolean get() = google.isAvailable

    /** The Google account's email while set-up is in Google mode. */
    var googleEmail by mutableStateOf<String?>(null)
        private set

    private var token: String? = null
    private var preview: InvitationPreview? = null

    /** Whether a link was opened; false after the process was recreated. */
    val hasToken: Boolean
        get() = token != null

    /** Starts the flow for [value] from a clean form. The token lives only here, never in saved state. */
    fun open(value: String) {
        val same = token == value
        // The same token keeps its state, unless it ended in a problem.
        if (same && state !is InviteState.Problem) return
        if (!same) {
            token = value
            preview = null
            name = ""
            password = ""
            currency = null
            language = null
            nameError = null
            passwordError = null
            currencyError = null
            timeZoneError = null
            formError = null
        }
        check()
    }

    /** Back from set-up to the join screen. */
    fun backToJoin() {
        val p = preview ?: return
        clearTicket()
        formError = null
        state = InviteState.Join(p)
    }

    fun check() {
        val current = token ?: return
        state = InviteState.Checking
        viewModelScope.launch {
            try {
                val p = repository.previewInvitation(current)
                preview = p
                state = InviteState.Join(p)
            } catch (e: ApiException) {
                state = problemState(e.error)
            }
        }
    }

    private fun clearTicket() {
        ticket = null
        googleEmail = null
    }

    /** Continue with Google from Join: a sign-up ticket takes the person to set-up without a password. */
    fun continueWithGoogle(activity: Activity) {
        val current = token ?: return
        val p = preview ?: return
        if (state !is InviteState.Join || busy || !googleAvailable) return
        busy = true
        formError = null
        viewModelScope.launch {
            try {
                val nonce = repository.googleNonce(GoogleIntent.SignUp)
                when (val result = google.signIn(activity, nonce, false)) {
                    is GoogleCredentialResult.Token -> afterGoogle(repository.googleAndroid(result.idToken, current), p)
                    GoogleCredentialResult.Cancelled -> formError = UiText(R.string.google_cancelled)
                    GoogleCredentialResult.NoAccount, GoogleCredentialResult.Failed ->
                        formError = UiText(R.string.error_google_signin_failed)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                val error = (e as? ApiException)?.error ?: ApiError.Unknown
                if (error is ApiError.Defined && error.key.startsWith("INVITATION_")) {
                    state = problemState(error)
                } else if (error is ApiError.Defined && error.key == "GOOGLE_ACCOUNT_IN_USE") {
                    formError = UiText(R.string.invite_google_account_in_use)
                } else {
                    formError = IdentityErrorMessages.forError(error, Operation.Create)
                }
            } finally {
                busy = false
            }
        }
    }

    private suspend fun afterGoogle(
        outcome: GoogleSignInOutcome,
        p: InvitationPreview,
    ) {
        when (outcome) {
            is GoogleSignInOutcome.SignUp -> {
                val options = repository.signUpOptions()
                if (currency == null) currency = defaultCurrency(options.currencies)
                if (language == null) language = defaultLanguage(options.locales)
                if (name.isBlank()) name = outcome.suggestedName.orEmpty().trim()
                ticket = outcome.ticket
                googleEmail = outcome.googleEmail
                state = InviteState.SetUp(p, options)
            }

            // A sign-up nonce never signs in.
            is GoogleSignInOutcome.Ready, is GoogleSignInOutcome.TwoStepRequired ->
                formError = IdentityErrorMessages.forError(ApiError.Unknown, Operation.Create)
        }
    }

    fun usePassword() {
        val p = preview ?: return
        if (busy) return
        clearTicket()
        busy = true
        viewModelScope.launch {
            try {
                val options = repository.signUpOptions()
                if (currency == null) currency = defaultCurrency(options.currencies)
                if (language == null) language = defaultLanguage(options.locales)
                state = InviteState.SetUp(p, options)
            } catch (e: ApiException) {
                state = problemState(e.error)
            } finally {
                busy = false
            }
        }
    }

    /** The problem with the inviter and origin the error carried; the preview's when it carried none. */
    private fun problemState(error: ApiError): InviteState.Problem {
        val data = (error as? ApiError.Defined)?.data
        val named = data?.get("inviterName")
        val inviter =
            if (named == null) preview?.inviterName else (named as? JsonPrimitive)?.takeIf { it.isString }?.content
        val origin = (data?.get("origin") as? JsonPrimitive)?.takeIf { it.isString }?.content ?: preview?.origin
        return InviteState.Problem(problemOf(error), inviter, origin)
    }

    private fun problemOf(error: ApiError): InviteProblem {
        if (error !is ApiError.Defined) return InviteProblem.Failed(error)
        return when (error.key) {
            "INVITATION_EXPIRED" ->
                InviteProblem.Expired(
                    (error.data?.get("expiredAt") as? JsonPrimitive)?.content?.let {
                        try {
                            Instant.parse(it)
                        } catch (_: java.time.format.DateTimeParseException) {
                            null
                        }
                    },
                )

            "INVITATION_REVOKED" -> InviteProblem.Revoked
            "INVITATION_USED" -> InviteProblem.Used((error.data?.get("recent") as? JsonPrimitive)?.content == "true")
            "INVITATION_INVALID" -> InviteProblem.Invalid
            else -> InviteProblem.Failed(error)
        }
    }

    private fun defaultCurrency(active: List<String>): String =
        try {
            Currency.getInstance(Locale.getDefault()).currencyCode.takeIf { it in active }
        } catch (_: IllegalArgumentException) {
            null
        } ?: "USD"

    private fun defaultLanguage(locales: List<String>): String {
        val tag = Locale.getDefault().toLanguageTag()
        return locales.firstOrNull { it == tag } ?: locales.firstOrNull { it == Locale.getDefault().language } ?: "en"
    }

    private fun validate(): Boolean {
        val googleMode = ticket != null
        val nameLength = name.trim().codePointCount(0, name.trim().length)
        nameError =
            when {
                nameLength == 0 -> R.string.profile_name_required
                nameLength > MAX_NAME -> R.string.profile_name_too_long
                else -> null
            }
        val passwordLength = password.codePointCount(0, password.length)
        passwordError =
            when {
                googleMode -> null
                passwordLength < MIN_PASSWORD -> R.string.password_too_short
                passwordLength > MAX_PASSWORD -> R.string.password_too_long
                else -> null
            }
        currencyError = if (currency == null) R.string.profile_currency_required else null
        timeZoneError = if (timeZone == null) R.string.profile_time_zone_required else null
        return nameError == null && passwordError == null && currencyError == null && timeZoneError == null
    }

    /** Creates the account; [onDone] gets the new user once the session is stored. */
    fun submit(onDone: (Me) -> Unit) {
        val current = token ?: return
        formError = null
        if (busy || !validate()) return
        busy = true
        viewModelScope.launch {
            try {
                val held = ticket
                val created =
                    if (held != null) {
                        repository.acceptInvitationWithGoogle(
                            token = current,
                            email = preview?.email.orEmpty(),
                            displayName = name.trim(),
                            locale = language ?: "en",
                            timeZone = timeZone ?: ZoneId.systemDefault().id,
                            baseCurrency = currency ?: "USD",
                            ticket = held,
                        )
                    } else {
                        repository.acceptInvitation(
                            token = current,
                            email = preview?.email.orEmpty(),
                            displayName = name.trim(),
                            locale = language ?: "en",
                            timeZone = timeZone ?: ZoneId.systemDefault().id,
                            baseCurrency = currency ?: "USD",
                            password = password,
                        )
                    }
                password = ""
                if (created == null) {
                    accountReady()
                } else {
                    when (val decision = guard.complete(created)) {
                        OwnerDecision.Proceed -> onDone(created.me)

                        is OwnerDecision.AskDiscard -> {
                            pendingSignIn = created
                            ownerDialog = decision.count
                        }
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                fail((e as? ApiException)?.error ?: ApiError.Unknown)
            } finally {
                busy = false
            }
        }
    }

    /** The dialog's Delete and continue; ignored while a dialog action runs. */
    fun discardOtherUsersEntries(onDone: (Me) -> Unit) {
        val held = pendingSignIn ?: return
        if (ownerBusy != null) return
        ownerBusy = OwnerChoice.Delete
        viewModelScope.launch {
            try {
                guard.discardAndProceed(held)
                pendingSignIn = null
                ownerDialog = null
                onDone(held.me)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                formError = IdentityErrorMessages.forError((e as? ApiException)?.error ?: ApiError.Unknown, Operation.Create)
            } finally {
                ownerBusy = null
            }
        }
    }

    /** The dialog's Cancel, and its dismissal: the new session ends and the user signs in later. */
    fun keepOtherUsersEntries() {
        val held = pendingSignIn ?: return
        if (ownerBusy != null) return
        ownerBusy = OwnerChoice.Cancel
        viewModelScope.launch {
            try {
                guard.cancel(held)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // The session ends on its own.
            } finally {
                pendingSignIn = null
                ownerDialog = null
                ownerBusy = null
                accountReady()
            }
        }
    }

    /** A new session still waiting on the dialog is ended. */
    override fun onCleared() {
        pendingSignIn?.let { guard.release(it) }
        pendingSignIn = null
    }

    /** The account exists but this phone doesn't hold its session. */
    private fun accountReady() {
        state = InviteState.Problem(InviteProblem.Used(recent = true), preview?.inviterName, preview?.origin)
    }

    /** Back to Join with [message]; the Google ticket is gone. */
    private fun backToJoinWith(message: UiText) {
        val p = preview
        clearTicket()
        if (p != null) state = InviteState.Join(p)
        formError = message
    }

    private fun fail(error: ApiError) {
        if (error is ApiError.Defined) {
            when (error.key) {
                "PASSWORD_TOO_WEAK" -> {
                    passwordError =
                        when ((error.data?.get("reason") as? JsonPrimitive)?.content) {
                            "too_short" -> R.string.password_too_short
                            "too_long" -> R.string.password_too_long
                            "common" -> R.string.password_common
                            "contains_email" -> R.string.password_contains_email
                            else -> null
                        }
                    if (passwordError != null) return
                }

                "VALIDATION_FAILED" -> {
                    val issues = error.data?.get("issues") as? JsonArray
                    var mapped = false
                    for (issue in issues.orEmpty()) {
                        val fields = issue as? JsonObject
                        val path = (fields?.get("path") as? JsonArray)?.firstOrNull() as? JsonPrimitive
                        val code = (fields?.get("code") as? JsonPrimitive)?.content
                        when (path?.content) {
                            "displayName" ->
                                nameError =
                                    when (code) {
                                        "too_big" -> R.string.profile_name_too_long
                                        "too_small" -> R.string.profile_name_required
                                        else -> R.string.error_validation_form
                                    }

                            "baseCurrency" -> currencyError = R.string.profile_currency_required
                            "timeZone" -> timeZoneError = R.string.profile_time_zone_required
                            else -> continue
                        }
                        mapped = true
                    }
                    if (mapped) return
                }

                "SIGNUP_TICKET_INVALID" -> {
                    backToJoinWith(UiText(R.string.setup_ticket_expired))
                    return
                }

                "GOOGLE_ACCOUNT_IN_USE" -> {
                    backToJoinWith(UiText(R.string.invite_google_account_in_use))
                    return
                }

                "GOOGLE_ACCOUNT_NOT_ALLOWED" -> {
                    backToJoinWith(IdentityErrorMessages.forError(error, Operation.Create))
                    return
                }

                "USER_CAP_REACHED" -> {
                    val inviter = preview?.inviterName?.trim().orEmpty()
                    formError =
                        if (inviter.isEmpty()) {
                            UiText(R.string.invite_full_no_inviter)
                        } else {
                            UiText(R.string.invite_full, listOf(inviter))
                        }
                    return
                }

                "INVITATION_INVALID", "INVITATION_EXPIRED", "INVITATION_REVOKED", "INVITATION_USED" -> {
                    state = problemState(error)
                    return
                }
            }
        }
        formError = IdentityErrorMessages.forError(error, Operation.Create)
    }
}
