// F-214 SecurityViewModel's change password and F-216's requestConfirmation (identity LLD §8.2's S-5
// signatures, A-113; HLD J-17: the step-up before the form). TP-5.16 rows (a) to (d), plus TP-5.16x.
// The sheet and the password section are ui/ChangePasswordScreensTest.
// Setup per TP-5.16: a MockK AuthRepository; the real ConfirmationCoordinator around it; a recording
// onMeUpdated; Dispatchers.setMain(StandardTestDispatcher) so viewModelScope runs on virtual time.
// The step-up is answered through the coordinator as its sheet would (onValueChange, submit, cancel).
// requestConfirmation callers launch in the test scope: advanceUntilIdle skips backgroundScope tasks.
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
package com.budmon.app.identity

import com.budmon.app.R
import com.budmon.app.core.error.Operation
import com.budmon.app.core.error.UiText
import com.budmon.app.core.network.ApiError
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.time.Instant

private const val NEW_PASSWORD = "copper lantern meadow"
private const val CURRENT_PASSWORD = "violet staircase umbrella"

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
class SecurityViewModelChangePasswordTest {
    private val confirmedUntil = Instant.parse("2026-11-15T10:20:00Z")

    /** A password user without two-step whose step-up is fresh. */
    private val confirmed = ME.copy(
        hasPassword = true,
        passwordUpdatedAt = Instant.parse("2026-11-01T10:00:00Z"),
        confirmedUntil = confirmedUntil,
    )
    private val stale = confirmed.copy(confirmedUntil = null)

    private val repository = mockk<AuthRepository> {
        coEvery { getMe() } returns confirmed
        coEvery { changePassword(any(), any()) } returns 2
        coEvery { confirm(any(), any(), any()) } returns confirmedUntil
    }

    /** Every me passed to onMeUpdated, in order. */
    private val updates = mutableListOf<Me>()
    private val onMeUpdated: (Me) -> Unit = { updates += it }

    private lateinit var coordinator: ConfirmationCoordinator

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

    private fun TestScope.viewModel(): SecurityViewModel {
        Dispatchers.setMain(StandardTestDispatcher(testScheduler))
        coordinator = ConfirmationCoordinator(repository)
        return SecurityViewModel(repository, coordinator)
    }

    private fun failure(key: String, status: Int, data: JsonObject? = null) = ApiException(ApiError.Defined(key, status, data))

    private val passwordRequired =
        failure("CONFIRMATION_REQUIRED", 403, buildJsonObject { put("factor", "password") })

    private val SecurityViewModel.form: ChangePasswordFormState? get() = state.changePassword

    /** Opens the sheet (getMe answering [me], no step-up needed) and types [password]. */
    private fun TestScope.opened(vm: SecurityViewModel, password: String = NEW_PASSWORD) {
        vm.openChangePassword(onMeUpdated)
        advanceUntilIdle()
        assertNotNull("the sheet shows", vm.form)
        vm.onNewPasswordChange(password)
    }

    /** Answers the open step-up with the password, as the sheet's Confirm does. */
    private fun TestScope.confirmStepUp() {
        coordinator.onValueChange(CURRENT_PASSWORD)
        coordinator.submit()
        advanceUntilIdle()
    }

    private fun noChange() = coVerify(exactly = 0) { repository.changePassword(any(), any()) }

    // ---- (a) openChangePassword: the step-up before the form ----

    @Test
    fun `TP-5_16 (a) openChangePassword with confirmedUntil set - the sheet, no step-up request, onMeUpdated(me)`() = runTest {
        val vm = viewModel()

        vm.openChangePassword(onMeUpdated)
        advanceUntilIdle()

        assertEquals(ChangePasswordFormState(), vm.form)
        assertNull(coordinator.request.value)
        coVerify(exactly = 0) { repository.confirm(any(), any(), any()) }
        coVerify(exactly = 1) { repository.getMe() }
        assertEquals(listOf(confirmed), updates)
        assertFalse(vm.state.opening)
    }

    @Test
    fun `TP-5_16 (a) openChangePassword with confirmedUntil null and two-step off, then the step-up cancelled - request Password, then no sheet`() =
        runTest {
            coEvery { repository.getMe() } returns stale
            val vm = viewModel()

            vm.openChangePassword(onMeUpdated)
            advanceUntilIdle()
            assertEquals(ConfirmFactor.Password, coordinator.request.value)
            assertNull("no sheet before the step-up", vm.form)
            coordinator.cancel()
            advanceUntilIdle()

            assertNull(vm.form)
            assertNull(coordinator.request.value)
            assertNull(vm.state.message)
            assertEquals(listOf(stale), updates)
            assertFalse(vm.state.opening)
            noChange()
        }

    @Test
    fun `TP-5_16 (a) openChangePassword with confirmedUntil null, then the step-up confirmed - the sheet`() = runTest {
        coEvery { repository.getMe() } returns stale
        val vm = viewModel()

        vm.openChangePassword(onMeUpdated)
        advanceUntilIdle()
        confirmStepUp()

        coVerify(exactly = 1) { repository.confirm(CURRENT_PASSWORD, null, null) }
        assertEquals(ChangePasswordFormState(), vm.form)
        assertNull(coordinator.request.value)
        assertEquals(listOf(stale), updates)
        assertFalse(vm.state.opening)
        noChange()
    }

    @Test
    fun `TP-5_16 (a) openChangePassword with confirmedUntil null and two-step on - request TwoStep`() = runTest {
        coEvery { repository.getMe() } returns stale.copy(twoStepEnabled = true, recoveryCodesLeft = 10)
        val vm = viewModel()

        vm.openChangePassword(onMeUpdated)
        advanceUntilIdle()

        assertEquals(ConfirmFactor.TwoStep, coordinator.request.value)
        assertNull(vm.form)
        coordinator.cancel()
        advanceUntilIdle()
        assertNull(vm.form)
    }

    @Test
    fun `TP-5_16 (a) openChangePassword with hasPassword false - no sheet, no step-up, onMeUpdated(me)`() = runTest {
        val googleOnly = ME.copy(hasPassword = false, passwordUpdatedAt = null, confirmedUntil = null)
        coEvery { repository.getMe() } returns googleOnly
        val vm = viewModel()

        vm.openChangePassword(onMeUpdated)
        advanceUntilIdle()

        assertNull(vm.form)
        assertNull(coordinator.request.value)
        assertEquals(listOf(googleOnly), updates)
        assertNull(vm.state.message)
        assertFalse(vm.state.opening)
    }

    @Test
    fun `TP-5_16 (a) openChangePassword with getMe throwing Network - message the read text, no sheet, no onMeUpdated`() = runTest {
        coEvery { repository.getMe() } throws ApiException(ApiError.Network)
        val vm = viewModel()

        vm.openChangePassword(onMeUpdated)
        advanceUntilIdle()

        assertEquals(IdentityErrorMessages.forError(ApiError.Network, Operation.Read), vm.state.message)
        assertNull(vm.form)
        assertNull(coordinator.request.value)
        assertTrue(updates.isEmpty())
        assertFalse(vm.state.opening)
    }

    @Test
    fun `TP-5_16x openChangePassword while opening - opening true, a second call ignored (one getMe)`() = runTest {
        coEvery { repository.getMe() } coAnswers {
            delay(1_000)
            confirmed
        }
        val vm = viewModel()

        vm.openChangePassword(onMeUpdated)
        runCurrent()
        assertTrue("opening while me is read", vm.state.opening)
        vm.openChangePassword(onMeUpdated)
        advanceUntilIdle()

        coVerify(exactly = 1) { repository.getMe() }
        assertEquals(ChangePasswordFormState(), vm.form)
        assertFalse(vm.state.opening)
    }

    @Test
    fun `TP-5_16x openChangePassword while the sheet shows - ignored, the typed password kept`() = runTest {
        val vm = viewModel()
        opened(vm)

        vm.openChangePassword(onMeUpdated)
        advanceUntilIdle()

        coVerify(exactly = 1) { repository.getMe() }
        assertEquals(NEW_PASSWORD, vm.form?.password)
    }

    // ---- (b) submitChangePassword: client rules and success ----

    @Test
    fun `TP-5_16 (b) submitChangePassword with 'short' - error password_too_short, no call`() = runTest {
        val vm = viewModel()
        opened(vm, "short")

        vm.submitChangePassword(onMeUpdated)
        advanceUntilIdle()

        assertEquals(R.string.password_too_short, vm.form?.error)
        assertEquals("short", vm.form?.password)
        noChange()
    }

    @Test
    fun `TP-5_16x submitChangePassword counts code points - 11 emoji (22 chars) too short, 129 chars too long, no call`() = runTest {
        val vm = viewModel()
        val emoji = "😀"
        opened(vm, emoji.repeat(11))

        vm.submitChangePassword(onMeUpdated)
        advanceUntilIdle()
        assertEquals(R.string.password_too_short, vm.form?.error)

        vm.onNewPasswordChange("a".repeat(129))
        vm.submitChangePassword(onMeUpdated)
        advanceUntilIdle()
        assertEquals(R.string.password_too_long, vm.form?.error)
        noChange()
    }

    @Test
    fun `TP-5_16x submitChangePassword with 12 emoji (12 code points) and with 128 chars - sent`() = runTest {
        val vm = viewModel()
        val twelve = "😀".repeat(12)
        opened(vm, twelve)

        vm.submitChangePassword(onMeUpdated)
        advanceUntilIdle()
        coVerify(exactly = 1) { repository.changePassword(twelve, true) }

        opened(vm, "a".repeat(128))
        vm.submitChangePassword(onMeUpdated)
        advanceUntilIdle()
        coVerify(exactly = 1) { repository.changePassword("a".repeat(128), true) }
    }

    @Test
    fun `TP-5_16 (b) a good password with signOutOthers false - changePassword(pw, false), the sheet gone, message password_changed, getMe after`() =
        runTest {
            val vm = viewModel()
            opened(vm)
            vm.onSignOutOthersChange(false)

            vm.submitChangePassword(onMeUpdated)
            advanceUntilIdle()

            coVerify(exactly = 1) { repository.changePassword(NEW_PASSWORD, false) }
            coVerify(exactly = 1) { repository.changePassword(any(), any()) }
            assertNull(vm.form)
            assertEquals(UiText(R.string.password_changed), vm.state.message)
            coVerify(exactly = 2) { repository.getMe() }
            assertEquals(listOf(confirmed, confirmed), updates)
        }

    @Test
    fun `TP-5_16 (b) a good password with signOutOthers true - changePassword(pw, true), message password_changed_others, getMe after`() =
        runTest {
            val vm = viewModel()
            opened(vm)
            assertEquals("ticked on open", true, vm.form?.signOutOthers)

            vm.submitChangePassword(onMeUpdated)
            advanceUntilIdle()

            coVerify(exactly = 1) { repository.changePassword(NEW_PASSWORD, true) }
            assertNull(vm.form)
            assertEquals(UiText(R.string.password_changed_others), vm.state.message)
            coVerify(exactly = 2) { repository.getMe() }
            assertEquals(listOf(confirmed, confirmed), updates)
        }

    @Test
    fun `TP-5_16x submitChangePassword twice while busy - one changePassword call`() = runTest {
        coEvery { repository.changePassword(any(), any()) } coAnswers {
            delay(1_000)
            2
        }
        val vm = viewModel()
        opened(vm)

        vm.submitChangePassword(onMeUpdated)
        runCurrent()
        assertEquals("busy while the request runs", true, vm.form?.busy)
        vm.submitChangePassword(onMeUpdated)
        advanceUntilIdle()

        coVerify(exactly = 1) { repository.changePassword(any(), any()) }
        assertNull(vm.form)
    }

    @Test
    fun `TP-5_16x dismissChangePassword - the sheet gone, ignored while busy`() = runTest {
        coEvery { repository.changePassword(any(), any()) } coAnswers {
            delay(1_000)
            2
        }
        val vm = viewModel()
        opened(vm)
        vm.dismissChangePassword()
        assertNull(vm.form)

        opened(vm)
        vm.submitChangePassword(onMeUpdated)
        runCurrent()
        vm.dismissChangePassword()

        assertEquals("ignored while busy", true, vm.form?.busy)
        advanceUntilIdle()
    }

    @Test
    fun `TP-5_16x onNewPasswordChange after an error - password set, error and formError cleared`() = runTest {
        val vm = viewModel()
        opened(vm, "short")
        vm.submitChangePassword(onMeUpdated)
        advanceUntilIdle()
        assertEquals(R.string.password_too_short, vm.form?.error)

        vm.onNewPasswordChange(NEW_PASSWORD)

        assertEquals(NEW_PASSWORD, vm.form?.password)
        assertNull(vm.form?.error)
        assertNull(vm.form?.formError)
    }

    @Test
    fun `TP-5_16x ChangePasswordFormState's toString omits the password`() {
        val form = ChangePasswordFormState(password = NEW_PASSWORD)

        assertFalse(form.toString().contains(NEW_PASSWORD))
    }

    // ---- (c) a step-up that lapsed while typing ----

    @Test
    fun `TP-5_16 (c) changePassword throwing CONFIRMATION_REQUIRED password, then the step-up cancelled - the sheet kept with the password, no message, one call`() =
        runTest {
            coEvery { repository.changePassword(any(), any()) } throws passwordRequired
            val vm = viewModel()
            opened(vm)

            vm.submitChangePassword(onMeUpdated)
            advanceUntilIdle()
            assertEquals(ConfirmFactor.Password, coordinator.request.value)
            coordinator.cancel()
            advanceUntilIdle()

            val form = vm.form
            assertNotNull("the sheet stays", form)
            assertEquals(NEW_PASSWORD, form!!.password)
            assertEquals(true, form.signOutOthers)
            assertEquals(false, form.busy)
            assertNull(form.error)
            assertNull(form.formError)
            assertNull(vm.state.message)
            coVerify(exactly = 1) { repository.changePassword(any(), any()) }
        }

    @Test
    fun `TP-5_16 (c) changePassword throwing CONFIRMATION_REQUIRED, then the step-up confirmed - changePassword called twice with the same values, then success`() =
        runTest {
            var runs = 0
            coEvery { repository.changePassword(any(), any()) } coAnswers {
                runs += 1
                if (runs == 1) throw passwordRequired
                2
            }
            val vm = viewModel()
            opened(vm)

            vm.submitChangePassword(onMeUpdated)
            advanceUntilIdle()
            assertEquals(ConfirmFactor.Password, coordinator.request.value)
            confirmStepUp()

            coVerify(exactly = 2) { repository.changePassword(NEW_PASSWORD, true) }
            coVerify(exactly = 2) { repository.changePassword(any(), any()) }
            assertNull(vm.form)
            assertEquals(UiText(R.string.password_changed_others), vm.state.message)
        }

    // ---- (d) errors ----

    @Test
    fun `TP-5_16 (d) PASSWORD_REUSED - error password_reused, the password kept, busy false`() = runTest {
        coEvery { repository.changePassword(any(), any()) } throws failure("PASSWORD_REUSED", 400)
        val vm = viewModel()
        opened(vm)

        vm.submitChangePassword(onMeUpdated)
        advanceUntilIdle()

        assertEquals(R.string.password_reused, vm.form?.error)
        assertEquals(NEW_PASSWORD, vm.form?.password)
        assertEquals(false, vm.form?.busy)
        assertNull(vm.state.message)
    }

    @Test
    fun `TP-5_16 (d) PASSWORD_TOO_WEAK common - error password_common, the password kept`() = runTest {
        coEvery { repository.changePassword(any(), any()) } throws
            failure("PASSWORD_TOO_WEAK", 400, buildJsonObject { put("reason", "common") })
        val vm = viewModel()
        opened(vm)

        vm.submitChangePassword(onMeUpdated)
        advanceUntilIdle()

        assertEquals(R.string.password_common, vm.form?.error)
        assertEquals(NEW_PASSWORD, vm.form?.password)
        assertEquals(false, vm.form?.busy)
    }

    @Test
    fun `TP-5_16x PASSWORD_TOO_WEAK too_short, too_long, contains_email - their texts, as InviteViewModel maps them`() = runTest {
        val vm = viewModel()
        opened(vm)
        val reasons = mapOf(
            "too_short" to R.string.password_too_short,
            "too_long" to R.string.password_too_long,
            "contains_email" to R.string.password_contains_email,
        )

        for ((reason, expected) in reasons) {
            coEvery { repository.changePassword(any(), any()) } throws
                failure("PASSWORD_TOO_WEAK", 400, buildJsonObject { put("reason", reason) })
            vm.submitChangePassword(onMeUpdated)
            advanceUntilIdle()

            assertEquals(reason, expected, vm.form?.error)
            assertEquals(NEW_PASSWORD, vm.form?.password)
        }
    }

    @Test
    fun `TP-5_16 (d) PASSWORD_REQUIRED - the sheet gone, getMe called, no message`() = runTest {
        coEvery { repository.changePassword(any(), any()) } throws failure("PASSWORD_REQUIRED", 409)
        val vm = viewModel()
        opened(vm)

        vm.submitChangePassword(onMeUpdated)
        advanceUntilIdle()

        assertNull(vm.form)
        coVerify(exactly = 2) { repository.getMe() }
        assertEquals(listOf(confirmed, confirmed), updates)
        assertNull(vm.state.message)
    }

    @Test
    fun `TP-5_16 (d) RATE_LIMITED - formError the platform's text for a write, the password kept, busy false`() = runTest {
        val limited = ApiError.Defined("RATE_LIMITED", 429, buildJsonObject { put("retryAfterSeconds", 60) })
        coEvery { repository.changePassword(any(), any()) } throws ApiException(limited)
        val vm = viewModel()
        opened(vm)

        vm.submitChangePassword(onMeUpdated)
        advanceUntilIdle()

        assertEquals(IdentityErrorMessages.forError(limited, Operation.Mutation), vm.form?.formError)
        assertNull(vm.form?.error)
        assertEquals(NEW_PASSWORD, vm.form?.password)
        assertEquals(false, vm.form?.busy)
        assertNull(vm.state.message)
    }

    @Test
    fun `TP-5_16x changePassword throwing IllegalStateException - formError ApiError Unknown's text, the password kept`() = runTest {
        coEvery { repository.changePassword(any(), any()) } throws IllegalStateException("unexpected")
        val vm = viewModel()
        opened(vm)

        vm.submitChangePassword(onMeUpdated)
        advanceUntilIdle()

        assertEquals(IdentityErrorMessages.forError(ApiError.Unknown, Operation.Mutation), vm.form?.formError)
        assertEquals(NEW_PASSWORD, vm.form?.password)
        assertEquals(false, vm.form?.busy)
    }

    // ---- F-216 requestConfirmation (A-113) ----

    @Test
    fun `TP-5_16x requestConfirmation(Password) - the sheet's request, true once me-confirm succeeds`() = runTest {
        viewModel()
        var outcome: Boolean? = null

        launch { outcome = coordinator.requestConfirmation(ConfirmFactor.Password) }
        advanceUntilIdle()
        assertEquals(ConfirmFactor.Password, coordinator.request.value)
        confirmStepUp()

        assertEquals(true, outcome)
        assertNull(coordinator.request.value)
    }

    @Test
    fun `TP-5_16x requestConfirmation cancelled - false, Google asks like the other factors (A-123), cancelled - false`() = runTest {
        viewModel()
        var cancelled: Boolean? = null
        var google: Boolean? = null

        launch { cancelled = coordinator.requestConfirmation(ConfirmFactor.TwoStep) }
        advanceUntilIdle()
        assertEquals(ConfirmFactor.TwoStep, coordinator.request.value)
        coordinator.cancel()
        advanceUntilIdle()
        assertEquals(false, cancelled)

        launch { google = coordinator.requestConfirmation(ConfirmFactor.Google) }
        advanceUntilIdle()
        assertEquals(ConfirmFactor.Google, coordinator.request.value)
        coordinator.cancel()
        advanceUntilIdle()

        assertEquals(false, google)
        assertNull(coordinator.request.value)
        coVerify(exactly = 0) { repository.confirm(any(), any(), any()) }
    }

    @Test
    fun `TP-5_16x requestConfirmation while the sheet is open - joins it - one request, both true after one confirm`() = runTest {
        viewModel()
        val outcomes = mutableListOf<Boolean>()

        launch { outcomes += coordinator.requestConfirmation(ConfirmFactor.Password) }
        advanceUntilIdle()
        launch { outcomes += coordinator.requestConfirmation(ConfirmFactor.TwoStep) }
        advanceUntilIdle()
        assertEquals("the open sheet is kept", ConfirmFactor.Password, coordinator.request.value)
        confirmStepUp()

        assertEquals(listOf(true, true), outcomes)
        coVerify(exactly = 1) { repository.confirm(any(), any(), any()) }
    }
}
