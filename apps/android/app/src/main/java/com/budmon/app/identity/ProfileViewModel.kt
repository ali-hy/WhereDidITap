// F-213: the profile and preferences form (S-7).
package com.budmon.app.identity

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.budmon.app.R
import com.budmon.app.core.error.Operation
import com.budmon.app.core.error.UiText
import com.budmon.app.core.network.ApiError
import com.budmon.app.ui.theme.ThemeSetting
import dagger.hilt.android.lifecycle.HiltViewModel
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import javax.inject.Inject

private const val MAX_NAME = 80

/** The characters ECMAScript's `String.prototype.trim` removes (A-145). */
private fun isNameTrimChar(c: Char): Boolean =
    c in '\u0009'..'\u000D' ||
        c == '\u0020' ||
        c == '\u00A0' ||
        c == '\u1680' ||
        c in '\u2000'..'\u200A' ||
        c == '\u2028' ||
        c == '\u2029' ||
        c == '\u202F' ||
        c == '\u205F' ||
        c == '\u3000' ||
        c == '\uFEFF'

/** A display name trimmed as the server and the web do (not Kotlin's `trim()`). */
internal fun trimDisplayName(name: String): String = name.trim { isNameTrimChar(it) }

/** The message for a display name that can't be saved, or null. */
internal fun displayNameError(name: String): Int? {
    val trimmed = trimDisplayName(name)
    return when {
        trimmed.isEmpty() -> R.string.profile_name_required
        trimmed.codePoints().anyMatch { Character.getType(it) == Character.CONTROL.toInt() } ->
            R.string.profile_name_invalid_characters
        trimmed.codePointCount(0, trimmed.length) > MAX_NAME -> R.string.profile_name_too_long
        else -> null
    }
}

@HiltViewModel
class ProfileViewModel
@Inject
constructor(
    private val repository: AuthRepository,
) : ViewModel() {
    /** The saved values the form compares with; null until [start]. */
    var baseline by mutableStateOf<Me?>(null)
        private set

    var options by mutableStateOf<SignUpOptions?>(null)
        private set
    var optionsLoading by mutableStateOf(false)
        private set
    var optionsError by mutableStateOf<UiText?>(null)
        private set

    var name by mutableStateOf("")
    var currency by mutableStateOf("")
    var timeZone by mutableStateOf("")
    var language by mutableStateOf("")
    var theme by mutableStateOf(ThemeSetting.SYSTEM)

    var nameError by mutableStateOf<FieldError>(null)
        private set
    var currencyError by mutableStateOf<FieldError>(null)
        private set
    var timeZoneError by mutableStateOf<FieldError>(null)
        private set

    /** A failure that has no field. */
    var formError by mutableStateOf<UiText?>(null)
        private set
    var busy by mutableStateOf(false)
        private set

    /** The new currency code while the confirmation dialog shows. */
    var currencyConfirm by mutableStateOf<String?>(null)
        private set

    /** A one-shot snackbar message; the route calls [messageShown] after showing it. */
    var message by mutableStateOf<UiText?>(null)
        private set

    val hasChanges: Boolean
        get() = patch().let { it != ProfilePatch() }

    /** The chosen zone while it differs from the saved one. */
    val zoneHint: String?
        get() = timeZone.takeIf { baseline != null && it != baseline?.timeZone }

    /** The changed fields only (the name trimmed). */
    private fun patch(): ProfilePatch {
        val saved = baseline ?: return ProfilePatch()
        val trimmed = trimDisplayName(name)
        return ProfilePatch(
            displayName = trimmed.takeIf { it != saved.displayName },
            locale = language.takeIf { it != saved.locale },
            timeZone = timeZone.takeIf { it != saved.timeZone },
            baseCurrency = currency.takeIf { it != saved.baseCurrency },
            theme = theme.takeIf { it != saved.theme },
        )
    }

    private fun fill(me: Me) {
        baseline = me
        name = me.displayName
        currency = me.baseCurrency
        timeZone = me.timeZone
        language = me.locale
        theme = me.theme
    }

    /** Fills the form once and loads the pickers' options; later calls change nothing. */
    fun start(me: Me) {
        if (baseline != null) return
        fill(me)
        loadOptions()
    }

    fun retryOptions() {
        if (optionsLoading || options != null) return
        optionsError = null
        loadOptions()
    }

    private fun loadOptions() {
        optionsLoading = true
        viewModelScope.launch {
            try {
                options = repository.signUpOptions()
            } catch (e: ApiException) {
                optionsError = IdentityErrorMessages.forError(e.error, Operation.Read)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                optionsError = IdentityErrorMessages.forError(ApiError.Unknown, Operation.Read)
            } finally {
                optionsLoading = false
            }
        }
    }

    fun save(onMeUpdated: (Me) -> Unit) {
        if (busy || baseline == null || options == null || currencyConfirm != null) return
        formError = null
        nameError = displayNameError(name)
        currencyError = null
        timeZoneError = null
        if (nameError != null) return
        val body = patch()
        if (body == ProfilePatch()) return
        if (body.baseCurrency != null) {
            currencyConfirm = body.baseCurrency
            return
        }
        send(body, onMeUpdated)
    }

    fun confirmCurrency(onMeUpdated: (Me) -> Unit) {
        if (currencyConfirm == null || busy) return
        currencyConfirm = null
        send(patch(), onMeUpdated)
    }

    fun dismissCurrencyConfirm() {
        currencyConfirm = null
    }

    fun messageShown() {
        message = null
    }

    private fun send(
        body: ProfilePatch,
        onMeUpdated: (Me) -> Unit,
    ) {
        busy = true
        viewModelScope.launch {
            try {
                val me = repository.updateProfile(body)
                fill(me)
                nameError = null
                currencyError = null
                timeZoneError = null
                message = UiText(R.string.profile_saved)
                onMeUpdated(me)
            } catch (e: ApiException) {
                fail(e.error)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                formError = IdentityErrorMessages.forError(ApiError.Unknown, Operation.Mutation)
            } finally {
                busy = false
            }
        }
    }

    private fun fail(error: ApiError) {
        if (error is ApiError.Defined && error.key == "VALIDATION_FAILED") {
            var mapped = false
            var unmapped = false
            val issues = error.data?.get("issues") as? JsonArray
            for (issue in issues.orEmpty()) {
                val fields = issue as? JsonObject
                val path = (fields?.get("path") as? JsonArray)?.firstOrNull() as? JsonPrimitive
                val code = (fields?.get("code") as? JsonPrimitive)?.content
                when (path?.content) {
                    "displayName" ->
                        nameError =
                            when (code) {
                                "too_small" -> R.string.profile_name_required
                                "too_big" -> R.string.profile_name_too_long
                                "invalid_format" -> R.string.profile_name_invalid_characters
                                else -> R.string.error_validation_form
                            }

                    "baseCurrency" -> currencyError = R.string.profile_currency_required
                    "timeZone" -> timeZoneError = R.string.profile_time_zone_required
                    else -> {
                        unmapped = true
                        continue
                    }
                }
                mapped = true
            }
            if (mapped && !unmapped) return
        }
        formError = IdentityErrorMessages.forError(error, Operation.Mutation)
    }
}
