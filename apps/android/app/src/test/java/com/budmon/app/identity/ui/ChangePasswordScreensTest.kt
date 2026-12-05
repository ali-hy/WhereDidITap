// S-5's password section and change sheet (identity LLD §8.2's S-5 signatures and strings, A-113):
// SecurityScreen's password section and F-214's ChangePasswordSheet. TP-5.16 row (e), plus TP-5.16x.
// The view model is SecurityViewModelChangePasswordTest. Screens get fake lambdas that count their
// calls. "Last changed …" uses the invitation dates' format (DateFormat LONG, the device's zone).
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
package com.budmon.app.identity.ui

import android.content.Context
import android.view.KeyEvent
import androidx.compose.runtime.Composable
import androidx.compose.ui.platform.ViewRootForTest
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isToggleable
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.budmon.app.R
import com.budmon.app.core.error.UiText
import com.budmon.app.identity.ChangePasswordFormState
import com.budmon.app.identity.ME
import com.budmon.app.identity.Me
import com.budmon.app.ui.theme.AppTheme
import com.budmon.app.ui.theme.ThemeSetting
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.text.DateFormat
import java.time.Instant
import java.time.ZoneId
import java.util.Date
import java.util.TimeZone

@RunWith(AndroidJUnit4::class)
class ChangePasswordScreensTest {
    @get:Rule
    val compose = createComposeRule()

    private val context: Context = ApplicationProvider.getApplicationContext()
    private fun text(id: Int) = context.getString(id)

    /** Counts a callback's calls (and keeps the last value, for the value callbacks). */
    private class Counter {
        var calls = 0
        var lastText: String? = null
        var lastFlag: Boolean? = null
        val call: () -> Unit = { calls += 1 }
        val text: (String) -> Unit = {
            calls += 1
            lastText = it
        }
        val flag: (Boolean) -> Unit = {
            calls += 1
            lastFlag = it
        }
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

    private fun button(labelId: Int): SemanticsNodeInteraction =
        compose.onNode(hasText(text(labelId)) and hasClickAction()).inView()

    /** The field whose label (content description) is [labelId]. */
    private fun field(labelId: Int): SemanticsNodeInteraction =
        compose.onNode(hasContentDescription(text(labelId)) and SemanticsMatcher.keyIsDefined(SemanticsProperties.EditableText))
            .inView()

    private fun signOutOthersBox(): SemanticsNodeInteraction =
        compose.onNode(hasText(text(R.string.password_sign_out_others)) and isToggleable()).inView()

    private val updatedAt = Instant.parse("2026-11-01T10:00:00Z")

    /** The invitation dates' format (F-212): DateFormat LONG in the device's zone. */
    private fun longDate(at: Instant): String =
        DateFormat.getDateInstance(DateFormat.LONG).apply { timeZone = TimeZone.getTimeZone(ZoneId.systemDefault()) }.format(Date.from(at))

    private val withPassword = ME.copy(hasPassword = true, passwordUpdatedAt = updatedAt)

    private fun showSecurity(me: Me, onChangePassword: () -> Unit = {}) = show {
        SecurityScreen(
            me = me,
            onTurnOn = {},
            onTurnOff = {},
            onReplace = {},
            onCreateCodes = {},
            onChangePassword = onChangePassword,
        )
    }

    private class SheetLambdas {
        val password = Counter()
        val signOutOthers = Counter()
        val save = Counter()
        val dismiss = Counter()
    }

    private fun showSheet(form: ChangePasswordFormState, lambdas: SheetLambdas = SheetLambdas()) = show {
        ChangePasswordSheet(
            form = form,
            onPasswordChange = lambdas.password.text,
            onSignOutOthersChange = lambdas.signOutOthers.flag,
            onSave = lambdas.save.call,
            onDismiss = lambdas.dismiss.call,
        )
    }

    private fun pressBack() {
        val root = (compose.onNodeWithText(text(R.string.password_change)).fetchSemanticsNode().root as ViewRootForTest).view.rootView
        compose.runOnUiThread {
            root.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_BACK))
            root.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_BACK))
        }
        compose.waitForIdle()
    }

    // ---- (e) SecurityScreen's password section ----

    @Test
    fun `TP-5_16 (e) SecurityScreen with hasPassword and passwordUpdatedAt - Password, Last changed (date), Change password calling onChangePassword`() {
        val change = Counter()
        showSecurity(withPassword, change.call)

        compose.onNode(hasText(text(R.string.password_title)) and SemanticsMatcher.keyIsDefined(SemanticsProperties.Heading))
            .inView()
            .assertIsDisplayed()
        compose.onNodeWithText(context.getString(R.string.password_last_changed, longDate(updatedAt))).inView().assertIsDisplayed()
        button(R.string.password_change).performClick()

        assertEquals(1, change.calls)
    }

    @Test
    fun `TP-5_16x SecurityScreen - the password section above the two-step section`() {
        showSecurity(withPassword)

        val passwordTop = compose.onNodeWithText(text(R.string.password_title)).fetchSemanticsNode().boundsInRoot.top
        val twoStepTop = compose.onNodeWithText(text(R.string.twostep_title)).fetchSemanticsNode().boundsInRoot.top
        assertTrue("password above two-step", passwordTop < twoStepTop)
    }

    @Test
    fun `TP-5_16x SecurityScreen with hasPassword and no passwordUpdatedAt - no Last changed line, Change password shown`() {
        showSecurity(withPassword.copy(passwordUpdatedAt = null))

        compose.onNodeWithText("Last changed", substring = true).assertDoesNotExist()
        button(R.string.password_change).assertIsDisplayed()
    }

    @Test
    fun `TP-5_16x SecurityScreen without a password - No password, no Change password`() {
        showSecurity(ME.copy(hasPassword = false, passwordUpdatedAt = null))

        compose.onNodeWithText(text(R.string.password_none)).inView().assertIsDisplayed()
        compose.onNode(hasText(text(R.string.password_change)) and hasClickAction()).assertDoesNotExist()
    }

    // ---- (e) ChangePasswordSheet ----

    @Test
    fun `TP-5_16 (e) ChangePasswordSheet idle - titled Change password, the New password field focused, the hint, Sign out of all other devices ticked, typing, the box, Save and Cancel call their lambdas`() {
        val lambdas = SheetLambdas()
        showSheet(ChangePasswordFormState(), lambdas)

        compose.onNodeWithText(text(R.string.password_change)).assertIsDisplayed()
        field(R.string.password_new).assertIsFocused()
        compose.onNodeWithText(text(R.string.setup_password_hint)).assertExists()
        signOutOthersBox().assertIsOn()

        field(R.string.password_new).performTextInput("p")
        signOutOthersBox().performClick()
        button(R.string.password_save).performClick()
        button(R.string.confirm_cancel).performClick()

        assertEquals("p", lambdas.password.lastText)
        assertEquals(false, lambdas.signOutOthers.lastFlag)
        assertEquals(1, lambdas.save.calls)
        assertEquals(1, lambdas.dismiss.calls)
    }

    @Test
    fun `TP-5_16x ChangePasswordSheet with signOutOthers false and errors - the box unticked, the field error and the formError shown`() {
        showSheet(
            ChangePasswordFormState(
                password = "short",
                signOutOthers = false,
                error = R.string.password_reused,
                formError = UiText(R.string.error_unavailable),
            ),
        )

        signOutOthersBox().assertIsOff()
        compose.onNodeWithText(text(R.string.password_reused)).assertExists()
        compose.onNodeWithText(text(R.string.error_unavailable)).assertExists()
    }

    @Test
    fun `TP-5_16 (e) ChangePasswordSheet busy - Save shows progress and ignores taps, Cancel disabled, Back leaves it shown`() {
        val lambdas = SheetLambdas()
        showSheet(ChangePasswordFormState(password = "copper lantern meadow", busy = true), lambdas)
        compose.onNodeWithText(text(R.string.password_change)).assertIsDisplayed()

        val progress = SemanticsMatcher.expectValue(SemanticsProperties.ProgressBarRangeInfo, ProgressBarRangeInfo.Indeterminate)
        compose.onNode(progress, useUnmergedTree = true).assertExists()
        button(R.string.password_save).performClick()
        button(R.string.confirm_cancel).assertIsNotEnabled()
        pressBack()

        assertEquals(0, lambdas.save.calls)
        assertEquals(0, lambdas.dismiss.calls)
        compose.onNodeWithText(text(R.string.password_change)).assertIsDisplayed()
    }

    @Test
    fun `TP-5_16x ChangePasswordSheet idle, Back - onDismiss once, onSave never`() {
        val lambdas = SheetLambdas()
        showSheet(ChangePasswordFormState(), lambdas)
        compose.onNodeWithText(text(R.string.password_change)).assertIsDisplayed()

        pressBack()

        assertEquals(1, lambdas.dismiss.calls)
        assertEquals(0, lambdas.save.calls)
    }
}
