// F-208 SignInRoute's one-tap effect and F-221 OneTapGate (identity LLD §8.2's S-6 block, A-123;
// HLD J-3): the effect runs again whenever sign_in re-enters composition, and the gate limits
// one-tap to once per process start. TP-6.36 (d), plus the route's Continue with Google (TP-6.41x).
// Robolectric with the Compose rule (its ComponentActivity is LocalActivity); the view model over a
// MockK AuthRepository, a relaxed MockK OutboxOwnerGuard and TokenStore (usedGoogleBefore true),
// a FakeGoogleClient answering Cancelled (so nothing else happens) and one OneTapGate.
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
package com.budmon.app.identity.ui

import android.content.Context
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isHeading
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.budmon.app.R
import com.budmon.app.identity.AuthRepository
import com.budmon.app.identity.FakeGoogleClient
import com.budmon.app.identity.GOOGLE_NONCE
import com.budmon.app.identity.GoogleIntent
import com.budmon.app.identity.OutboxOwnerGuard
import com.budmon.app.identity.SignInViewModel
import com.budmon.app.identity.SignedOutReason
import com.budmon.app.identity.google.GoogleCredentialResult
import com.budmon.app.identity.google.GoogleLinkedNotice
import com.budmon.app.identity.google.OneTapGate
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
class SignInRouteOneTapTest {
    @get:Rule
    val compose = createComposeRule()

    private val context: Context = ApplicationProvider.getApplicationContext()

    private val google = FakeGoogleClient().also { it.answer = { GoogleCredentialResult.Cancelled } }
    private val repository = mockk<AuthRepository> { coEvery { googleNonce(GoogleIntent.SignIn) } returns GOOGLE_NONCE }
    private val tokenStore = mockk<TokenStore>(relaxed = true) {
        coEvery { lastEmail() } returns null
        coEvery { usedGoogleBefore() } returns true
    }

    private fun viewModel(gate: OneTapGate = OneTapGate()) =
        SignInViewModel(
            repository,
            mockk<OutboxOwnerGuard>(relaxed = true),
            tokenStore,
            google = google,
            oneTap = gate,
            linkedNotice = GoogleLinkedNotice(),
        )

    /** Shows SignInRoute while [shown], else another screen; [tick] is read so changing it recomposes. */
    private var shown by mutableStateOf(true)
    private var tick by mutableStateOf(0)

    @Composable
    private fun Host(vm: SignInViewModel) {
        AppTheme(ThemeSetting.LIGHT) {
            if (shown) {
                Text("tick $tick")
                SignInRoute(
                    viewModel = vm,
                    reason = SignedOutReason.None,
                    isOnline = true,
                    savePassword = { _, _ -> },
                    onSignedIn = {},
                    onHaveLink = {},
                    onPrivacy = {},
                )
            } else {
                Text("another screen")
            }
        }
    }

    @Test
    fun `TP-6_36 (d) SignInRoute recomposed by a state change, then navigated away from and back - one Credential Manager call in total, with oneTap`() {
        val vm = viewModel()
        compose.setContent { Host(vm) }
        compose.waitForIdle()
        compose.waitUntil(5_000) { google.calls.isNotEmpty() }

        tick += 1
        vm.onEmailChange("typed@example.com")
        compose.waitForIdle()
        shown = false
        compose.waitForIdle()
        compose.onNodeWithText("another screen").assertExists()
        shown = true
        compose.waitForIdle()
        compose.onNode(isHeading() and hasText(context.getString(R.string.signin_title))).assertExists()

        assertEquals(listOf(FakeGoogleClient.Call(GOOGLE_NONCE, oneTap = true)), google.calls.toList())
    }

    @Test
    fun `TP-6_41x SignInRoute shows Continue with Google, and its tap calls Credential Manager without one-tap`() {
        val gate = OneTapGate().also { it.tryConsume() }
        val vm = viewModel(gate)
        compose.setContent { Host(vm) }
        compose.waitForIdle()

        compose.onNode(hasText(context.getString(R.string.signin_google)) and hasClickAction()).performScrollTo().performClick()
        compose.waitUntil(5_000) { google.calls.isNotEmpty() }

        assertEquals(listOf(FakeGoogleClient.Call(GOOGLE_NONCE, oneTap = false)), google.calls.toList())
    }

    @Test
    fun `TP-6_41x SignInRoute with Google unavailable - no Continue with Google`() {
        val vm =
            SignInViewModel(
                repository,
                mockk<OutboxOwnerGuard>(relaxed = true),
                tokenStore,
                google = FakeGoogleClient(isAvailable = false),
                oneTap = OneTapGate(),
                linkedNotice = GoogleLinkedNotice(),
            )
        compose.setContent { Host(vm) }
        compose.waitForIdle()

        compose.onNode(hasText(context.getString(R.string.signin_google)) and hasClickAction()).assertDoesNotExist()
    }
}
