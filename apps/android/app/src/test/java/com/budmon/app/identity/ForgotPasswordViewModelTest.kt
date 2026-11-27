// F-210 ForgotPasswordViewModel (identity LLD §8.2's S-5 signatures, A-113). TP-5.13 rows (a) to
// (d), plus TP-5.13x. The screens are ui/ForgotPasswordScreensTest.
// Setup per TP-5.13: a MockK AuthRepository; Dispatchers.setMain(StandardTestDispatcher(scheduler))
// with the scheduler's timeSource as the view model's TimeSource, so the 60 s countdown runs on
// virtual time. advanceTimeBy stops before tasks due at its end, so each step then calls runCurrent.
// `state` is read as a plain property (A-103's rule).
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
package com.budmon.app.identity

import com.budmon.app.R
import com.budmon.app.core.error.Operation
import com.budmon.app.core.network.ApiError
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.just
import io.mockk.mockk
import io.mockk.runs
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
class ForgotPasswordViewModelTest {
    private val repository = mockk<AuthRepository> {
        coEvery { requestPasswordReset(any()) } just runs
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

    private fun TestScope.viewModel(): ForgotPasswordViewModel {
        Dispatchers.setMain(StandardTestDispatcher(testScheduler))
        return ForgotPasswordViewModel(repository, testScheduler.timeSource)
    }

    /** Moves virtual time on by [by] and runs what is due at the new time. */
    private fun TestScope.wait(by: Duration) {
        advanceTimeBy(by)
        runCurrent()
    }

    /** start(email), submit(), and the request answered: the sent state at virtual time now. */
    private fun TestScope.sent(email: String = "a@x.test"): ForgotPasswordViewModel {
        val vm = viewModel()
        vm.start(email)
        vm.submit()
        runCurrent()
        assertEquals(email, vm.state.sentTo)
        return vm
    }

    private val rateLimited = ApiError.Defined("RATE_LIMITED", 429, buildJsonObject { put("retryAfterSeconds", 60) })

    private fun calls(n: Int) = coVerify(exactly = n) { repository.requestPasswordReset(any()) }

    // ---- (a) submit ----

    @Test
    fun `TP-5_13 (a) start(' a@x_test '), submit() - requestPasswordReset(a@x_test) once, sentTo a@x_test, resendIn 60`() = runTest {
        val vm = viewModel()

        vm.start(" a@x.test ")
        vm.submit()
        runCurrent()

        coVerify(exactly = 1) { repository.requestPasswordReset("a@x.test") }
        calls(1)
        assertEquals("a@x.test", vm.state.sentTo)
        assertEquals(60, vm.state.resendIn)
        assertEquals(false, vm.state.busy)
        assertNull(vm.state.formError)
    }

    @Test
    fun `TP-5_13x start(' a@x_test ') - the email prefilled trimmed, a fresh form`() = runTest {
        val vm = viewModel()

        vm.start(" a@x.test ")

        assertEquals(ForgotPasswordState(email = "a@x.test"), vm.state)
    }

    @Test
    fun `TP-5_13x submit() while the request runs - busy, then one call`() = runTest {
        coEvery { repository.requestPasswordReset(any()) } coAnswers { delay(1_000) }
        val vm = viewModel()
        vm.start("a@x.test")

        vm.submit()
        runCurrent()
        assertEquals("busy while the request runs", true, vm.state.busy)
        vm.submit()
        wait(1.seconds)

        calls(1)
        assertEquals("a@x.test", vm.state.sentTo)
        assertEquals(false, vm.state.busy)
    }

    @Test
    fun `TP-5_13x submit() in the sent state - ignored, no second call`() = runTest {
        val vm = sent()

        vm.submit()
        runCurrent()

        calls(1)
        assertEquals(60, vm.state.resendIn)
    }

    // ---- (b) the countdown and resend ----

    @Test
    fun `TP-5_13 (b) resend() at once - no call, after 30 s resendIn 30, after 60 s 0, resend() - a second call and resendIn 60`() = runTest {
        val vm = sent()

        vm.resend()
        runCurrent()
        calls(1)

        wait(30.seconds)
        assertEquals(30, vm.state.resendIn)
        vm.resend()
        runCurrent()
        calls(1)

        wait(30.seconds)
        assertEquals(0, vm.state.resendIn)

        vm.resend()
        runCurrent()

        coVerify(exactly = 2) { repository.requestPasswordReset("a@x.test") }
        assertEquals(60, vm.state.resendIn)
        assertEquals("a@x.test", vm.state.sentTo)
    }

    @Test
    fun `TP-5_13x the countdown reads every whole second - 59 after 1 s, 1 after 59 s, never below 0`() = runTest {
        val vm = sent()

        wait(1.seconds)
        assertEquals(59, vm.state.resendIn)
        wait(58.seconds)
        assertEquals(1, vm.state.resendIn)
        wait(1.seconds)
        assertEquals(0, vm.state.resendIn)
        wait(10.seconds)
        assertEquals(0, vm.state.resendIn)
    }

    @Test
    fun `TP-5_13x the countdown after a resend restarts from the resend - 30 s later it reads 30`() = runTest {
        val vm = sent()
        wait(60.seconds)
        vm.resend()
        runCurrent()

        wait(30.seconds)

        assertEquals(30, vm.state.resendIn)
    }

    @Test
    fun `TP-5_13x start() in the sent state - a fresh form with the email, the countdown stopped`() = runTest {
        val vm = sent()

        vm.start("b@x.test")
        wait(5.seconds)

        assertEquals(ForgotPasswordState(email = "b@x.test"), vm.state)
    }

    @Test
    fun `TP-5_13x resend() while a resend runs - one more call`() = runTest {
        val vm = sent()
        wait(60.seconds)
        coEvery { repository.requestPasswordReset(any()) } coAnswers { delay(1_000) }

        vm.resend()
        runCurrent()
        assertEquals("busy while the request runs", true, vm.state.busy)
        vm.resend()
        wait(1.seconds)

        calls(2)
        assertEquals(false, vm.state.busy)
    }

    // ---- (c) client rules ----

    @Test
    fun `TP-5_13 (c) submit() with '' - emailError form_email_required, no call`() = runTest {
        val vm = viewModel()

        vm.submit()
        runCurrent()

        assertEquals(R.string.form_email_required, vm.state.emailError)
        assertNull(vm.state.sentTo)
        calls(0)
    }

    @Test
    fun `TP-5_13 (c) submit() with 'ax' - emailError form_email_invalid, no call`() = runTest {
        val vm = viewModel()
        vm.onEmailChange("ax")

        vm.submit()
        runCurrent()

        assertEquals(R.string.form_email_invalid, vm.state.emailError)
        assertNull(vm.state.sentTo)
        calls(0)
    }

    @Test
    fun `TP-5_13x submit() with '   ' - form_email_required (trimmed blank), no call`() = runTest {
        val vm = viewModel()
        vm.onEmailChange("   ")

        vm.submit()
        runCurrent()

        assertEquals(R.string.form_email_required, vm.state.emailError)
        calls(0)
    }

    @Test
    fun `TP-5_13x onEmailChange after an error - email set, emailError and formError cleared`() = runTest {
        coEvery { repository.requestPasswordReset(any()) } throws ApiException(ApiError.Network)
        val vm = viewModel()
        vm.submit()
        runCurrent()
        vm.onEmailChange("a@x.test")
        vm.submit()
        runCurrent()
        assertEquals(IdentityErrorMessages.forError(ApiError.Network, Operation.Mutation), vm.state.formError)

        vm.onEmailChange("b@x.test")

        assertEquals("b@x.test", vm.state.email)
        assertNull(vm.state.emailError)
        assertNull(vm.state.formError)
    }

    // ---- (d) errors ----

    @Test
    fun `TP-5_13 (d) requestPasswordReset throwing RATE_LIMITED - formError the platform's text, busy false, still the form`() = runTest {
        coEvery { repository.requestPasswordReset(any()) } throws ApiException(rateLimited)
        val vm = viewModel()
        vm.start("a@x.test")

        vm.submit()
        runCurrent()

        assertEquals(IdentityErrorMessages.forError(rateLimited, Operation.Mutation), vm.state.formError)
        assertEquals(false, vm.state.busy)
        assertNull(vm.state.sentTo)
        assertEquals("a@x.test", vm.state.email)
    }

    @Test
    fun `TP-5_13 (d) requestPasswordReset throwing Network - formError the platform's text, busy false, still the form`() = runTest {
        coEvery { repository.requestPasswordReset(any()) } throws ApiException(ApiError.Network)
        val vm = viewModel()
        vm.start("a@x.test")

        vm.submit()
        runCurrent()

        assertEquals(IdentityErrorMessages.forError(ApiError.Network, Operation.Mutation), vm.state.formError)
        assertEquals(false, vm.state.busy)
        assertNull(vm.state.sentTo)
    }

    @Test
    fun `TP-5_13 (d) requestPasswordReset throwing IllegalStateException - formError ApiError Unknown's text, busy false, still the form`() = runTest {
        coEvery { repository.requestPasswordReset(any()) } throws IllegalStateException("unexpected")
        val vm = viewModel()
        vm.start("a@x.test")

        vm.submit()
        runCurrent()

        assertEquals(IdentityErrorMessages.forError(ApiError.Unknown, Operation.Mutation), vm.state.formError)
        assertEquals(false, vm.state.busy)
        assertNull(vm.state.sentTo)
    }

    @Test
    fun `TP-5_13 (d) a failed resend() at 0 - formError set, still the sent state, resendIn stays 0`() = runTest {
        val vm = sent()
        wait(60.seconds)
        coEvery { repository.requestPasswordReset(any()) } throws ApiException(rateLimited)

        vm.resend()
        runCurrent()
        wait(5.seconds)

        calls(2)
        assertEquals(IdentityErrorMessages.forError(rateLimited, Operation.Mutation), vm.state.formError)
        assertEquals("a@x.test", vm.state.sentTo)
        assertEquals(0, vm.state.resendIn)
        assertEquals(false, vm.state.busy)
    }
}
