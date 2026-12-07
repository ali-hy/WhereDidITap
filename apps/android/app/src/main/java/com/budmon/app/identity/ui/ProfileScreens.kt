// F-213: the profile and preferences screen, its currency dialog and its route (S-7).
package com.budmon.app.identity.ui

import androidx.annotation.StringRes
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.budmon.app.R
import com.budmon.app.core.error.UiText
import com.budmon.app.identity.Me
import com.budmon.app.identity.ProfileViewModel
import com.budmon.app.identity.SignUpOptions
import com.budmon.app.ui.components.AppButton
import com.budmon.app.ui.components.AppTextField
import com.budmon.app.ui.theme.ThemeSetting
import java.time.ZoneId
import java.util.Locale

/** What the profile form shows. */
data class ProfileFormState(
    val name: String,
    val email: String,
    val currency: String,
    val timeZone: String,
    val language: String,
    val theme: ThemeSetting,
    @StringRes val nameError: Int? = null,
    @StringRes val currencyError: Int? = null,
    @StringRes val timeZoneError: Int? = null,
    val zoneHint: String? = null,
    val formError: UiText? = null,
    val busy: Boolean = false,
    val canSave: Boolean = false,
)

private fun ownName(tag: String): String = Locale.forLanguageTag(tag).let { it.getDisplayName(it) }

/** The profile page, in HLD S-9's order. */
@Composable
fun ProfileScreen(
    form: ProfileFormState,
    options: SignUpOptions,
    onNameChange: (String) -> Unit,
    onCurrencyChange: (String) -> Unit,
    onTimeZoneChange: (String) -> Unit,
    onLanguageChange: (String) -> Unit,
    onThemeChange: (ThemeSetting) -> Unit,
    onSave: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val locale = Locale.getDefault()
    val zones = remember { ZoneId.getAvailableZoneIds().sorted() }
    val languages = if (form.language in options.locales) options.locales else options.locales + form.language
    Page(modifier) {
        Heading(stringResource(R.string.settings_profile))
        AppTextField(
            value = form.name,
            onValueChange = onNameChange,
            label = stringResource(R.string.setup_name),
            error = form.nameError?.let { stringResource(it) },
        )
        Column {
            Text(stringResource(R.string.signin_email), style = MaterialTheme.typography.labelLarge)
            Text(isolated(form.email))
            Text(
                stringResource(R.string.profile_email_note),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        PickerField(
            label = stringResource(R.string.setup_currency),
            hint = null,
            options =
            options.currencies.map { code ->
                code to "$code – ${runCatching { java.util.Currency.getInstance(code).getDisplayName(locale) }.getOrDefault(code)}"
            },
            selected = form.currency,
            error = form.currencyError?.let { stringResource(it) },
            onSelect = onCurrencyChange,
        )
        PickerField(
            label = stringResource(R.string.setup_time_zone),
            hint = form.zoneHint?.let { stringResource(R.string.profile_time_zone_hint, isolated(it)) },
            options = zones.map { it to it },
            selected = form.timeZone,
            error = form.timeZoneError?.let { stringResource(it) },
            onSelect = onTimeZoneChange,
        )
        PickerField(
            label = stringResource(R.string.setup_language),
            hint = null,
            options = languages.map { it to ownName(it) },
            selected = form.language,
            error = null,
            onSelect = onLanguageChange,
        )
        Text(stringResource(R.string.profile_theme_label), style = MaterialTheme.typography.labelLarge)
        Column(Modifier.selectableGroup()) {
            listOf(
                ThemeSetting.SYSTEM to R.string.profile_theme_system,
                ThemeSetting.LIGHT to R.string.profile_theme_light,
                ThemeSetting.DARK to R.string.profile_theme_dark,
            ).forEach { (setting, label) ->
                Row(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp)
                        .selectable(selected = form.theme == setting, role = Role.RadioButton, onClick = { onThemeChange(setting) }),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    RadioButton(selected = form.theme == setting, onClick = null)
                    Text(stringResource(label), modifier = Modifier.padding(start = 12.dp))
                }
            }
        }
        Text(
            stringResource(R.string.profile_theme_hint),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        form.formError?.let {
            Text(
                uiString(it),
                color = MaterialTheme.colorScheme.error,
                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
            )
        }
        AppButton(
            stringResource(R.string.profile_save),
            onSave,
            Modifier.fillMaxWidth(),
            enabled = form.canSave,
            busy = form.busy,
        )
    }
}

/** Asks before the base currency changes. */
@Composable
fun CurrencyConfirmDialog(
    code: String,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        text = { Text(stringResource(R.string.profile_currency_confirm, code)) },
        confirmButton = { TextButton(onClick = onConfirm) { Text(stringResource(R.string.profile_currency_change)) } },
        dismissButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.confirm_cancel)) } },
    )
}

/** The profile page with its view model: loading and retry for the options, the snackbar and the dialog. */
@Composable
fun ProfileRoute(
    me: Me,
    viewModel: ProfileViewModel,
    onMeUpdated: (Me) -> Unit,
) {
    LaunchedEffect(Unit) { viewModel.start(me) }
    val snackbar = remember { SnackbarHostState() }
    val message = viewModel.message
    val shown = message?.let { uiString(it) }
    LaunchedEffect(message) {
        if (shown != null) {
            snackbar.showSnackbar(shown)
            viewModel.messageShown()
        }
    }
    Scaffold(snackbarHost = { SnackbarHost(snackbar) }) { padding ->
        val options = viewModel.options
        val optionsError = viewModel.optionsError
        Column(Modifier.fillMaxSize().padding(padding)) {
            when {
                options != null -> {
                    ProfileScreen(
                        form =
                        ProfileFormState(
                            name = viewModel.name,
                            email = me.email,
                            currency = viewModel.currency,
                            timeZone = viewModel.timeZone,
                            language = viewModel.language,
                            theme = viewModel.theme,
                            nameError = viewModel.nameError,
                            currencyError = viewModel.currencyError,
                            timeZoneError = viewModel.timeZoneError,
                            zoneHint = viewModel.zoneHint,
                            formError = viewModel.formError,
                            busy = viewModel.busy,
                            canSave = viewModel.hasChanges,
                        ),
                        options = options,
                        onNameChange = { viewModel.name = it },
                        onCurrencyChange = { viewModel.currency = it },
                        onTimeZoneChange = { viewModel.timeZone = it },
                        onLanguageChange = { viewModel.language = it },
                        onThemeChange = { viewModel.theme = it },
                        onSave = { viewModel.save(onMeUpdated) },
                    )
                }

                optionsError != null -> {
                    Column(
                        Modifier.padding(horizontal = 16.dp, vertical = 24.dp),
                        verticalArrangement = Arrangement.spacedBy(16.dp),
                    ) {
                        Heading(stringResource(R.string.settings_profile))
                        Text(
                            uiString(optionsError),
                            color = MaterialTheme.colorScheme.error,
                            modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                        )
                        AppButton(
                            stringResource(R.string.error_fallback_retry),
                            viewModel::retryOptions,
                            Modifier.fillMaxWidth(),
                            busy = viewModel.optionsLoading,
                        )
                    }
                }

                else -> {
                    Column(
                        Modifier.padding(horizontal = 16.dp, vertical = 24.dp),
                        verticalArrangement = Arrangement.spacedBy(16.dp),
                    ) {
                        Heading(stringResource(R.string.settings_profile))
                        CircularProgressIndicator()
                    }
                }
            }
        }
    }
    viewModel.currencyConfirm?.let { code ->
        CurrencyConfirmDialog(
            code = code,
            onConfirm = { viewModel.confirmCurrency(onMeUpdated) },
            onDismiss = viewModel::dismissCurrencyConfirm,
        )
    }
}
