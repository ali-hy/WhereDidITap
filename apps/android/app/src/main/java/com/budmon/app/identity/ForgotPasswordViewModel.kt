// F-210 (S-5): Forgot password: the request, the sent state and its 60 s resend countdown. The
// emailed link opens the browser (LD-9); the app never opens it.
package com.budmon.app.identity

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
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import javax.inject.Inject
import kotlin.math.ceil
import kotlin.time.Duration.Companion.seconds
import kotlin.time.TimeSource

/** [sentTo] non-null is the sent state; [resendIn] counts down in whole seconds. */
data class ForgotPasswordState(
    val email: String = "",
    @StringRes val emailError: Int? = null,
    val formError: UiText? = null,
    val busy: Boolean = false,
    val sentTo: String? = null,
    val resendIn: Int = 0,
)

private val RESEND_WAIT = 60.seconds

@HiltViewModel
class ForgotPasswordViewModel
    @Inject
    constructor(
        private val repository: AuthRepository,
        private val timeSource: TimeSource,
    ) : ViewModel() {
        var state by mutableStateOf(ForgotPasswordState())
            private set

        private var countdown: Job? = null

        /** A fresh form with [email] (trimmed) prefilled; drops a sent state and its countdown. */
        fun start(email: String) {
            countdown?.cancel()
            countdown = null
            state = ForgotPasswordState(email = email.trim())
        }

        fun onEmailChange(value: String) {
            state = state.copy(email = value, emailError = null, formError = null)
        }

        fun submit() {
            if (state.busy || state.sentTo != null) return
            val email = state.email.trim()
            val error =
                when {
                    email.isEmpty() -> R.string.form_email_required
                    !email.contains('@') -> R.string.form_email_invalid
                    else -> null
                }
            state = state.copy(emailError = error, formError = null)
            if (error != null) return
            send(email)
        }

        /** The sent state's Send it again, once the wait is over. */
        fun resend() {
            val to = state.sentTo ?: return
            if (state.resendIn != 0 || state.busy) return
            send(to)
        }

        private fun send(email: String) {
            state = state.copy(busy = true, formError = null)
            viewModelScope.launch {
                try {
                    repository.requestPasswordReset(email)
                    state = state.copy(sentTo = email, resendIn = RESEND_WAIT.inWholeSeconds.toInt())
                    startCountdown()
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    val error = (e as? ApiException)?.error ?: ApiError.Unknown
                    state = state.copy(formError = IdentityErrorMessages.forError(error, Operation.Mutation))
                } finally {
                    state = state.copy(busy = false)
                }
            }
        }

        /** Counts [ForgotPasswordState.resendIn] down from now, each whole second. */
        private fun startCountdown() {
            countdown?.cancel()
            val mark = timeSource.markNow()
            countdown =
                viewModelScope.launch {
                    while (true) {
                        val left = RESEND_WAIT - mark.elapsedNow()
                        val seconds = maxOf(0, ceil(left.inWholeMilliseconds / 1000.0).toInt())
                        state = state.copy(resendIn = seconds)
                        if (seconds == 0) break
                        delay(left - (seconds - 1).seconds)
                    }
                }
        }
    }
