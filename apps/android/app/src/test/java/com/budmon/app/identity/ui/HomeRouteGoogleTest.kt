// HomeRoute's automatic-link notice (identity LLD §8.2's S-6 block, A-123; F-221 GoogleLinkedNotice):
// googleLinked true → a snackbar google_auto_linked (Long, no action); onGoogleLinkedNoticeDone runs
// when it ends (A-111's rule), queued after a recovery-codes snackbar. TP-6.41's Home row, plus TP-6.41x.
// The host mirrors MainActivity: googleLinked is linkedNotice.pending's value and
// onGoogleLinkedNoticeDone is linkedNotice::consume.
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
package com.budmon.app.identity.ui

import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.budmon.app.R
import com.budmon.app.core.outbox.OutboxDao
import com.budmon.app.core.outbox.OutboxRepository
import com.budmon.app.identity.AuthRepository
import com.budmon.app.identity.ME
import com.budmon.app.identity.RecoveryCodesNotice
import com.budmon.app.identity.SignOutViewModel
import com.budmon.app.identity.google.GoogleLinkedNotice
import com.budmon.app.ui.theme.AppTheme
import com.budmon.app.ui.theme.ThemeSetting
import io.mockk.mockk
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** §8.2's S-6 strings: google_auto_linked. */
private const val AUTO_LINKED = "Google sign-in is now connected to your account."

@OptIn(ExperimentalTestApi::class)
@RunWith(AndroidJUnit4::class)
class HomeRouteGoogleTest {
    @get:Rule
    val compose = createComposeRule()

    private val context: Context = ApplicationProvider.getApplicationContext()

    private val signOut =
        SignOutViewModel(mockk<AuthRepository>(relaxed = true), mockk<OutboxDao>(relaxed = true), mockk<OutboxRepository>(relaxed = true))

    private val linkedNotice = GoogleLinkedNotice()
    private val recoveryNotice = RecoveryCodesNotice()
    private var linkedDone = 0
    private var recoveryDone = 0

    @Composable
    private fun Host() {
        AppTheme(ThemeSetting.LIGHT) {
            val googleLinked by linkedNotice.pending.collectAsState()
            val recoveryLeft by recoveryNotice.left.collectAsState()
            HomeRoute(
                me = ME,
                isOnline = true,
                viewModel = signOut,
                onSignedOut = {},
                recoveryLeft = recoveryLeft,
                onRecoveryNoticeDone = {
                    recoveryDone += 1
                    recoveryNotice.consume()
                },
                onCreateCodes = {},
                googleLinked = googleLinked,
                onGoogleLinkedNoticeDone = {
                    linkedDone += 1
                    linkedNotice.consume()
                },
            )
        }
    }

    private val autoLinked = hasText(AUTO_LINKED)

    @Test
    fun `TP-6_41 HomeRoute(googleLinked = true) - a snackbar google_auto_linked with no action, onGoogleLinkedNoticeDone once after it ends`() {
        assertEquals(AUTO_LINKED, context.getString(R.string.google_auto_linked))
        linkedNotice.post()
        compose.setContent { Host() }

        compose.waitUntilAtLeastOneExists(autoLinked, timeoutMillis = 5_000)
        assertEquals("not done while shown", 0, linkedDone)
        compose.onAllNodes(hasClickAction() and hasText(context.getString(R.string.twostep_create_new))).assertCountEquals(0)

        compose.mainClock.advanceTimeBy(15_000)
        compose.waitForIdle()

        compose.onAllNodes(autoLinked).assertCountEquals(0)
        assertEquals(1, linkedDone)
        assertFalse(linkedNotice.pending.value)
    }

    @Test
    fun `TP-6_41x HomeRoute(googleLinked = false) - no snackbar, not done`() {
        compose.setContent { Host() }
        compose.waitForIdle()
        compose.mainClock.advanceTimeBy(1_000)
        compose.waitForIdle()

        compose.onAllNodes(autoLinked).assertCountEquals(0)
        assertEquals(0, linkedDone)
    }

    @Test
    fun `TP-6_41x a recovery-codes snackbar and the link notice together - the recovery one first, the link one queued after it`() {
        recoveryNotice.post(8)
        linkedNotice.post()
        compose.setContent { Host() }
        val recovery = hasText("You used a recovery code. 8 codes left.")

        compose.waitUntilAtLeastOneExists(recovery, timeoutMillis = 5_000)
        compose.onAllNodes(autoLinked).assertCountEquals(0)

        compose.mainClock.advanceTimeBy(15_000)
        compose.waitUntilAtLeastOneExists(autoLinked, timeoutMillis = 5_000)
        assertEquals(1, recoveryDone)
        assertEquals("not done while shown", 0, linkedDone)

        compose.mainClock.advanceTimeBy(15_000)
        compose.waitForIdle()
        assertEquals(1, linkedDone)
    }
}
