// F-209 TwoStepViewModel after a Google sign-in (identity LLD §8.2's S-6 block, A-123): a viaGoogle
// challenge verified with googleLinked posts F-221's GoogleLinkedNotice before onSignedIn, and no
// password is saved. TP-6.41's Two-step row, plus TP-6.41x.
// Setup as TwoStepViewModelTest (TP-4.35): a MockK AuthRepository, the real OutboxOwnerGuard over a
// MockK OutboxDao (empty), relaxed MockK TokenStore and OutboxRepository; `log` records commitSignIn,
// savePassword and onSignedIn (with the notice's value) in order.
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
package com.budmon.app.identity

import com.budmon.app.core.outbox.OutboxDao
import com.budmon.app.core.outbox.OutboxRepository
import com.budmon.app.identity.google.GoogleLinkedNotice
import com.budmon.app.identity.store.TokenStore
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.time.Instant

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
class TwoStepViewModelGoogleTest {
    private val log = mutableListOf<String>()
    private val notice = GoogleLinkedNotice()

    private val repository = mockk<AuthRepository> {
        coEvery { commitSignIn(any()) } answers { log += "commit viaGoogle=${firstArg<PendingSignIn>().viaGoogle}" }
        coEvery { abandonSignIn(any()) } answers { log += "abandon" }
    }
    private val dao = mockk<OutboxDao> { coEvery { countAll() } returns 0 }
    private val tokenStore = mockk<TokenStore>(relaxed = true) { coEvery { outboxOwnerUserId() } returns null }
    private val outbox = mockk<OutboxRepository>(relaxed = true)
    private val guard = OutboxOwnerGuard(dao, tokenStore, outbox, repository)

    /** A Google sign-in's challenge: no password, viaGoogle. */
    private val challenge = TwoStepChallenge(
        token = "bmc_" + "G".repeat(43),
        expiresAt = Instant.parse("2026-11-15T10:05:00Z"),
        email = "mona@example.com",
        password = null,
        viaGoogle = true,
    )
    private val pending = PendingSignIn(
        session = storedSession(Instant.parse("2026-12-15T10:00:00Z")),
        deviceToken = "bmd_" + "D".repeat(43),
        me = ME,
        viaGoogle = true,
    )

    private val savePassword: suspend (String, String) -> Unit = { email, _ -> log += "save $email" }
    private val onSignedIn: (Me) -> Unit = { me -> log += "signedIn ${me.id} notice=${notice.pending.value}" }
    private val ended = mutableListOf<TwoStepEndReason>()

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

    private fun TestScope.viewModel(): TwoStepViewModel {
        Dispatchers.setMain(StandardTestDispatcher(testScheduler))
        val vm = TwoStepViewModel(repository, guard, RecoveryCodesNotice(), linkedNotice = notice)
        vm.start(challenge)
        advanceUntilIdle()
        return vm
    }

    private fun TestScope.send(vm: TwoStepViewModel) {
        vm.onValueChange("123456")
        vm.submit(savePassword, onSignedIn) { ended += it }
        advanceUntilIdle()
    }

    @Test
    fun `TP-6_41 a viaGoogle challenge verified with googleLinked - stored, the notice posted before onSignedIn, no savePassword`() = runTest {
        coEvery { repository.verifyTwoStep(challenge, "123456", null) } returns TwoStepVerified(pending, null, googleLinked = true)
        val vm = viewModel()

        send(vm)

        coVerify(exactly = 1) { repository.verifyTwoStep(challenge, "123456", null) }
        assertEquals(listOf("commit viaGoogle=true", "signedIn ${ME.id} notice=true"), log)
        assertEquals(true, notice.pending.value)
        assertEquals(emptyList<TwoStepEndReason>(), ended)
    }

    @Test
    fun `TP-6_41x a viaGoogle challenge verified without googleLinked - the notice not posted, no savePassword`() = runTest {
        coEvery { repository.verifyTwoStep(challenge, "123456", null) } returns TwoStepVerified(pending, null, googleLinked = false)
        val vm = viewModel()

        send(vm)

        assertEquals(listOf("commit viaGoogle=true", "signedIn ${ME.id} notice=false"), log)
        assertFalse(notice.pending.value)
    }

    @Test
    fun `TP-6_41x TwoStepChallenge's toString omits the challenge token`() {
        assertFalse(challenge.toString().contains(challenge.token))
    }
}
