// F-213's S-7 screens (identity LLD §8.2's S-7 block, A-137, A-140 to A-144; HLD S-9):
// ProfileScreen, CurrencyConfirmDialog, ProfileRoute, and HomeFirstRunScreen's account menu.
// TP-7.37 rows (a) to (g), plus TP-7.37x.
// Setup per TP-7.37: Robolectric, a Compose rule, AppTheme; screens with fake lambdas; the route with
// a MockK AuthRepository and the real ProfileViewModel. Texts are compared as the user reads them:
// the English strings, with bidi isolation and marks removed (BidiFormatter, A-142).
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
package com.budmon.app.identity.ui

import android.content.Context
import androidx.activity.ComponentActivity
import androidx.compose.runtime.Composable
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isHeading
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.budmon.app.R
import com.budmon.app.core.error.Operation
import com.budmon.app.core.error.UiText
import com.budmon.app.core.network.ApiError
import com.budmon.app.identity.ApiException
import com.budmon.app.identity.AuthRepository
import com.budmon.app.identity.IdentityErrorMessages
import com.budmon.app.identity.ME
import com.budmon.app.identity.Me
import com.budmon.app.identity.ProfilePatch
import com.budmon.app.identity.ProfileViewModel
import com.budmon.app.identity.SignUpOptions
import com.budmon.app.ui.theme.AppTheme
import com.budmon.app.ui.theme.ThemeSetting
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import java.util.Locale

private val OPTIONS = SignUpOptions(listOf("EGP", "EUR", "USD"), listOf("en", "en-XA"))

/** Bidi controls BidiFormatter may add: LRM, RLM, embeddings, overrides and isolates. */
private val BIDI_MARKS = Regex("[‎‏‪-‮⁦-⁩]")

private fun stripBidi(text: String) = BIDI_MARKS.replace(text, "")

/** A node whose text (Text or EditableText), without bidi marks, equals [expected]. */
private fun hasPlainText(expected: String) = SemanticsMatcher("text without bidi marks is \"$expected\"") { node ->
    val texts = node.config.getOrElse(SemanticsProperties.Text) { emptyList() }.map { it.text } +
        listOfNotNull(node.config.getOrElseNullable(SemanticsProperties.EditableText) { null }?.text)
    texts.any { stripBidi(it) == expected }
}

private val isRadio = SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.RadioButton)

private val isIndeterminateProgress =
    SemanticsMatcher.expectValue(SemanticsProperties.ProgressBarRangeInfo, ProgressBarRangeInfo.Indeterminate)

// A tall screen, so the whole page is laid out at once and positions compare without scrolling.
@RunWith(AndroidJUnit4::class)
@Config(qualifiers = "w411dp-h2400dp")
class ProfileScreensTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val context: Context = ApplicationProvider.getApplicationContext()

    private fun resolve(text: UiText): String =
        if (text.quantity != null) {
            context.resources.getQuantityString(text.resId, text.quantity!!, *text.args.toTypedArray())
        } else {
            context.getString(text.resId, *text.args.toTypedArray())
        }

    private class Counter {
        var calls = 0
        val call: () -> Unit = { calls += 1 }
    }

    private fun show(content: @Composable () -> Unit) {
        compose.setContent { AppTheme(ThemeSetting.LIGHT) { content() } }
    }

    /** Scrolls the node into view when the screen scrolls (the LLD doesn't say whether it does). */
    private fun SemanticsNodeInteraction.inView(): SemanticsNodeInteraction {
        var parent = fetchSemanticsNode().parent
        while (parent != null) {
            if (parent.config.contains(SemanticsActions.ScrollBy)) return performScrollTo()
            parent = parent.parent
        }
        return this
    }

    /** The node's top in the root. */
    private fun SemanticsNodeInteraction.top(): Float = fetchSemanticsNode().boundsInRoot.top

    private fun node(matcher: SemanticsMatcher): SemanticsNodeInteraction = compose.onNode(matcher, useUnmergedTree = false).inView()

    private fun plain(text: String) = node(hasPlainText(text))

    /** The field labelled [label] (AppTextField's content description). */
    private fun field(label: String) = node(hasContentDescription(label, substring = false))

    private fun radio(label: String) = node(isRadio and hasText(label))

    private fun saveButton() = node(hasText("Save changes") and hasClickAction())

    /** ProfileScreen's form with ME's values. */
    private fun form(
        language: String = ME.locale,
        zoneHint: String? = null,
        canSave: Boolean = false,
    ) = ProfileFormState(
        name = ME.displayName,
        email = ME.email,
        currency = ME.baseCurrency,
        timeZone = ME.timeZone,
        language = language,
        theme = ThemeSetting.SYSTEM,
        zoneHint = zoneHint,
        canSave = canSave,
    )

    /** Every lambda ProfileScreen takes, recording its calls. */
    private class Calls {
        val names = mutableListOf<String>()
        val currencies = mutableListOf<String>()
        val zones = mutableListOf<String>()
        val languages = mutableListOf<String>()
        val themes = mutableListOf<ThemeSetting>()
        val save = Counter()
    }

    private fun showScreen(form: ProfileFormState, options: SignUpOptions = OPTIONS, calls: Calls = Calls()) = show {
        ProfileScreen(
            form = form,
            options = options,
            onNameChange = { calls.names += it },
            onCurrencyChange = { calls.currencies += it },
            onTimeZoneChange = { calls.zones += it },
            onLanguageChange = { calls.languages += it },
            onThemeChange = { calls.themes += it },
            onSave = calls.save.call,
        )
    }

    // ==== TP-7.37 (a): the page ====

    @Test
    fun `TP-7_37 (a) ProfileScreen with ME's values - heading, labels, read-only email and note, Appearance with System selected, Save changes disabled`() {
        showScreen(form())

        node(isHeading() and hasText("Profile & preferences")).assertIsDisplayed()
        node(hasSetTextAction() and hasContentDescription("Your name", substring = false) and hasText(ME.displayName))
            .assertIsDisplayed()
        field("Base currency").assertIsDisplayed()
        field("Time zone").assertIsDisplayed()
        field("Language").assertIsDisplayed()

        plain("Email").assertIsDisplayed()
        plain(ME.email).assertIsDisplayed()
        plain("Contact the administrator to change your email.").assertIsDisplayed()
        compose.onAllNodes(hasSetTextAction() and hasText(ME.email, substring = true)).assertCountEquals(0)
        compose.onAllNodes(hasContentDescription("Email", substring = false)).assertCountEquals(0)

        plain("Appearance").assertIsDisplayed()
        compose.onAllNodes(isRadio).assertCountEquals(3)
        radio("System").assertIsSelected()
        radio("Light").assertIsNotSelected()
        radio("Dark").assertIsNotSelected()
        plain("System follows your device's setting.").assertIsDisplayed()

        saveButton().assertIsNotEnabled()
    }

    @Test
    fun `TP-7_37x the sections follow HLD S-9's order - name, email, currency, time zone, language, Appearance, Save changes`() {
        showScreen(form())

        val tops = listOf(
            field("Your name"),
            plain(ME.email),
            field("Base currency"),
            field("Time zone"),
            field("Language"),
            plain("Appearance"),
            saveButton(),
        ).map { it.top() }

        assertEquals("top to bottom", tops.sorted(), tops)
        assertEquals("one row each", tops.size, tops.toSet().size)
    }

    @Test
    fun `TP-7_37x canSave true - Save changes enabled and calls onSave once`() {
        val calls = Calls()
        showScreen(form(canSave = true), calls = calls)

        saveButton().assertIsEnabled().performClick()

        assertEquals(1, calls.save.calls)
    }

    @Test
    fun `TP-7_37x typing in the name field calls onNameChange with the new text`() {
        val calls = Calls()
        showScreen(form(), calls = calls)

        field("Your name").performTextReplacement("Mona Adel")

        assertEquals("Mona Adel", calls.names.last())
    }

    // ==== TP-7.37 (b): the zone hint (A-142) ====

    @Test
    fun `TP-7_37 (b) zoneHint Asia-Dubai - the hint under Time zone names the zone ID`() {
        showScreen(form(zoneHint = "Asia/Dubai"))

        val hint = plain("Dates of existing transactions won't change. 'Today' will follow Asia/Dubai.").assertIsDisplayed()

        assertTrue("below Time zone", hint.top() > field("Time zone").top())
        assertTrue("above Language", hint.top() < field("Language").top())
    }

    @Test
    fun `TP-7_37x no zoneHint - no hint`() {
        showScreen(form(zoneHint = null))

        compose.onAllNodes(hasText("'Today' will follow", substring = true)).assertCountEquals(0)
    }

    // ==== TP-7.37 (c): the language list (A-143) ====

    @Test
    fun `TP-7_37 (c) language fr not in options - the field shows French's own name`() {
        val french = Locale.forLanguageTag("fr").getDisplayName(Locale.forLanguageTag("fr"))
        showScreen(form(language = "fr"), options = SignUpOptions(listOf("EGP"), listOf("en")))

        node(hasContentDescription("Language", substring = false) and hasText(french)).assertIsDisplayed()
    }

    @Test
    fun `TP-7_37x language en in options - the field shows English's own name`() {
        val english = Locale.forLanguageTag("en").getDisplayName(Locale.forLanguageTag("en"))
        showScreen(form(language = "en"))

        node(hasContentDescription("Language", substring = false) and hasText(english)).assertIsDisplayed()
    }

    // ==== TP-7.37 (d): Appearance ====

    @Test
    fun `TP-7_37 (d) tap Light - onThemeChange(LIGHT) once, nothing else`() {
        val calls = Calls()
        showScreen(form(), calls = calls)

        radio("Light").performClick()

        assertEquals(listOf(ThemeSetting.LIGHT), calls.themes)
        assertEquals(0, calls.save.calls)
        assertTrue(calls.names.isEmpty() && calls.currencies.isEmpty() && calls.zones.isEmpty() && calls.languages.isEmpty())
    }

    // ==== TP-7.37 (e): the currency dialog (A-141) ====

    @Test
    fun `TP-7_37 (e) CurrencyConfirmDialog(EUR) - the text, Change currency calls onConfirm, Cancel calls onDismiss`() {
        val confirm = Counter()
        val dismiss = Counter()
        show { CurrencyConfirmDialog("EUR", onConfirm = confirm.call, onDismiss = dismiss.call) }

        compose.onNode(
            hasPlainText("Change base currency to EUR? Totals and budgets will be shown in EUR. Your accounts keep their own currencies."),
        ).assertIsDisplayed()
        compose.onNode(hasText("Change currency") and hasClickAction()).assertIsDisplayed().performClick()

        assertEquals(1, confirm.calls)
        assertEquals(0, dismiss.calls)

        compose.onNode(hasText("Cancel") and hasClickAction()).performClick()

        assertEquals(1, confirm.calls)
        assertEquals(1, dismiss.calls)
    }

    @Test
    fun `TP-7_37x the dialog has exactly two buttons, Change currency and Cancel`() {
        show { CurrencyConfirmDialog("EUR", onConfirm = {}, onDismiss = {}) }

        compose.onAllNodes(hasClickAction() and hasText("Change currency")).assertCountEquals(1)
        compose.onAllNodes(hasClickAction() and hasText("Cancel")).assertCountEquals(1)
        compose.onAllNodes(hasClickAction() and SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Button))
            .assertCountEquals(2)
    }

    // ==== TP-7.37 (f): ProfileRoute ====

    private val repository = mockk<AuthRepository> {
        coEvery { signUpOptions() } returns OPTIONS
        coEvery { updateProfile(any()) } answers { ME.copy(displayName = firstArg<ProfilePatch>().displayName ?: ME.displayName) }
    }

    /** Every me the route passed to onMeUpdated. */
    private val updates = mutableListOf<Me>()

    private fun showRoute(): ProfileViewModel {
        val vm = ProfileViewModel(repository)
        show { ProfileRoute(me = ME, viewModel = vm, onMeUpdated = { updates += it }) }
        compose.waitForIdle()
        return vm
    }

    @Test
    fun `TP-7_37 (f) ProfileRoute with signUpOptions failing with Network once - the Network read text and Try again, then the form`() {
        coEvery { repository.signUpOptions() } throws ApiException(ApiError.Network) andThen OPTIONS
        showRoute()

        node(isHeading() and hasText("Profile & preferences")).assertIsDisplayed()
        plain(resolve(IdentityErrorMessages.forError(ApiError.Network, Operation.Read))).assertIsDisplayed()
        compose.onAllNodes(hasContentDescription("Your name", substring = false)).assertCountEquals(0)

        node(hasText("Try again") and hasClickAction()).performClick()
        compose.waitForIdle()

        field("Your name").assertIsDisplayed()
        compose.onAllNodes(hasText("Try again")).assertCountEquals(0)
        coVerify(exactly = 2) { repository.signUpOptions() }
    }

    @Test
    fun `TP-7_37x ProfileRoute while the options load - the heading and a progress indicator, no form`() {
        coEvery { repository.signUpOptions() } coAnswers { kotlinx.coroutines.awaitCancellation() }
        showRoute()

        node(isHeading() and hasText("Profile & preferences")).assertIsDisplayed()
        compose.onAllNodes(isIndeterminateProgress).assertCountEquals(1)
        compose.onAllNodes(hasContentDescription("Your name", substring = false)).assertCountEquals(0)
    }

    @Test
    fun `TP-7_37x ProfileRoute - the form from me, a name change then Save changes sends it, shows Saved and hands the answer on`() {
        val vm = showRoute()
        saveButton().assertIsNotEnabled()

        field("Your name").performTextReplacement("Mona Adel")
        saveButton().assertIsEnabled().performClick()
        compose.waitForIdle()

        coVerify(exactly = 1) { repository.updateProfile(ProfilePatch(displayName = "Mona Adel")) }
        compose.onNodeWithText("Saved.").assertIsDisplayed()
        assertEquals(listOf(ME.copy(displayName = "Mona Adel")), updates)
        saveButton().assertIsNotEnabled()
        assertEquals(ME.copy(displayName = "Mona Adel"), vm.baseline)
    }

    // ==== TP-7.37 (g): the way in until Settings exists (A-144) ====

    @Test
    fun `TP-7_37 (g) HomeFirstRunScreen's account menu - Profile & preferences, Sign-in & security, Sign out in that order, the first calls onProfile`() {
        val profile = Counter()
        val security = Counter()
        val signOut = Counter()
        show {
            HomeFirstRunScreen(me = ME, onSignOut = signOut.call, onSecurity = security.call, onProfile = profile.call)
        }

        compose.onNodeWithText("Profile & preferences").assertDoesNotExist()
        compose.onNodeWithContentDescription(context.getString(R.string.menu_account)).assertIsDisplayed().performClick()
        val tops = listOf("Profile & preferences", "Sign-in & security", "Sign out").map {
            compose.onNodeWithText(it).assertIsDisplayed().fetchSemanticsNode().boundsInRoot.top
        }
        assertEquals("menu order", tops.sorted(), tops)
        assertTrue("distinct rows", tops.toSet().size == 3)

        compose.onNodeWithText("Profile & preferences").performClick()

        assertEquals(1, profile.calls)
        assertEquals(0, security.calls)
        assertEquals(0, signOut.calls)
    }

    @Test
    fun `TP-7_37x the S-7 strings read as approved (A-141 and A-144 confirmed by the owner)`() {
        assertEquals("Change currency", context.getString(R.string.profile_currency_change))
        assertEquals("Profile & preferences", context.getString(R.string.menu_profile))
        assertEquals("Profile & preferences", context.getString(R.string.settings_profile))
        assertEquals("Save changes", context.getString(R.string.profile_save))
        assertEquals("Saved.", context.getString(R.string.profile_saved))
        assertEquals(
            "Change base currency to EUR? Totals and budgets will be shown in EUR. Your accounts keep their own currencies.",
            context.getString(R.string.profile_currency_confirm, "EUR"),
        )
        assertEquals(
            "Dates of existing transactions won't change. 'Today' will follow Africa/Cairo.",
            context.getString(R.string.profile_time_zone_hint, "Africa/Cairo"),
        )
    }
}
