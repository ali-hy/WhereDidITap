// F-216 ConfirmationCoordinator's Google factor (identity LLD §8.2's S-6 block, A-123): factorOf
// "google", submitGoogle(activity) and requestConfirmation(Google). TP-6.33 (a), plus TP-6.33x.
// The pure Credential Manager helpers are google/GoogleCredentialHelpersTest (TP-6.33 (b)).
// Setup per TP-6.33 (a): the real coordinator with a MockK AuthRepository and a FakeGoogleClient;
// Dispatchers.setMain(StandardTestDispatcher). submitGoogle runs in the asking call's loop, so tests
// wait on the coordinator's StateFlows and on the callers' results.
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
package com.budmon.app.identity

import com.budmon.app.R
import com.budmon.app.core.error.Operation
import com.budmon.app.core.error.UiText
import com.budmon.app.core.network.ApiError
import com.budmon.app.identity.google.GoogleCredentialResult
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.coVerifyOrder
import io.mockk.mockk
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.time.Instant
import java.util.concurrent.atomic.AtomicInteger

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
class ConfirmationCoordinatorGoogleTest {
    private val confirmedUntil = Instant.parse("2026-11-15T10:20:00Z")
    private val repository = mockk<AuthRepository> {
        coEvery { googleNonce(GoogleIntent.Confirm) } returns GOOGLE_NONCE
        coEvery { meGoogleAndroid(any()) } returns MeGoogleOutcome.Confirmed(confirmedUntil)
    }
    private val google = FakeGoogleClient()
    private val activity = anyActivity()

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

    private fun TestScope.coordinator(): ConfirmationCoordinator {
        Dispatchers.setMain(StandardTestDispatcher(testScheduler))
        return ConfirmationCoordinator(repository, google = google)
    }

    private val googleRequired =
        ApiException(ApiError.Defined("CONFIRMATION_REQUIRED", 403, buildJsonObject { put("factor", "google") }))

    /** A run() that throws CONFIRMATION_REQUIRED { factor: google } on its first call, then returns "done". */
    private class Run(private val error: ApiException) {
        val calls = AtomicInteger(0)
        val block: suspend () -> String = {
            if (calls.incrementAndGet() == 1) throw error
            "done"
        }
    }

    /** Starts withConfirmation on a new Run and waits for the Google sheet. */
    private suspend fun TestScope.asking(coordinator: ConfirmationCoordinator, run: Run) =
        async { runCatching { coordinator.withConfirmation(run.block) } }.also {
            assertEquals(ConfirmFactor.Google, coordinator.request.first { it != null })
        }

    private fun noLinkCall() = coVerify(exactly = 0) { repository.meGoogleAndroid(any()) }

    // ---- TP-6.33 (a) ----

    @Test
    fun `TP-6_33 (a) run throws CONFIRMATION_REQUIRED google - request Google`() = runTest {
        val coordinator = coordinator()
        val run = Run(googleRequired)

        val outcome = asking(coordinator, run)

        assertEquals(ConfirmFactor.Google, coordinator.request.value)
        assertEquals(1, run.calls.get())
        coordinator.cancel()
        assertNull(outcome.await().getOrThrow())
    }

    @Test
    fun `TP-6_33 (a) submitGoogle with the fake answering Cancelled - the sheet stays, no message, meGoogleAndroid not called`() = runTest {
        val coordinator = coordinator()
        google.answer = { GoogleCredentialResult.Cancelled }
        val outcome = asking(coordinator, Run(googleRequired))

        coordinator.submitGoogle(activity)
        advanceUntilIdle()

        assertEquals(1, google.calls.size)
        assertEquals(ConfirmFactor.Google, coordinator.request.value)
        assertNull(coordinator.form.value.formError)
        assertNull(coordinator.form.value.error)
        assertFalse(coordinator.form.value.busy)
        assertFalse("still waiting", outcome.isCompleted)
        noLinkCall()
        coordinator.cancel()
        assertNull(outcome.await().getOrThrow())
    }

    @Test
    fun `TP-6_33 (a) submitGoogle with NoAccount, then Failed - formError error_google_signin_failed each time, the sheet open`() = runTest {
        val coordinator = coordinator()
        val outcome = asking(coordinator, Run(googleRequired))
        val failed = UiText(R.string.error_google_signin_failed)

        google.answer = { GoogleCredentialResult.NoAccount }
        coordinator.submitGoogle(activity)
        advanceUntilIdle()
        val afterNoAccount = coordinator.form.value.formError
        google.answer = { GoogleCredentialResult.Failed }
        coordinator.submitGoogle(activity)
        advanceUntilIdle()

        assertEquals(failed, afterNoAccount)
        assertEquals(failed, coordinator.form.value.formError)
        assertEquals(ConfirmFactor.Google, coordinator.request.value)
        assertFalse(coordinator.form.value.busy)
        noLinkCall()
        coordinator.cancel()
        assertNull(outcome.await().getOrThrow())
    }

    @Test
    fun `TP-6_33 (a) submitGoogle with Token(t) and meGoogleAndroid Confirmed - googleNonce(Confirm) then meGoogleAndroid(t), the sheet closes, run once more, its result returned`() =
        runTest {
            val coordinator = coordinator()
            google.answer = { GoogleCredentialResult.Token("t") }
            val run = Run(googleRequired)
            val outcome = asking(coordinator, run)

            coordinator.submitGoogle(activity)

            assertEquals("done", outcome.await().getOrThrow())
            coVerifyOrder {
                repository.googleNonce(GoogleIntent.Confirm)
                repository.meGoogleAndroid("t")
            }
            assertEquals(listOf(FakeGoogleClient.Call(GOOGLE_NONCE, oneTap = false)), google.calls)
            assertEquals(2, run.calls.get())
            assertNull(coordinator.request.first { it == null })
        }

    @Test
    fun `TP-6_33 (a) Token with meGoogleAndroid throwing GOOGLE_ACCOUNT_MISMATCH {email g@x_com} - formError with the email, the sheet open`() =
        runTest {
            val mismatch = ApiError.Defined("GOOGLE_ACCOUNT_MISMATCH", 400, buildJsonObject { put("email", "g@x.com") })
            coEvery { repository.meGoogleAndroid("t") } throws ApiException(mismatch)
            google.answer = { GoogleCredentialResult.Token("t") }
            val coordinator = coordinator()
            val run = Run(googleRequired)
            val outcome = asking(coordinator, run)

            coordinator.submitGoogle(activity)
            advanceUntilIdle()

            val formError = coordinator.form.value.formError
            assertEquals(IdentityErrorMessages.forError(mismatch, Operation.Read), formError)
            assertEquals(R.string.error_google_account_mismatch, formError?.resId)
            assertTrue("the email is in the text", formError?.args.orEmpty().any { it.toString().contains("g@x.com") })
            assertEquals(ConfirmFactor.Google, coordinator.request.value)
            assertEquals(1, run.calls.get())
            assertFalse(outcome.isCompleted)
            coordinator.cancel()
            assertNull(outcome.await().getOrThrow())
        }

    @Test
    fun `TP-6_33 (a) requestConfirmation(Google), then Token - true`() = runTest {
        val coordinator = coordinator()
        google.answer = { GoogleCredentialResult.Token("t") }

        val asked = async { coordinator.requestConfirmation(ConfirmFactor.Google) }
        assertEquals(ConfirmFactor.Google, coordinator.request.first { it != null })
        coordinator.submitGoogle(activity)

        assertTrue(asked.await())
        coVerify(exactly = 1) { repository.meGoogleAndroid("t") }
        assertNull(coordinator.request.first { it == null })
    }

    @Test
    fun `TP-6_33x requestConfirmation(Google), then cancel - false, no Google call`() = runTest {
        val coordinator = coordinator()

        val asked = async { coordinator.requestConfirmation(ConfirmFactor.Google) }
        coordinator.request.first { it != null }
        coordinator.cancel()

        assertFalse(asked.await())
        assertTrue(google.calls.isEmpty())
    }

    @Test
    fun `TP-6_33 (a) a second submitGoogle while busy - ignored (one nonce request, one Credential Manager call)`() = runTest {
        val coordinator = coordinator()
        google.answer = { GoogleCredentialResult.Token("t") }
        google.hold()
        val outcome = asking(coordinator, Run(googleRequired))

        coordinator.submitGoogle(activity)
        coordinator.form.first { it.busy }
        coordinator.submitGoogle(activity)
        advanceUntilIdle()
        google.release()

        assertEquals("done", outcome.await().getOrThrow())
        coVerify(exactly = 1) { repository.googleNonce(GoogleIntent.Confirm) }
        coVerify(exactly = 1) { repository.meGoogleAndroid("t") }
        assertEquals(1, google.calls.size)
    }

    @Test
    fun `TP-6_33x submitGoogle while no Google sheet is asked - ignored`() = runTest {
        val coordinator = coordinator()

        coordinator.submitGoogle(activity)
        advanceUntilIdle()

        assertTrue(google.calls.isEmpty())
        coVerify(exactly = 0) { repository.googleNonce(any()) }
    }

    @Test
    fun `TP-6_33 Token with meGoogleAndroid answering Linked - ApiError Unknown's read text (A-124), the sheet open`() = runTest {
        coEvery { repository.meGoogleAndroid("t") } returns MeGoogleOutcome.Linked
        google.answer = { GoogleCredentialResult.Token("t") }
        val coordinator = coordinator()
        val outcome = asking(coordinator, Run(googleRequired))

        coordinator.submitGoogle(activity)
        advanceUntilIdle()

        assertEquals(IdentityErrorMessages.forError(ApiError.Unknown, Operation.Read), coordinator.form.value.formError)
        assertEquals(ConfirmFactor.Google, coordinator.request.value)
        assertFalse(coordinator.form.value.busy)
        assertFalse(outcome.isCompleted)
        coordinator.cancel()
        assertNull(outcome.await().getOrThrow())
    }

    @Test
    fun `TP-6_33x submit() on the Google sheet does nothing`() = runTest {
        val coordinator = coordinator()
        val outcome = asking(coordinator, Run(googleRequired))

        coordinator.submit()
        advanceUntilIdle()

        coVerify(exactly = 0) { repository.confirm(any(), any(), any()) }
        assertTrue(google.calls.isEmpty())
        assertEquals(ConfirmFactor.Google, coordinator.request.value)
        coordinator.cancel()
        assertNull(outcome.await().getOrThrow())
    }
}
