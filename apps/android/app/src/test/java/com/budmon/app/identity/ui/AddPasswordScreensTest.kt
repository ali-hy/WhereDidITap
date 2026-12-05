// S-6's SecurityScreen Google section and Add a password (identity LLD §8.2's S-6 block and strings,
// A-123; HLD J-18 to J-20): SecurityScreen's password and Google sections, F-214's AddPasswordSheet
// and DisconnectGoogleDialog. TP-6.40's screen rows, plus TP-6.40x and TP-6.41x.
// The view model is SecurityViewModelGoogleTest. Screens get fake lambdas that count their calls.
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
package com.budmon.app.identity.ui

import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isToggleable
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.budmon.app.R
import com.budmon.app.core.error.UiText
import com.budmon.app.identity.AddPasswordFormState
import com.budmon.app.identity.DisconnectGoogleState
import com.budmon.app.identity.ME
import com.budmon.app.identity.Me
import com.budmon.app.ui.theme.AppTheme
import com.budmon.app.ui.theme.ThemeSetting
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant
import kotlin.math.abs

private const val GOOGLE_EMAIL = "mona.h@gmail.example"

@RunWith(AndroidJUnit4::class)
class AddPasswordScreensTest {
    @get:Rule
    val compose = createComposeRule()

    private val context: Context = ApplicationProvider.getApplicationContext()
    private fun text(id: Int) = context.getString(id)

    /** Counts a callback's calls (and keeps the last text). */
    private class Counter {
        var calls = 0
        var lastText: String? = null
        val call: () -> Unit = { calls += 1 }
        val text: (String) -> Unit = {
            calls += 1
            lastText = it
        }
    }

    private fun show(content: @Composable () -> Unit) {
        compose.setContent { AppTheme(ThemeSetting.LIGHT) { content() } }
    }

    /** Scrolls the node into view when the screen scrolls. */
    private fun SemanticsNodeInteraction.inView(): SemanticsNodeInteraction {
        var parent = fetchSemanticsNode().parent
        while (parent != null) {
            if (parent.config.contains(SemanticsActions.ScrollBy)) return performScrollTo()
            parent = parent.parent
        }
        return this
    }

    private fun clickable(labelId: Int) = hasText(text(labelId)) and hasClickAction()

    private fun button(labelId: Int): SemanticsNodeInteraction = compose.onNode(clickable(labelId)).inView()

    private fun heading(labelId: Int): SemanticsNodeInteraction =
        compose.onNode(hasText(text(labelId)) and SemanticsMatcher.keyIsDefined(SemanticsProperties.Heading)).inView()

    private fun field(labelId: Int): SemanticsNodeInteraction =
        compose.onNode(hasContentDescription(text(labelId)) and SemanticsMatcher.keyIsDefined(SemanticsProperties.EditableText))
            .inView()

    private val updatedAt = Instant.parse("2026-11-01T10:00:00Z")
    private val googleOnly = ME.copy(hasPassword = false, passwordUpdatedAt = null, googleEmail = GOOGLE_EMAIL)
    private val linked = ME.copy(hasPassword = true, passwordUpdatedAt = updatedAt, googleEmail = GOOGLE_EMAIL)
    private val notLinked = linked.copy(googleEmail = null)

    private class SecurityLambdas {
        val addPassword = Counter()
        val connect = Counter()
        val disconnect = Counter()
    }

    private fun showSecurity(
        me: Me,
        lambdas: SecurityLambdas = SecurityLambdas(),
        showConnectGoogle: Boolean = true,
        googleBusy: Boolean = false,
    ) = show {
        SecurityScreen(
            me = me,
            onTurnOn = {},
            onTurnOff = {},
            onReplace = {},
            onCreateCodes = {},
            onChangePassword = {},
            onAddPassword = lambdas.addPassword.call,
            onConnectGoogle = lambdas.connect.call,
            onDisconnectGoogle = lambdas.disconnect.call,
            showConnectGoogle = showConnectGoogle,
            googleBusy = googleBusy,
        )
    }

    /** A node's top in the current scroll state; compare only nodes read without scrolling in between. */
    private fun top(node: SemanticsNodeInteraction) = node.fetchSemanticsNode().boundsInRoot.top

    private fun rawHeading(labelId: Int): SemanticsNodeInteraction =
        compose.onNode(hasText(text(labelId)) and SemanticsMatcher.keyIsDefined(SemanticsProperties.Heading))

    // ---- SecurityScreen (TP-6.40) ----

    @Test
    fun `TP-6_40 SecurityScreen without a password and with Google - password_none with Add a password, google_need_password and Add a password in the Google section, no Disconnect`() {
        val lambdas = SecurityLambdas()
        showSecurity(googleOnly, lambdas)

        compose.onNodeWithText(text(R.string.password_none)).inView().assertIsDisplayed()
        compose.onNodeWithText(text(R.string.google_need_password)).inView().assertIsDisplayed()
        val adds = compose.onAllNodes(clickable(R.string.password_add))
        adds.assertCountEquals(2)
        compose.onNode(clickable(R.string.google_disconnect)).assertDoesNotExist()
        compose.onNode(clickable(R.string.password_change)).assertDoesNotExist()

        // One Add a password in each section: the first above the Google heading, the second below it.
        val googleTop = top(rawHeading(R.string.google_section))
        val addTops = (0 until 2).map { adds[it].fetchSemanticsNode().boundsInRoot.top }.sorted()
        assertTrue("password section's Add a password above Google", addTops[0] < googleTop)
        assertTrue("Google section's Add a password below its heading", addTops[1] > googleTop)

        for (i in 0 until 2) adds[i].inView().performClick()
        assertEquals(2, lambdas.addPassword.calls)
    }

    @Test
    fun `TP-6_40x SecurityScreen without a password and with Google - Connected as the email`() {
        showSecurity(googleOnly)

        compose.onNodeWithText(GOOGLE_EMAIL, substring = true).inView().assertIsDisplayed()
        compose.onNodeWithText(text(R.string.google_not_connected)).assertDoesNotExist()
    }

    @Test
    fun `TP-6_41x SecurityScreen with a password and Google - Connected as the email, Disconnect calling onDisconnectGoogle, no google_need_password`() {
        val lambdas = SecurityLambdas()
        showSecurity(linked, lambdas)

        heading(R.string.google_section).assertIsDisplayed()
        val connectedAs = compose.onNodeWithText(GOOGLE_EMAIL, substring = true).inView()
        connectedAs.assertIsDisplayed()
        val shown = connectedAs.fetchSemanticsNode().config[SemanticsProperties.Text].joinToString("")
        assertTrue(
            "Connected as …: $shown",
            shown.replace(Regex("[\\u200E\\u200F\\u202A-\\u202E\\u2066-\\u2069]"), "") ==
                context.getString(R.string.google_connected_as, GOOGLE_EMAIL),
        )
        compose.onNodeWithText(text(R.string.google_need_password)).assertDoesNotExist()
        compose.onNode(clickable(R.string.password_add)).assertDoesNotExist()
        button(R.string.google_disconnect).performClick()

        assertEquals(1, lambdas.disconnect.calls)
    }

    @Test
    fun `TP-6_41x SecurityScreen without Google - Not connected, Connect Google calling onConnectGoogle, hidden when showConnectGoogle false`() {
        val lambdas = SecurityLambdas()
        showSecurity(notLinked, lambdas)

        compose.onNodeWithText(text(R.string.google_not_connected)).inView().assertIsDisplayed()
        compose.onNode(clickable(R.string.google_disconnect)).assertDoesNotExist()
        button(R.string.google_connect).performClick()

        assertEquals(1, lambdas.connect.calls)
    }

    @Test
    fun `TP-6_41x SecurityScreen without Google and showConnectGoogle false - Not connected, no Connect Google`() {
        showSecurity(notLinked, showConnectGoogle = false)

        compose.onNodeWithText(text(R.string.google_not_connected)).inView().assertIsDisplayed()
        compose.onNode(clickable(R.string.google_connect)).assertDoesNotExist()
    }

    @Test
    fun `TP-6_41x SecurityScreen with googleBusy - Connect Google ignores taps`() {
        val lambdas = SecurityLambdas()
        showSecurity(notLinked, lambdas, googleBusy = true)

        button(R.string.google_connect).performClick()

        assertEquals(0, lambdas.connect.calls)
    }

    @Test
    fun `TP-6_41x SecurityScreen - the Google section between the password and two-step sections`() {
        showSecurity(linked)

        val password = top(rawHeading(R.string.password_title))
        val googleSection = top(rawHeading(R.string.google_section))
        val twoStep = top(compose.onNodeWithText(text(R.string.twostep_title)))
        assertTrue("password above Google", password < googleSection)
        assertTrue("Google above two-step", googleSection < twoStep)
    }

    // ---- AddPasswordSheet (TP-6.40) ----

    private class SheetLambdas {
        val password = Counter()
        val save = Counter()
        val dismiss = Counter()
    }

    private fun showSheet(form: AddPasswordFormState, lambdas: SheetLambdas = SheetLambdas()) = show {
        AddPasswordSheet(
            form = form,
            onPasswordChange = lambdas.password.text,
            onSave = lambdas.save.call,
            onDismiss = lambdas.dismiss.call,
        )
    }

    @Test
    fun `TP-6_40 AddPasswordSheet - titled password_add, no checkbox, password_save above confirm_cancel, both full width`() {
        showSheet(AddPasswordFormState())

        compose.onNode(hasText(text(R.string.password_add)) and !hasClickAction()).assertIsDisplayed()
        compose.onNode(isToggleable()).assertDoesNotExist()
        val save = button(R.string.password_save).getBoundsInRoot()
        val cancel = button(R.string.confirm_cancel).getBoundsInRoot()
        val tolerance = 1.dp
        assertTrue("left ${save.left} vs ${cancel.left}", abs((save.left - cancel.left).value) <= tolerance.value)
        assertTrue("right ${save.right} vs ${cancel.right}", abs((save.right - cancel.right).value) <= tolerance.value)
        assertTrue("Save above Cancel", save.bottom <= cancel.top)
        button(R.string.confirm_cancel).assertIsEnabled()
    }

    @Test
    fun `TP-6_40x AddPasswordSheet idle - the New password field focused, the hint, typing, Save and Cancel call their lambdas`() {
        val lambdas = SheetLambdas()
        showSheet(AddPasswordFormState(), lambdas)

        field(R.string.password_new).assertIsFocused()
        compose.onNodeWithText(text(R.string.setup_password_hint)).assertExists()
        field(R.string.password_new).performTextInput("p")
        button(R.string.password_save).performClick()
        button(R.string.confirm_cancel).performClick()

        assertEquals("p", lambdas.password.lastText)
        assertEquals(1, lambdas.save.calls)
        assertEquals(1, lambdas.dismiss.calls)
    }

    @Test
    fun `TP-6_40x AddPasswordSheet with errors - the field error and the formError shown`() {
        showSheet(
            AddPasswordFormState(password = "short", error = R.string.password_too_short, formError = UiText(R.string.error_unavailable)),
        )

        compose.onNodeWithText(text(R.string.password_too_short)).assertExists()
        compose.onNodeWithText(text(R.string.error_unavailable)).assertExists()
    }

    @Test
    fun `TP-6_40x AddPasswordSheet busy - Save ignores taps, Cancel disabled`() {
        val lambdas = SheetLambdas()
        showSheet(AddPasswordFormState(password = "copper lantern meadow", busy = true), lambdas)

        button(R.string.password_save).performClick()
        button(R.string.confirm_cancel).assertIsNotEnabled()

        assertEquals(0, lambdas.save.calls)
        assertEquals(0, lambdas.dismiss.calls)
    }

    // ---- DisconnectGoogleDialog (TP-6.41x) ----

    private fun showDialog(state: DisconnectGoogleState, confirm: Counter, dismiss: Counter) = show {
        DisconnectGoogleDialog(state = state, onConfirm = confirm.call, onDismiss = dismiss.call)
    }

    @Test
    fun `TP-6_41x DisconnectGoogleDialog - google_disconnect_confirm, Disconnect calls onConfirm, Cancel calls onDismiss`() {
        val confirm = Counter()
        val dismiss = Counter()
        showDialog(DisconnectGoogleState(), confirm, dismiss)

        compose.onNodeWithText(text(R.string.google_disconnect_confirm)).assertIsDisplayed()
        compose.onNode(clickable(R.string.google_disconnect)).performClick()
        compose.onNode(clickable(R.string.confirm_cancel)).performClick()

        assertEquals(1, confirm.calls)
        assertEquals(1, dismiss.calls)
    }

    @Test
    fun `TP-6_41x DisconnectGoogleDialog busy with a formError - the error shown, Disconnect ignores taps, Cancel disabled`() {
        val confirm = Counter()
        val dismiss = Counter()
        showDialog(DisconnectGoogleState(formError = UiText(R.string.error_unavailable), busy = true), confirm, dismiss)

        compose.onNodeWithText(text(R.string.error_unavailable)).assertExists()
        compose.onNode(clickable(R.string.google_disconnect)).performClick()
        compose.onNode(clickable(R.string.confirm_cancel)).assertIsNotEnabled()

        assertEquals(0, confirm.calls)
        assertEquals(0, dismiss.calls)
    }
}
