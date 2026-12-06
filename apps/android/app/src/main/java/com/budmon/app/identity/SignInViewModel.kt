// F-208 (S-3): the sign-in form's state and the password sign-in; S-4 hands a second step on;
// S-6 adds Google sign-in and one-tap.
package com.budmon.app.identity

import android.app.Activity
import androidx.annotation.StringRes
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
import com.budmon.app.identity.google.GoogleLinkedNotice
import com.budmon.app.identity.google.OneTapGate
import com.budmon.app.identity.store.TokenStore
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import javax.inject.Inject

/** [ownerDialog] is the number of another user's entries to ask about, or null. */
data class SignInFormState(
    val email: String = "",
    val password: String = "",
    @StringRes val emailError: Int? = null,
    @StringRes val passwordError: Int? = null,
    val formError: UiText? = null,
    val busy: Boolean = false,
    val ownerDialog: Int? = null,
    val ownerBusy: OwnerChoice? = null,
)

@HiltViewModel
class SignInViewModel
    @Inject
    constructor(
        private val repository: AuthRepository,
        private val guard: OutboxOwnerGuard,
        private val tokenStore: TokenStore,
        private val google: GoogleCredentialClient = GoogleCredentialClient.Unavailable,
        private val oneTap: OneTapGate = OneTapGate(),
        private val linkedNotice: GoogleLinkedNotice = GoogleLinkedNotice(),
    ) : ViewModel() {
        var form by mutableStateOf(SignInFormState())
            private set

        private var pending: PendingSignIn? = null

        /** Whether the held Google sign-in linked the account (shown once it completes). */
        private var pendingGoogleLinked = false

        val googleAvailable: Boolean get() = google.isAvailable

        init {
            viewModelScope.launch {
                val last = tokenStore.lastEmail()
                if (last != null && form.email.isEmpty()) form = form.copy(email = last)
            }
        }

        fun onEmailChange(value: String) {
            form = form.copy(email = value, emailError = null, formError = null)
        }

        fun onPasswordChange(value: String) {
            form = form.copy(password = value, passwordError = null, formError = null)
        }

        /** Checks the form, signs in, and on success saves the password and calls [onSignedIn]. */
        fun submit(
            isOnline: Boolean,
            savePassword: suspend (String, String) -> Unit,
            onSignedIn: (Me) -> Unit,
            onTwoStep: (TwoStepChallenge) -> Unit,
        ) {
            if (form.busy) return
            val email = form.email.trim()
            val password = form.password
            val emailError =
                when {
                    email.isEmpty() -> R.string.form_email_required
                    !email.contains('@') -> R.string.form_email_invalid
                    else -> null
                }
            val passwordError = if (password.isEmpty()) R.string.form_password_required else null
            form = form.copy(emailError = emailError, passwordError = passwordError, formError = null)
            if (emailError != null || passwordError != null) return
            if (!isOnline) {
                form = form.copy(formError = UiText(R.string.signin_offline))
                return
            }
            form = form.copy(busy = true)
            viewModelScope.launch {
                try {
                    when (val outcome = repository.signIn(email, password)) {
                        is SignInOutcome.Ready -> decide(outcome.pending, guard.complete(outcome.pending), savePassword, onSignedIn)
                        is SignInOutcome.TwoStepRequired ->
                            onTwoStep(TwoStepChallenge(outcome.challengeToken, outcome.expiresAt, email, password))
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    form = form.copy(formError = readError(e))
                } finally {
                    form = form.copy(busy = false)
                }
            }
        }

        /** The button: the full Google sheet. */
        fun continueWithGoogle(
            activity: Activity,
            isOnline: Boolean,
            onSignedIn: (Me) -> Unit,
            onTwoStep: (TwoStepChallenge) -> Unit,
        ) {
            if (form.busy || !googleAvailable) return
            if (!isOnline) {
                form = form.copy(formError = UiText(R.string.signin_offline))
                return
            }
            viewModelScope.launch { runGoogle(activity, false, onSignedIn, onTwoStep) }
        }

        /** One-tap, once per process, for someone who has used Google here; failures show nothing. */
        fun maybeOneTap(
            activity: Activity,
            isOnline: Boolean,
            onSignedIn: (Me) -> Unit,
            onTwoStep: (TwoStepChallenge) -> Unit,
        ) {
            if (!oneTap.tryConsume()) return
            if (!googleAvailable || !isOnline || form.busy) return
            viewModelScope.launch {
                if (!tokenStore.usedGoogleBefore() || form.busy) return@launch
                runGoogle(activity, true, onSignedIn, onTwoStep)
            }
        }

        private suspend fun runGoogle(
            activity: Activity,
            quiet: Boolean,
            onSignedIn: (Me) -> Unit,
            onTwoStep: (TwoStepChallenge) -> Unit,
        ) {
            form = form.copy(busy = true, formError = if (quiet) form.formError else null)
            try {
                val nonce =
                    try {
                        repository.googleNonce(GoogleIntent.SignIn)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        if (quiet) return
                        throw e
                    }
                when (val result = google.signIn(activity, nonce, quiet)) {
                    is GoogleCredentialResult.Token -> {
                        form = form.copy(formError = null)
                        afterGoogle(repository.googleAndroid(result.idToken), onSignedIn, onTwoStep)
                    }

                    GoogleCredentialResult.Cancelled -> if (!quiet) form = form.copy(formError = UiText(R.string.google_cancelled))

                    GoogleCredentialResult.NoAccount, GoogleCredentialResult.Failed ->
                        if (!quiet) form = form.copy(formError = UiText(R.string.error_google_signin_failed))
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                form = form.copy(formError = readError(e))
            } finally {
                form = form.copy(busy = false)
            }
        }

        private suspend fun afterGoogle(
            outcome: GoogleSignInOutcome,
            onSignedIn: (Me) -> Unit,
            onTwoStep: (TwoStepChallenge) -> Unit,
        ) {
            when (outcome) {
                is GoogleSignInOutcome.Ready -> {
                    pendingGoogleLinked = outcome.googleLinked
                    decide(outcome.pending, guard.complete(outcome.pending), { _, _ -> }, onSignedIn)
                }

                is GoogleSignInOutcome.TwoStepRequired ->
                    onTwoStep(
                        TwoStepChallenge(
                            outcome.challengeToken,
                            outcome.expiresAt,
                            tokenStore.lastEmail() ?: "",
                            null,
                            viaGoogle = true,
                        ),
                    )

                // A sign-in nonce can't sign up.
                is GoogleSignInOutcome.SignUp -> form = form.copy(formError = readError(ApiException(ApiError.Unknown)))
            }
        }

        private suspend fun decide(
            signedIn: PendingSignIn,
            decision: OwnerDecision,
            savePassword: suspend (String, String) -> Unit,
            onSignedIn: (Me) -> Unit,
        ) {
            when (decision) {
                OwnerDecision.Proceed -> finish(signedIn, savePassword, onSignedIn)

                is OwnerDecision.AskDiscard -> {
                    pending = signedIn
                    form = form.copy(ownerDialog = decision.count)
                }
            }
        }

        private suspend fun finish(
            signedIn: PendingSignIn,
            savePassword: suspend (String, String) -> Unit,
            onSignedIn: (Me) -> Unit,
        ) {
            val email = form.email.trim()
            val password = form.password
            pending = null
            form = form.copy(password = "", ownerDialog = null)
            if (signedIn.viaGoogle) {
                // A Google sign-in has no password to save.
                if (pendingGoogleLinked) linkedNotice.post()
                pendingGoogleLinked = false
            } else {
                try {
                    savePassword(email, password)
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    // No credential provider, or the user declined.
                }
            }
            onSignedIn(signedIn.me)
        }

        /** Back from the two-step screen with the sign-in over. */
        fun showTwoStepEnded(reason: TwoStepEndReason) {
            val message = if (reason == TwoStepEndReason.TooManyAttempts) R.string.twostep_too_many else R.string.twostep_timeout
            form = form.copy(formError = UiText(message))
        }

        private fun readError(e: Exception): UiText =
            IdentityErrorMessages.forError((e as? ApiException)?.error ?: ApiError.Unknown, Operation.Read)

        /** The dialog's Delete and continue; ignored while a dialog action runs. */
        fun discardOtherUsersEntries(
            savePassword: suspend (String, String) -> Unit,
            onSignedIn: (Me) -> Unit,
            onTwoStep: (TwoStepChallenge) -> Unit,
        ) {
            val held = pending ?: return
            if (form.ownerBusy != null) return
            form = form.copy(ownerBusy = OwnerChoice.Delete)
            viewModelScope.launch {
                try {
                    guard.discardAndProceed(held)
                    // Stored now: nothing is left to release.
                    pending = null
                    finish(held, savePassword, onSignedIn)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    form = form.copy(formError = readError(e))
                } finally {
                    form = form.copy(ownerBusy = null)
                }
            }
        }

        /** The dialog's Cancel, and its dismissal: the held sign-in ends, the form stays. */
        fun keepOtherUsersEntries() {
            val held = pending ?: return
            if (form.ownerBusy != null) return
            form = form.copy(ownerBusy = OwnerChoice.Cancel)
            viewModelScope.launch {
                try {
                    guard.cancel(held)
                    pending = null
                    form = form.copy(ownerDialog = null, password = "")
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    pending = null
                    form = form.copy(ownerDialog = null, password = "", formError = readError(e))
                } finally {
                    form = form.copy(ownerBusy = null)
                }
            }
        }

        /** A sign-in still waiting on the dialog is ended. */
        override fun onCleared() {
            pending?.let { guard.release(it) }
            pending = null
        }
    }
