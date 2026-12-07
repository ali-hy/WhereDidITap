// F-214 (S-4, A-101): the two-step actions on Sign-in & security. Scoped to the settings/security
// back-stack entry; the codes live only in this view model's memory. S-6 adds Add a password and
// the Google connect and disconnect.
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
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonPrimitive
import javax.inject.Inject

private const val MIN_PASSWORD = 12
private const val MAX_PASSWORD = 128

data class TurnOffFormState(
    val useRecovery: Boolean = false,
    val value: String = "",
    @StringRes val error: Int? = null,
    val formError: UiText? = null,
    val showRecoveryHint: Boolean = false,
    val busy: Boolean = false,
) {
    // [value] is a code being typed.
    override fun toString(): String = "TurnOffFormState(useRecovery=$useRecovery, busy=$busy)"
}

/** The change-password sheet; [password] is what is being typed. */
data class ChangePasswordFormState(
    val password: String = "",
    val signOutOthers: Boolean = true,
    @StringRes val error: Int? = null,
    val formError: UiText? = null,
    val busy: Boolean = false,
) {
    override fun toString(): String = "ChangePasswordFormState(signOutOthers=$signOutOthers, busy=$busy)"
}

/** The add-password sheet; [password] is what is being typed. */
data class AddPasswordFormState(
    val password: String = "",
    @StringRes val error: Int? = null,
    val formError: UiText? = null,
    val busy: Boolean = false,
) {
    override fun toString(): String = "AddPasswordFormState(busy=$busy)"
}

data class DisconnectGoogleState(
    val formError: UiText? = null,
    val busy: Boolean = false,
)

data class SecurityState(
    val turnOff: TurnOffFormState? = null,
    val changePassword: ChangePasswordFormState? = null,
    val addPassword: AddPasswordFormState? = null,
    val disconnectGoogle: DisconnectGoogleState? = null,
    val googleBusy: Boolean = false,
    val opening: Boolean = false,
    val newCodes: List<String>? = null,
    val acknowledged: Boolean = false,
    val busy: Boolean = false,
    val message: UiText? = null,
) {
    // [newCodes] are recovery codes.
    override fun toString(): String = "SecurityState(busy=$busy, acknowledged=$acknowledged)"
}

@HiltViewModel
class SecurityViewModel
    @Inject
    constructor(
        private val repository: AuthRepository,
        private val confirmation: ConfirmationCoordinator,
        private val google: GoogleCredentialClient = GoogleCredentialClient.Unavailable,
    ) : ViewModel() {
        var state by mutableStateOf(SecurityState())
            private set

        /** Reads `me` again; any failure is ignored and the shown `me` stays. */
        fun refresh(onMeUpdated: (Me) -> Unit) {
            viewModelScope.launch {
                try {
                    onMeUpdated(repository.getMe())
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    // The shown me stays.
                }
            }
        }

        fun openTurnOff() {
            state = state.copy(turnOff = TurnOffFormState())
        }

        fun dismissTurnOff() {
            if (state.turnOff?.busy == true) return
            state = state.copy(turnOff = null)
        }

        fun onTurnOffValueChange(value: String) {
            val form = state.turnOff ?: return
            state = state.copy(turnOff = form.copy(value = value, error = null, formError = null, showRecoveryHint = false))
        }

        fun toggleTurnOffRecovery() {
            val form = state.turnOff ?: return
            state =
                state.copy(
                    turnOff = form.copy(useRecovery = !form.useRecovery, value = "", error = null, formError = null, showRecoveryHint = false),
                )
        }

        /** Checks the code and turns two-step off; the code goes in the request itself. */
        fun submitTurnOff(onMeUpdated: (Me) -> Unit) {
            val form = state.turnOff ?: return
            if (form.busy) return
            val recovery = form.useRecovery
            val normal = if (recovery) TwoStepInput.recovery(form.value) else TwoStepInput.code(form.value)
            val valid = if (recovery) TwoStepInput.isRecovery(normal) else TwoStepInput.isCode(normal)
            if (!valid) {
                state =
                    state.copy(
                        turnOff =
                            form.copy(
                                error = if (recovery) R.string.twostep_recovery_invalid else R.string.twostep_code_invalid,
                                formError = null,
                                showRecoveryHint = false,
                            ),
                    )
                return
            }
            state = state.copy(turnOff = form.copy(busy = true, error = null, formError = null, showRecoveryHint = false))
            viewModelScope.launch {
                try {
                    repository.twoStepDisable(if (recovery) null else normal, if (recovery) normal else null)
                    state = state.copy(turnOff = null, message = UiText(R.string.twostep_off_done))
                    refresh(onMeUpdated)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    failTurnOff(e, recovery, onMeUpdated)
                } finally {
                    state.turnOff?.let { state = state.copy(turnOff = it.copy(busy = false)) }
                }
            }
        }

        private fun failTurnOff(
            e: Exception,
            recovery: Boolean,
            onMeUpdated: (Me) -> Unit,
        ) {
            val form = state.turnOff ?: return
            val error = (e as? ApiException)?.error ?: ApiError.Unknown
            val key = (error as? ApiError.Defined)?.key
            when (key) {
                "TWO_STEP_CODE_INVALID" -> {
                    state = state.copy(turnOff = form.copy(error = R.string.twostep_code_wrong, value = ""))
                }

                "RATE_LIMITED" -> {
                    state =
                        state.copy(
                            turnOff =
                                form.copy(
                                    formError = IdentityErrorMessages.forError(error, Operation.Mutation),
                                    showRecoveryHint = !recovery,
                                ),
                        )
                }

                "TWO_STEP_NOT_ENABLED" -> {
                    state = state.copy(turnOff = null)
                    refresh(onMeUpdated)
                }

                else -> {
                    state = state.copy(turnOff = form.copy(formError = IdentityErrorMessages.forError(error, Operation.Mutation)))
                }
            }
        }

        /** Create new codes: after a step-up if needed, the codes show in place of the section. */
        fun createNewCodes(onMeUpdated: (Me) -> Unit = {}) {
            if (state.busy) return
            state = state.copy(busy = true)
            viewModelScope.launch {
                try {
                    val codes = confirmation.withConfirmation { repository.regenerateRecoveryCodes() }
                    if (codes != null) {
                        state = state.copy(newCodes = codes, acknowledged = false)
                        refresh(onMeUpdated)
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    val error = (e as? ApiException)?.error ?: ApiError.Unknown
                    state = state.copy(message = IdentityErrorMessages.forError(error, Operation.Mutation))
                    if ((error as? ApiError.Defined)?.key == "TWO_STEP_NOT_ENABLED") refresh(onMeUpdated)
                } finally {
                    state = state.copy(busy = false)
                }
            }
        }

        fun onAcknowledgedChange(value: Boolean) {
            state = state.copy(acknowledged = value)
        }

        /** Done on the new codes: acknowledges them, then returns to the section. */
        fun finishNewCodes(onMeUpdated: (Me) -> Unit) {
            if (!state.acknowledged || state.busy) return
            state = state.copy(busy = true)
            viewModelScope.launch {
                try {
                    repository.acknowledgeRecoveryCodes()
                    state = state.copy(newCodes = null, acknowledged = false)
                    refresh(onMeUpdated)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    val error = (e as? ApiException)?.error ?: ApiError.Unknown
                    state = state.copy(message = IdentityErrorMessages.forError(error, Operation.Mutation))
                } finally {
                    state = state.copy(busy = false)
                }
            }
        }

        /** Back while the codes show: they stay unacknowledged, so the banner shows. */
        fun leaveNewCodes(onMeUpdated: (Me) -> Unit) {
            state = state.copy(newCodes = null, acknowledged = false)
            refresh(onMeUpdated)
        }

        /** J-17: a fresh `me`, the step-up if it lapsed, then the change-password sheet. */
        fun openChangePassword(onMeUpdated: (Me) -> Unit) {
            if (sheetShowing()) return
            state = state.copy(opening = true)
            viewModelScope.launch {
                try {
                    val me = repository.getMe()
                    onMeUpdated(me)
                    if (!me.hasPassword) return@launch
                    if (me.confirmedUntil == null) {
                        val factor = if (me.twoStepEnabled) ConfirmFactor.TwoStep else ConfirmFactor.Password
                        if (!confirmation.requestConfirmation(factor)) return@launch
                    }
                    state = state.copy(changePassword = ChangePasswordFormState())
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    val error = (e as? ApiException)?.error ?: ApiError.Unknown
                    state = state.copy(message = IdentityErrorMessages.forError(error, Operation.Read))
                } finally {
                    state = state.copy(opening = false)
                }
            }
        }

        val googleAvailable: Boolean get() = google.isAvailable

        /** A sheet or dialog is open, or one is opening. */
        private fun sheetShowing(): Boolean =
            state.opening || state.changePassword != null || state.addPassword != null || state.disconnectGoogle != null

        private fun readMessage(e: Exception): UiText =
            IdentityErrorMessages.forError((e as? ApiException)?.error ?: ApiError.Unknown, Operation.Read)

        /** J-18: a fresh `me`, the step-up (Google for a Google-only user), then the add-password sheet. */
        fun openAddPassword(onMeUpdated: (Me) -> Unit) {
            if (sheetShowing()) return
            state = state.copy(opening = true)
            viewModelScope.launch {
                try {
                    val me = repository.getMe()
                    onMeUpdated(me)
                    if (me.hasPassword) return@launch
                    if (me.confirmedUntil == null) {
                        val factor = if (me.twoStepEnabled) ConfirmFactor.TwoStep else ConfirmFactor.Google
                        if (!confirmation.requestConfirmation(factor)) return@launch
                    }
                    state = state.copy(addPassword = AddPasswordFormState())
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    state = state.copy(message = readMessage(e))
                } finally {
                    state = state.copy(opening = false)
                }
            }
        }

        fun dismissAddPassword() {
            if (state.addPassword?.busy == true) return
            state = state.copy(addPassword = null)
        }

        fun onAddPasswordChange(value: String) {
            val form = state.addPassword ?: return
            state = state.copy(addPassword = form.copy(password = value, error = null, formError = null))
        }

        fun submitAddPassword(onMeUpdated: (Me) -> Unit) {
            val form = state.addPassword ?: return
            if (form.busy) return
            val length = form.password.codePointCount(0, form.password.length)
            val tooShort = length < MIN_PASSWORD
            if (tooShort || length > MAX_PASSWORD) {
                state =
                    state.copy(
                        addPassword =
                            form.copy(
                                error = if (tooShort) R.string.password_too_short else R.string.password_too_long,
                                formError = null,
                            ),
                    )
                return
            }
            state = state.copy(addPassword = form.copy(busy = true, error = null, formError = null))
            viewModelScope.launch {
                try {
                    val sent = confirmation.withConfirmation { repository.addPassword(form.password) }
                    if (sent != null) {
                        state = state.copy(addPassword = null, message = UiText(R.string.password_added))
                        refresh(onMeUpdated)
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    failAddPassword(e, onMeUpdated)
                } finally {
                    state.addPassword?.let { state = state.copy(addPassword = it.copy(busy = false)) }
                }
            }
        }

        private fun failAddPassword(
            e: Exception,
            onMeUpdated: (Me) -> Unit,
        ) {
            val form = state.addPassword ?: return
            val error = (e as? ApiException)?.error ?: ApiError.Unknown
            val key = (error as? ApiError.Defined)?.key
            val tooWeak =
                if (key == "PASSWORD_TOO_WEAK") {
                    when ((error as ApiError.Defined).data?.get("reason")?.let { (it as? JsonPrimitive)?.content }) {
                        "too_short" -> R.string.password_too_short
                        "too_long" -> R.string.password_too_long
                        "common" -> R.string.password_common
                        "contains_email" -> R.string.password_contains_email
                        else -> null
                    }
                } else {
                    null
                }
            state =
                when {
                    tooWeak != null -> state.copy(addPassword = form.copy(error = tooWeak))
                    key == "PASSWORD_ALREADY_SET" -> {
                        refresh(onMeUpdated)
                        state.copy(addPassword = null)
                    }
                    else -> state.copy(addPassword = form.copy(formError = IdentityErrorMessages.forError(error, Operation.Mutation)))
                }
        }

        /** J-19: the link nonce (step-up first), then the Google sheet, then the link. */
        fun connectGoogle(
            activity: Activity,
            onMeUpdated: (Me) -> Unit,
        ) {
            if (state.googleBusy || sheetShowing() || !googleAvailable) return
            state = state.copy(googleBusy = true)
            viewModelScope.launch {
                try {
                    val nonce = confirmation.withConfirmation { repository.googleNonce(GoogleIntent.Link) } ?: return@launch
                    when (val result = google.signIn(activity, nonce, false)) {
                        is GoogleCredentialResult.Token ->
                            when (repository.meGoogleAndroid(result.idToken)) {
                                MeGoogleOutcome.Linked -> {
                                    state = state.copy(message = UiText(R.string.google_connected))
                                    refresh(onMeUpdated)
                                }

                                is MeGoogleOutcome.Confirmed -> refresh(onMeUpdated)
                            }

                        GoogleCredentialResult.Cancelled -> state = state.copy(message = UiText(R.string.google_cancelled))

                        GoogleCredentialResult.NoAccount, GoogleCredentialResult.Failed ->
                            state = state.copy(message = UiText(R.string.error_google_signin_failed))
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    val error = (e as? ApiException)?.error ?: ApiError.Unknown
                    state = state.copy(message = IdentityErrorMessages.forError(error, Operation.Mutation))
                } finally {
                    state = state.copy(googleBusy = false)
                }
            }
        }

        /** J-20: a fresh `me`, the step-up, then the confirmation dialog. */
        fun openDisconnectGoogle(onMeUpdated: (Me) -> Unit) {
            if (sheetShowing()) return
            state = state.copy(opening = true)
            viewModelScope.launch {
                try {
                    val me = repository.getMe()
                    onMeUpdated(me)
                    if (me.googleEmail == null || !me.hasPassword) return@launch
                    if (me.confirmedUntil == null) {
                        val factor = if (me.twoStepEnabled) ConfirmFactor.TwoStep else ConfirmFactor.Password
                        if (!confirmation.requestConfirmation(factor)) return@launch
                    }
                    state = state.copy(disconnectGoogle = DisconnectGoogleState())
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    state = state.copy(message = readMessage(e))
                } finally {
                    state = state.copy(opening = false)
                }
            }
        }

        fun dismissDisconnectGoogle() {
            if (state.disconnectGoogle?.busy == true) return
            state = state.copy(disconnectGoogle = null)
        }

        fun confirmDisconnectGoogle(onMeUpdated: (Me) -> Unit) {
            val form = state.disconnectGoogle ?: return
            if (form.busy) return
            state = state.copy(disconnectGoogle = form.copy(busy = true, formError = null))
            viewModelScope.launch {
                try {
                    val sent = confirmation.withConfirmation { repository.disconnectGoogle() }
                    if (sent != null) {
                        state = state.copy(disconnectGoogle = null, message = UiText(R.string.google_disconnected))
                        refresh(onMeUpdated)
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    val error = (e as? ApiException)?.error ?: ApiError.Unknown
                    val key = (error as? ApiError.Defined)?.key
                    if (key == "NOT_FOUND" || key == "PASSWORD_REQUIRED") {
                        state = state.copy(disconnectGoogle = null)
                        refresh(onMeUpdated)
                    } else {
                        state.disconnectGoogle?.let {
                            state = state.copy(disconnectGoogle = it.copy(formError = IdentityErrorMessages.forError(error, Operation.Mutation)))
                        }
                    }
                } finally {
                    state.disconnectGoogle?.let { state = state.copy(disconnectGoogle = it.copy(busy = false)) }
                }
            }
        }

        fun dismissChangePassword() {
            if (state.changePassword?.busy == true) return
            state = state.copy(changePassword = null)
        }

        fun onNewPasswordChange(value: String) {
            val form = state.changePassword ?: return
            state = state.copy(changePassword = form.copy(password = value, error = null, formError = null))
        }

        fun onSignOutOthersChange(value: Boolean) {
            val form = state.changePassword ?: return
            state = state.copy(changePassword = form.copy(signOutOthers = value))
        }

        fun submitChangePassword(onMeUpdated: (Me) -> Unit) {
            val form = state.changePassword ?: return
            if (form.busy) return
            val length = form.password.codePointCount(0, form.password.length)
            val tooShort = length < MIN_PASSWORD
            if (tooShort || length > MAX_PASSWORD) {
                state =
                    state.copy(
                        changePassword =
                            form.copy(
                                error = if (tooShort) R.string.password_too_short else R.string.password_too_long,
                                formError = null,
                            ),
                    )
                return
            }
            state = state.copy(changePassword = form.copy(busy = true, error = null, formError = null))
            viewModelScope.launch {
                try {
                    // A step-up that lapsed while typing opens its sheet; then this runs again as typed.
                    val sent = confirmation.withConfirmation { repository.changePassword(form.password, form.signOutOthers) }
                    if (sent != null) {
                        val text = if (form.signOutOthers) R.string.password_changed_others else R.string.password_changed
                        state = state.copy(changePassword = null, message = UiText(text))
                        refresh(onMeUpdated)
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    failChangePassword(e, onMeUpdated)
                } finally {
                    state.changePassword?.let { state = state.copy(changePassword = it.copy(busy = false)) }
                }
            }
        }

        private fun failChangePassword(
            e: Exception,
            onMeUpdated: (Me) -> Unit,
        ) {
            val form = state.changePassword ?: return
            val error = (e as? ApiException)?.error ?: ApiError.Unknown
            val key = (error as? ApiError.Defined)?.key
            val tooWeak =
                if (key == "PASSWORD_TOO_WEAK") {
                    when ((error as ApiError.Defined).data?.get("reason")?.let { (it as? JsonPrimitive)?.content }) {
                        "too_short" -> R.string.password_too_short
                        "too_long" -> R.string.password_too_long
                        "common" -> R.string.password_common
                        "contains_email" -> R.string.password_contains_email
                        else -> null
                    }
                } else {
                    null
                }
            state =
                when {
                    tooWeak != null -> state.copy(changePassword = form.copy(error = tooWeak))
                    key == "PASSWORD_REUSED" -> state.copy(changePassword = form.copy(error = R.string.password_reused))
                    key == "PASSWORD_REQUIRED" -> {
                        refresh(onMeUpdated)
                        state.copy(changePassword = null)
                    }
                    else -> state.copy(changePassword = form.copy(formError = IdentityErrorMessages.forError(error, Operation.Mutation)))
                }
        }

        /** After an authenticator replacement: the confirmation shows here. */
        fun showReplaced() {
            state = state.copy(message = UiText(R.string.twostep_replaced))
        }

        fun messageShown() {
            state = state.copy(message = null)
        }
    }
