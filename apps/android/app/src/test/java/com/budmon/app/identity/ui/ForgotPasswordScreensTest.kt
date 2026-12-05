// S-5's forgot-password screens (identity LLD §8.2's S-5 signatures and strings, A-113): F-210's
// ForgotPasswordScreen and F-208's Forgot password? entry on SignInScreen and SignInRoute. TP-5.13
// rows (e) and (f), the S-5 strings, plus TP-5.13x. The view model is ForgotPasswordViewModelTest.
// Screens get fake lambdas that count their calls. Texts are §8.2's; reset_sent_title,
// reset_resend_button, password_title, password_new and password_changed_others are pending the owner.
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
package com.budmon.app.identity.ui

import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.budmon.app.R
import com.budmon.app.core.error.UiText
import com.budmon.app.identity.AuthRepository
import com.budmon.app.identity.ForgotPasswordState
import com.budmon.app.identity.OutboxOwnerGuard
import com.budmon.app.identity.SignInFormState
import com.budmon.app.identity.SignInViewModel
import com.budmon.app.identity.SignedOutReason
import com.budmon.app.identity.store.TokenStore
import com.budmon.app.ui.theme.AppTheme
import com.budmon.app.ui.theme.ThemeSetting
import io.mockk.coEvery
import io.mockk.mockk
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ForgotPasswordScreensTest {
    @get:Rule
    val compose = createComposeRule()

    private val context: Context = ApplicationProvider.getApplicationContext()
    private fun text(id: Int) = context.getString(id)
    private fun plural(id: Int, n: Int) = context.resources.getQuantityString(id, n, n)

    /** Counts a callback's calls (and keeps the last text, for the text callbacks). */
    private class Counter {
        var calls = 0
        var last: String? = null
        val call: () -> Unit = { calls += 1 }
        val text: (String) -> Unit = {
            calls += 1
            last = it
        }
    }

    private fun show(content: @Composable () -> Unit) {
        compose.setContent { AppTheme(ThemeSetting.LIGHT) { content() } }
    }

    private fun button(labelId: Int): SemanticsNodeInteraction =
        compose.onNode(hasText(text(labelId)) and hasClickAction()).performScrollTo()

    /** The field whose label (content description) is [labelId]. */
    private fun field(labelId: Int): SemanticsNodeInteraction =
        compose.onNode(hasContentDescription(text(labelId)) and SemanticsMatcher.keyIsDefined(SemanticsProperties.EditableText))
            .performScrollTo()

    private class Lambdas {
        val emailChange = Counter()
        val submit = Counter()
        val resend = Counter()
    }

    private fun showForgot(state: ForgotPasswordState, lambdas: Lambdas = Lambdas()) = show {
        ForgotPasswordScreen(
            state = state,
            onEmailChange = lambdas.emailChange.text,
            onSubmit = lambdas.submit.call,
            onResend = lambdas.resend.call,
        )
    }

    private val sentState = ForgotPasswordState(email = "a@x.test", sentTo = "a@x.test", resendIn = 60)

    // ---- (e) ForgotPasswordScreen's sent state ----

    @Test
    fun `TP-5_13 (e) sent with resendIn 60 - Check your email, the sentence with the email, Send it again disabled with Send again in 60 seconds`() {
        val lambdas = Lambdas()
        showForgot(sentState, lambdas)

        compose.onNodeWithText(text(R.string.reset_sent_title)).assertIsDisplayed()
        compose.onNodeWithText(context.getString(R.string.reset_sent, "a@x.test")).assertIsDisplayed()
        compose.onNodeWithText(text(R.string.reset_resend)).assertIsDisplayed()
        assertEquals("Send again in 60 seconds", plural(R.plurals.reset_resend_in, 60))
        compose.onNodeWithText("Send again in 60 seconds").assertIsDisplayed()
        button(R.string.reset_resend_button).assertIsNotEnabled().performClick()
        assertEquals(0, lambdas.resend.calls)
        compose.onNodeWithText(text(R.string.reset_title)).assertDoesNotExist()
    }

    @Test
    fun `TP-5_13 (e) sent with resendIn 0 - Send it again enabled with no countdown, a tap calls onResend`() {
        val lambdas = Lambdas()
        showForgot(sentState.copy(resendIn = 0), lambdas)

        compose.onNodeWithText(text(R.string.reset_sent_title)).assertIsDisplayed()
        compose.onNodeWithText("Send again in", substring = true).assertDoesNotExist()
        button(R.string.reset_resend_button).assertIsEnabled().performClick()

        assertEquals(1, lambdas.resend.calls)
    }

    @Test
    fun `TP-5_13x sent with resendIn 1 - the singular Send again in 1 second`() {
        showForgot(sentState.copy(resendIn = 1))

        assertEquals("Send again in 1 second", plural(R.plurals.reset_resend_in, 1))
        compose.onNodeWithText("Send again in 1 second").assertIsDisplayed()
    }

    @Test
    fun `TP-5_13x sent, busy with resendIn 0 - Send it again disabled`() {
        showForgot(sentState.copy(resendIn = 0, busy = true))

        button(R.string.reset_resend_button).assertIsNotEnabled()
    }

    @Test
    fun `TP-5_13x sent with a formError - the error shown, still the sent state`() {
        showForgot(sentState.copy(resendIn = 0, formError = UiText(R.string.error_unavailable)))

        compose.onNodeWithText(text(R.string.error_unavailable)).assertIsDisplayed()
        compose.onNodeWithText(text(R.string.reset_sent_title)).assertIsDisplayed()
    }

    // ---- ForgotPasswordScreen's form ----

    @Test
    fun `TP-5_13x form - Reset your password, the Email field calls onEmailChange, Send reset link calls onSubmit, the email error shown`() {
        val lambdas = Lambdas()
        showForgot(ForgotPasswordState(email = "", emailError = R.string.form_email_required), lambdas)

        compose.onNodeWithText(text(R.string.reset_title)).assertIsDisplayed()
        compose.onNodeWithText(text(R.string.form_email_required)).assertIsDisplayed()
        field(R.string.signin_email).performTextInput("a")
        button(R.string.reset_submit).performClick()

        assertEquals("a", lambdas.emailChange.last)
        assertEquals(1, lambdas.submit.calls)
        compose.onNodeWithText(text(R.string.reset_sent_title)).assertDoesNotExist()
    }

    @Test
    fun `TP-5_13x form with a formError - the error shown above the button`() {
        showForgot(ForgotPasswordState(email = "a@x.test", formError = UiText(R.string.error_unavailable)))

        val error = compose.onNodeWithText(text(R.string.error_unavailable)).assertIsDisplayed()
        val errorTop = error.fetchSemanticsNode().boundsInRoot.top
        val buttonTop = button(R.string.reset_submit).fetchSemanticsNode().boundsInRoot.top
        assertEquals("the error is above the button", true, errorTop < buttonTop)
    }

    // ---- (f) Forgot password? on sign-in ----

    @Test
    fun `TP-5_13 (f) SignInScreen's Forgot password - onForgot called`() {
        val forgot = Counter()
        show {
            SignInScreen(
                reason = SignedOutReason.None,
                isOnline = true,
                form = SignInFormState(),
                onEmailChange = {},
                onPasswordChange = {},
                onSubmit = {},
                onHaveLink = {},
                onPrivacy = {},
                onForgot = forgot.call,
            )
        }

        button(R.string.signin_forgot).performClick()

        assertEquals(1, forgot.calls)
    }

    @Test
    fun `TP-5_13 (f) SignInRoute with b@x_test typed - Forgot password calls onForgot(b@x_test)`() {
        val tokenStore = mockk<TokenStore> { coEvery { lastEmail() } returns null }
        val viewModel = SignInViewModel(mockk<AuthRepository>(), mockk<OutboxOwnerGuard>(relaxed = true), tokenStore)
        val forgot = Counter()
        show {
            SignInRoute(
                viewModel = viewModel,
                reason = SignedOutReason.None,
                isOnline = true,
                savePassword = { _, _ -> },
                onSignedIn = {},
                onHaveLink = {},
                onPrivacy = {},
                onForgot = forgot.text,
            )
        }
        compose.waitForIdle()

        field(R.string.signin_email).performTextInput("b@x.test")
        button(R.string.signin_forgot).performClick()

        assertEquals(1, forgot.calls)
        assertEquals("b@x.test", forgot.last)
    }

    // ---- strings (§8.2's S-5 block, A-113) ----

    @Test
    fun `TP-5_13x the S-5 strings have the texts of §8_2`() {
        val expected = mapOf<Int, String>(
            R.string.signin_forgot to "Forgot password?",
            R.string.reset_title to "Reset your password",
            R.string.reset_submit to "Send reset link",
            R.string.reset_sent_title to "Check your email",
            R.string.reset_resend to "Didn't get it? Check spam, or send it again.",
            R.string.reset_resend_button to "Send it again",
            R.string.password_title to "Password",
            R.string.password_new to "New password",
            R.string.password_none to "No password. You sign in with Google.",
            R.string.password_change to "Change password",
            R.string.password_sign_out_others to "Sign out of all other devices",
            R.string.password_save to "Save password",
            R.string.password_changed to "Password changed.",
            R.string.password_changed_others to "Password changed. You've been signed out of other devices.",
            R.string.password_reused to "Choose a password you haven't used here just now.",
        )
        for ((id, value) in expected) assertEquals(value, text(id))
        assertEquals(
            "If a@x.test has an account, we've sent a link to reset the password. It expires in 30 minutes.",
            context.getString(R.string.reset_sent, "a@x.test"),
        )
        assertEquals("Last changed 1 November 2026", context.getString(R.string.password_last_changed, "1 November 2026"))
        assertEquals("Send again in 1 second", plural(R.plurals.reset_resend_in, 1))
        assertEquals("Send again in 60 seconds", plural(R.plurals.reset_resend_in, 60))
    }
}
