// F-214 SecurityViewModel's S-6 paths (identity LLD §8.2's S-6 block, A-123; HLD J-18 to J-20):
// - Add a password (openAddPassword, submitAddPassword): TP-6.40's view-model rows, plus TP-6.40x.
// - The Google section (connectGoogle, openDisconnectGoogle, confirmDisconnectGoogle): TP-6.41's
//   Security rows, plus TP-6.41x; TP-6.55 (d) (A-132).
// The sheet, dialog and sections are ui/AddPasswordScreensTest; addPassword's body is AuthRepositoryGoogleTest.
// Setup as TP-5.16: a MockK AuthRepository, the real ConfirmationCoordinator around it (with the same
// FakeGoogleClient), a recording onMeUpdated, Dispatchers.setMain(StandardTestDispatcher).
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
package com.budmon.app.identity

import com.budmon.app.R
import com.budmon.app.core.error.Operation
import com.budmon.app.core.error.UiText
import com.budmon.app.core.network.ApiError
import com.budmon.app.identity.google.GoogleCredentialResult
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
private const val GOOGLE_EMAIL = "mona.h@gmail.example"

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
class SecurityViewModelGoogleTest {
    private val confirmedUntil = Instant.parse("2026-11-15T10:20:00Z")

    /** A Google-only user (no password, two-step off) whose step-up is fresh. */
    private val googleOnly = ME.copy(
        hasPassword = false,
        passwordUpdatedAt = null,
        confirmedUntil = confirmedUntil,
        googleEmail = GOOGLE_EMAIL,
    )

    /** A password user with Google linked, step-up fresh. */
    private val linked = ME.copy(
        hasPassword = true,
        passwordUpdatedAt = Instant.parse("2026-11-01T10:00:00Z"),
        confirmedUntil = confirmedUntil,
        googleEmail = GOOGLE_EMAIL,
    )

    /** A password user without Google, step-up fresh. */
    private val notLinked = linked.copy(googleEmail = null)

    private val repository = mockk<AuthRepository> {
        coEvery { getMe() } returns googleOnly
        coEvery { addPassword(any()) } just runs
        coEvery { disconnectGoogle() } just runs
        coEvery { confirm(any(), any(), any()) } returns confirmedUntil
        coEvery { googleNonce(any()) } returns GOOGLE_NONCE
        coEvery { meGoogleAndroid(any()) } returns MeGoogleOutcome.Linked
    }
    private val google = FakeGoogleClient()
    private val activity = anyActivity()

    /** Every me passed to onMeUpdated, in order. */
    private val updates = mutableListOf<Me>()
    private val onMeUpdated: (Me) -> Unit = { updates += it }

    private lateinit var coordinator: ConfirmationCoordinator

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

    private fun TestScope.viewModel(client: FakeGoogleClient = google): SecurityViewModel {
        Dispatchers.setMain(StandardTestDispatcher(testScheduler))
        coordinator = ConfirmationCoordinator(repository, google = client)
        return SecurityViewModel(repository, coordinator, google = client)
    }

    private fun failure(key: String, status: Int, data: JsonObject? = null) = ApiException(ApiError.Defined(key, status, data))

    private fun stepUp(factor: String) = failure("CONFIRMATION_REQUIRED", 403, buildJsonObject { put("factor", factor) })

    private val SecurityViewModel.form: AddPasswordFormState? get() = state.addPassword

    /** Opens the add-password sheet (fresh step-up) and types [password]. */
    private fun TestScope.opened(vm: SecurityViewModel, password: String = NEW_PASSWORD) {
        vm.openAddPassword(onMeUpdated)
        advanceUntilIdle()
        assertNotNull("the sheet shows", vm.form)
        vm.onAddPasswordChange(password)
    }

    /** Answers the open password step-up, as the sheet's Confirm does. */
    private fun TestScope.confirmWithPassword() {
        coordinator.onValueChange(CURRENT_PASSWORD)
        coordinator.submit()
        advanceUntilIdle()
    }

    private fun noAdd() = coVerify(exactly = 0) { repository.addPassword(any()) }

    // ==== TP-6.40: Add a password (J-18) ====

    @Test
    fun `TP-6_40 openAddPassword with me hasPassword true - no sheet, no step-up, onMeUpdated(me)`() = runTest {
        coEvery { repository.getMe() } returns notLinked
        val vm = viewModel()

        vm.openAddPassword(onMeUpdated)
        advanceUntilIdle()

        assertNull(vm.form)
        assertNull(coordinator.request.value)
        assertEquals(listOf(notLinked), updates)
        assertNull(vm.state.message)
        assertFalse(vm.state.opening)
    }

    @Test
    fun `TP-6_40x openAddPassword with confirmedUntil set - the sheet at once, onMeUpdated(me)`() = runTest {
        val vm = viewModel()

        vm.openAddPassword(onMeUpdated)
        advanceUntilIdle()

        assertEquals(AddPasswordFormState(), vm.form)
        assertNull(coordinator.request.value)
        assertEquals(listOf(googleOnly), updates)
        assertFalse(vm.state.opening)
    }

    @Test
    fun `TP-6_40 openAddPassword with confirmedUntil null and two-step off, step-up cancelled - requestConfirmation(Google), then no sheet`() =
        runTest {
            val stale = googleOnly.copy(confirmedUntil = null)
            coEvery { repository.getMe() } returns stale
            val vm = viewModel()

            vm.openAddPassword(onMeUpdated)
            advanceUntilIdle()
            assertEquals(ConfirmFactor.Google, coordinator.request.value)
            assertNull("no sheet before the step-up", vm.form)
            coordinator.cancel()
            advanceUntilIdle()

            assertNull(vm.form)
            assertNull(coordinator.request.value)
            assertNull(vm.state.message)
            assertEquals(listOf(stale), updates)
            assertFalse(vm.state.opening)
            assertTrue(google.calls.isEmpty())
        }

    @Test
    fun `TP-6_40 openAddPassword with confirmedUntil null, then the Google step-up confirmed - the sheet`() = runTest {
        val stale = googleOnly.copy(confirmedUntil = null)
        coEvery { repository.getMe() } returns stale
        coEvery { repository.meGoogleAndroid(GOOGLE_ID_TOKEN) } returns MeGoogleOutcome.Confirmed(confirmedUntil)
        val vm = viewModel()

        vm.openAddPassword(onMeUpdated)
        advanceUntilIdle()
        assertEquals(ConfirmFactor.Google, coordinator.request.value)
        coordinator.submitGoogle(activity)
        advanceUntilIdle()

        coVerify(exactly = 1) { repository.googleNonce(GoogleIntent.Confirm) }
        coVerify(exactly = 1) { repository.meGoogleAndroid(GOOGLE_ID_TOKEN) }
        assertEquals(AddPasswordFormState(), vm.form)
        assertNull(coordinator.request.value)
        assertFalse(vm.state.opening)
        noAdd()
    }

    @Test
    fun `TP-6_40 openAddPassword with confirmedUntil null and two-step on - requestConfirmation(TwoStep)`() = runTest {
        coEvery { repository.getMe() } returns googleOnly.copy(confirmedUntil = null, twoStepEnabled = true, recoveryCodesLeft = 10)
        val vm = viewModel()

        vm.openAddPassword(onMeUpdated)
        advanceUntilIdle()

        assertEquals(ConfirmFactor.TwoStep, coordinator.request.value)
        assertNull(vm.form)
        coordinator.cancel()
        advanceUntilIdle()
        assertNull(vm.form)
    }

    @Test
    fun `TP-6_40x openAddPassword with getMe throwing Network - message the read text, no sheet`() = runTest {
        coEvery { repository.getMe() } throws ApiException(ApiError.Network)
        val vm = viewModel()

        vm.openAddPassword(onMeUpdated)
        advanceUntilIdle()

        assertEquals(IdentityErrorMessages.forError(ApiError.Network, Operation.Read), vm.state.message)
        assertNull(vm.form)
        assertTrue(updates.isEmpty())
        assertFalse(vm.state.opening)
    }

    @Test
    fun `TP-6_40 submitAddPassword with 11 characters - error password_too_short, no call`() = runTest {
        val vm = viewModel()
        opened(vm, "a".repeat(11))

        vm.submitAddPassword(onMeUpdated)
        advanceUntilIdle()

        assertEquals(R.string.password_too_short, vm.form?.error)
        assertEquals("a".repeat(11), vm.form?.password)
        noAdd()
    }

    @Test
    fun `TP-6_40x submitAddPassword with 129 characters - error password_too_long, no call, 12 and 128 are sent`() = runTest {
        val vm = viewModel()
        opened(vm, "a".repeat(129))

        vm.submitAddPassword(onMeUpdated)
        advanceUntilIdle()
        assertEquals(R.string.password_too_long, vm.form?.error)
        noAdd()

        vm.onAddPasswordChange("a".repeat(12))
        vm.submitAddPassword(onMeUpdated)
        advanceUntilIdle()
        coVerify(exactly = 1) { repository.addPassword("a".repeat(12)) }

        opened(vm, "a".repeat(128))
        vm.submitAddPassword(onMeUpdated)
        advanceUntilIdle()
        coVerify(exactly = 1) { repository.addPassword("a".repeat(128)) }
    }

    @Test
    fun `TP-6_40 submitAddPassword with a valid password - addPassword(pw), sheet closed, message password_added, refresh`() = runTest {
        val vm = viewModel()
        opened(vm)

        vm.submitAddPassword(onMeUpdated)
        advanceUntilIdle()

        coVerify(exactly = 1) { repository.addPassword(NEW_PASSWORD) }
        coVerify(exactly = 1) { repository.addPassword(any()) }
        assertNull(vm.form)
        assertEquals(UiText(R.string.password_added), vm.state.message)
        coVerify(exactly = 2) { repository.getMe() }
        assertEquals(listOf(googleOnly, googleOnly), updates)
    }

    @Test
    fun `TP-6_40 PASSWORD_TOO_WEAK common - error password_common, the password kept, busy false`() = runTest {
        coEvery { repository.addPassword(any()) } throws failure("PASSWORD_TOO_WEAK", 400, buildJsonObject { put("reason", "common") })
        val vm = viewModel()
        opened(vm)

        vm.submitAddPassword(onMeUpdated)
        advanceUntilIdle()

        assertEquals(R.string.password_common, vm.form?.error)
        assertEquals(NEW_PASSWORD, vm.form?.password)
        assertEquals(false, vm.form?.busy)
        assertNull(vm.state.message)
    }

    @Test
    fun `TP-6_40x PASSWORD_TOO_WEAK contains_email - error password_contains_email, the password kept`() = runTest {
        coEvery { repository.addPassword(any()) } throws
            failure("PASSWORD_TOO_WEAK", 400, buildJsonObject { put("reason", "contains_email") })
        val vm = viewModel()
        opened(vm)

        vm.submitAddPassword(onMeUpdated)
        advanceUntilIdle()

        assertEquals(R.string.password_contains_email, vm.form?.error)
        assertEquals(NEW_PASSWORD, vm.form?.password)
    }

    @Test
    fun `TP-6_40 PASSWORD_ALREADY_SET - sheet closed, refresh, no message`() = runTest {
        coEvery { repository.addPassword(any()) } throws failure("PASSWORD_ALREADY_SET", 409)
        val vm = viewModel()
        opened(vm)

        vm.submitAddPassword(onMeUpdated)
        advanceUntilIdle()

        assertNull(vm.form)
        coVerify(exactly = 2) { repository.getMe() }
        assertEquals(listOf(googleOnly, googleOnly), updates)
        assertNull(vm.state.message)
    }

    @Test
    fun `TP-6_40 RATE_LIMITED - formError the platform's text for a write, the password kept, busy false`() = runTest {
        val limited = ApiError.Defined("RATE_LIMITED", 429, buildJsonObject { put("retryAfterSeconds", 60) })
        coEvery { repository.addPassword(any()) } throws ApiException(limited)
        val vm = viewModel()
        opened(vm)

        vm.submitAddPassword(onMeUpdated)
        advanceUntilIdle()

        assertEquals(IdentityErrorMessages.forError(limited, Operation.Mutation), vm.form?.formError)
        assertNull(vm.form?.error)
        assertEquals(NEW_PASSWORD, vm.form?.password)
        assertEquals(false, vm.form?.busy)
        assertNull(vm.state.message)
    }

    @Test
    fun `TP-6_40 a second submitAddPassword while busy - one addPassword call`() = runTest {
        coEvery { repository.addPassword(any()) } coAnswers { delay(1_000) }
        val vm = viewModel()
        opened(vm)

        vm.submitAddPassword(onMeUpdated)
        runCurrent()
        assertEquals("busy while the request runs", true, vm.form?.busy)
        vm.submitAddPassword(onMeUpdated)
        advanceUntilIdle()

        coVerify(exactly = 1) { repository.addPassword(any()) }
        assertNull(vm.form)
    }

    @Test
    fun `TP-6_40x addPassword throwing CONFIRMATION_REQUIRED, then the step-up cancelled - the sheet stays with the password, no message`() =
        runTest {
            coEvery { repository.addPassword(any()) } throws stepUp("google")
            val vm = viewModel()
            opened(vm)

            vm.submitAddPassword(onMeUpdated)
            advanceUntilIdle()
            assertEquals(ConfirmFactor.Google, coordinator.request.value)
            coordinator.cancel()
            advanceUntilIdle()

            val form = vm.form
            assertNotNull("the sheet stays", form)
            assertEquals(NEW_PASSWORD, form!!.password)
            assertEquals(false, form.busy)
            assertNull(form.formError)
            assertNull(vm.state.message)
            coVerify(exactly = 1) { repository.addPassword(any()) }
        }

    @Test
    fun `TP-6_40x dismissAddPassword - the sheet gone, ignored while busy`() = runTest {
        coEvery { repository.addPassword(any()) } coAnswers { delay(1_000) }
        val vm = viewModel()
        opened(vm)
        vm.dismissAddPassword()
        assertNull(vm.form)

        opened(vm)
        vm.submitAddPassword(onMeUpdated)
        runCurrent()
        vm.dismissAddPassword()

        assertEquals("ignored while busy", true, vm.form?.busy)
        advanceUntilIdle()
    }

    @Test
    fun `TP-6_40x onAddPasswordChange after an error - password set, error and formError cleared`() = runTest {
        val vm = viewModel()
        opened(vm, "short")
        vm.submitAddPassword(onMeUpdated)
        advanceUntilIdle()
        assertEquals(R.string.password_too_short, vm.form?.error)

        vm.onAddPasswordChange(NEW_PASSWORD)

        assertEquals(NEW_PASSWORD, vm.form?.password)
        assertNull(vm.form?.error)
        assertNull(vm.form?.formError)
    }

    @Test
    fun `TP-6_40x AddPasswordFormState's toString omits the password`() {
        assertFalse(AddPasswordFormState(password = NEW_PASSWORD).toString().contains(NEW_PASSWORD))
    }

    // ==== TP-6.41 Security: Connect Google (J-19) ====

    @Test
    fun `TP-6_41 connectGoogle - googleNonce(Link), Credential Manager without one-tap, meGoogleAndroid Linked - message google_connected, refresh`() =
        runTest {
            coEvery { repository.getMe() } returns notLinked
            val vm = viewModel()

            vm.connectGoogle(activity, onMeUpdated)
            advanceUntilIdle()

            coVerify(exactly = 1) { repository.googleNonce(GoogleIntent.Link) }
            assertEquals(listOf(FakeGoogleClient.Call(GOOGLE_NONCE, oneTap = false)), google.calls.toList())
            coVerify(exactly = 1) { repository.meGoogleAndroid(GOOGLE_ID_TOKEN) }
            assertEquals(UiText(R.string.google_connected), vm.state.message)
            coVerify(exactly = 1) { repository.getMe() }
            assertEquals(listOf(notLinked), updates)
            assertFalse(vm.state.googleBusy)
        }

    @Test
    fun `TP-6_41 connectGoogle with meGoogleAndroid throwing GOOGLE_ACCOUNT_IN_USE - message that key's text (write)`() = runTest {
        val inUse = ApiError.Defined("GOOGLE_ACCOUNT_IN_USE", 409, null)
        coEvery { repository.meGoogleAndroid(any()) } throws ApiException(inUse)
        val vm = viewModel()

        vm.connectGoogle(activity, onMeUpdated)
        advanceUntilIdle()

        assertEquals(IdentityErrorMessages.forError(inUse, Operation.Mutation), vm.state.message)
        assertEquals(R.string.error_google_account_in_use, vm.state.message?.resId)
        assertTrue("no refresh", updates.isEmpty())
        assertFalse(vm.state.googleBusy)
    }

    @Test
    fun `TP-6_55 (d) connectGoogle with meGoogleAndroid throwing GOOGLE_ACCOUNT_IN_USE - message error_google_account_in_use (Settings keeps one sentence, A-132)`() =
        runTest {
            coEvery { repository.meGoogleAndroid(any()) } throws failure("GOOGLE_ACCOUNT_IN_USE", 409)
            val vm = viewModel()

            vm.connectGoogle(activity, onMeUpdated)
            advanceUntilIdle()

            assertEquals(UiText(R.string.error_google_account_in_use), vm.state.message)
        }

    @Test
    fun `TP-6_41 connectGoogle with the fake answering Cancelled - message google_cancelled, meGoogleAndroid not called`() = runTest {
        google.answer = { GoogleCredentialResult.Cancelled }
        val vm = viewModel()

        vm.connectGoogle(activity, onMeUpdated)
        advanceUntilIdle()

        assertEquals(UiText(R.string.google_cancelled), vm.state.message)
        coVerify(exactly = 0) { repository.meGoogleAndroid(any()) }
        assertFalse(vm.state.googleBusy)
    }

    @Test
    fun `TP-6_41x connectGoogle with NoAccount, and with Failed - message error_google_signin_failed`() = runTest {
        val vm = viewModel()

        for (answer in listOf(GoogleCredentialResult.NoAccount, GoogleCredentialResult.Failed)) {
            google.answer = { answer }
            vm.messageShown()
            vm.connectGoogle(activity, onMeUpdated)
            advanceUntilIdle()

            assertEquals(answer.toString(), UiText(R.string.error_google_signin_failed), vm.state.message)
        }
        coVerify(exactly = 0) { repository.meGoogleAndroid(any()) }
    }

    @Test
    fun `TP-6_41 connectGoogle with the step-up cancelled - no Credential Manager call, no message`() = runTest {
        var nonceCalls = 0
        coEvery { repository.googleNonce(GoogleIntent.Link) } coAnswers {
            nonceCalls += 1
            if (nonceCalls == 1) throw stepUp("password")
            GOOGLE_NONCE
        }
        val vm = viewModel()

        vm.connectGoogle(activity, onMeUpdated)
        advanceUntilIdle()
        assertEquals(ConfirmFactor.Password, coordinator.request.value)
        assertTrue("googleBusy while the step-up asks", vm.state.googleBusy)
        coordinator.cancel()
        advanceUntilIdle()

        assertTrue(google.calls.isEmpty())
        coVerify(exactly = 0) { repository.meGoogleAndroid(any()) }
        assertNull(vm.state.message)
        assertFalse(vm.state.googleBusy)
    }

    @Test
    fun `TP-6_41x connectGoogle with the step-up confirmed - the nonce asked again, then the link`() = runTest {
        var nonceCalls = 0
        coEvery { repository.googleNonce(GoogleIntent.Link) } coAnswers {
            nonceCalls += 1
            if (nonceCalls == 1) throw stepUp("password")
            GOOGLE_NONCE
        }
        val vm = viewModel()

        vm.connectGoogle(activity, onMeUpdated)
        advanceUntilIdle()
        confirmWithPassword()

        assertEquals(2, nonceCalls)
        assertEquals(1, google.calls.size)
        coVerify(exactly = 1) { repository.meGoogleAndroid(GOOGLE_ID_TOKEN) }
        assertEquals(UiText(R.string.google_connected), vm.state.message)
    }

    @Test
    fun `TP-6_41x connectGoogle with meGoogleAndroid answering Confirmed - refresh, no message`() = runTest {
        coEvery { repository.meGoogleAndroid(any()) } returns MeGoogleOutcome.Confirmed(confirmedUntil)
        val vm = viewModel()

        vm.connectGoogle(activity, onMeUpdated)
        advanceUntilIdle()

        assertNull(vm.state.message)
        coVerify(exactly = 1) { repository.getMe() }
        assertFalse(vm.state.googleBusy)
    }

    @Test
    fun `TP-6_41x connectGoogle while googleBusy - ignored (one Credential Manager call)`() = runTest {
        google.hold()
        val vm = viewModel()

        vm.connectGoogle(activity, onMeUpdated)
        runCurrent()
        assertTrue(vm.state.googleBusy)
        vm.connectGoogle(activity, onMeUpdated)
        runCurrent()
        google.release()
        advanceUntilIdle()

        assertEquals(1, google.calls.size)
        coVerify(exactly = 1) { repository.googleNonce(GoogleIntent.Link) }
        assertFalse(vm.state.googleBusy)
    }

    @Test
    fun `TP-6_41x connectGoogle with Google unavailable - ignored, no nonce`() = runTest {
        val vm = viewModel(FakeGoogleClient(isAvailable = false))

        vm.connectGoogle(activity, onMeUpdated)
        advanceUntilIdle()

        assertFalse(vm.googleAvailable)
        coVerify(exactly = 0) { repository.googleNonce(any()) }
        assertNull(vm.state.message)
    }

    // ==== TP-6.41 Security: Disconnect (J-20, step-up first) ====

    @Test
    fun `TP-6_41 openDisconnectGoogle with a stale step-up - the confirm sheet first, then the dialog, confirmDisconnectGoogle - message google_disconnected, refresh`() =
        runTest {
            val stale = linked.copy(confirmedUntil = null)
            coEvery { repository.getMe() } returns stale
            val vm = viewModel()

            vm.openDisconnectGoogle(onMeUpdated)
            advanceUntilIdle()
            assertEquals(ConfirmFactor.Password, coordinator.request.value)
            assertNull("no dialog before the step-up", vm.state.disconnectGoogle)
            confirmWithPassword()
            assertEquals(DisconnectGoogleState(), vm.state.disconnectGoogle)
            coVerify(exactly = 0) { repository.disconnectGoogle() }

            vm.confirmDisconnectGoogle(onMeUpdated)
            advanceUntilIdle()

            coVerify(exactly = 1) { repository.disconnectGoogle() }
            assertNull(vm.state.disconnectGoogle)
            assertEquals(UiText(R.string.google_disconnected), vm.state.message)
            coVerify(exactly = 2) { repository.getMe() }
            assertEquals(listOf(stale, stale), updates)
        }

    @Test
    fun `TP-6_41 confirmDisconnectGoogle answering PASSWORD_REQUIRED - the dialog closed, refresh, no message`() = runTest {
        coEvery { repository.getMe() } returns linked
        coEvery { repository.disconnectGoogle() } throws failure("PASSWORD_REQUIRED", 409)
        val vm = viewModel()
        vm.openDisconnectGoogle(onMeUpdated)
        advanceUntilIdle()
        assertEquals(DisconnectGoogleState(), vm.state.disconnectGoogle)

        vm.confirmDisconnectGoogle(onMeUpdated)
        advanceUntilIdle()

        assertNull(vm.state.disconnectGoogle)
        coVerify(exactly = 2) { repository.getMe() }
        assertNull(vm.state.message)
    }

    @Test
    fun `TP-6_41x openDisconnectGoogle with a stale step-up and two-step on - requestConfirmation(TwoStep), cancelled - no dialog`() = runTest {
        coEvery { repository.getMe() } returns linked.copy(confirmedUntil = null, twoStepEnabled = true, recoveryCodesLeft = 10)
        val vm = viewModel()

        vm.openDisconnectGoogle(onMeUpdated)
        advanceUntilIdle()
        assertEquals(ConfirmFactor.TwoStep, coordinator.request.value)
        coordinator.cancel()
        advanceUntilIdle()

        assertNull(vm.state.disconnectGoogle)
        assertFalse(vm.state.opening)
    }

    @Test
    fun `TP-6_41x openDisconnectGoogle without Google, or without a password - no dialog, no step-up, onMeUpdated(me)`() = runTest {
        val vm = viewModel()

        for (me in listOf(notLinked, googleOnly.copy(confirmedUntil = null))) {
            coEvery { repository.getMe() } returns me
            vm.openDisconnectGoogle(onMeUpdated)
            advanceUntilIdle()

            assertNull(vm.state.disconnectGoogle)
            assertNull(coordinator.request.value)
        }
        assertEquals(listOf(notLinked, googleOnly.copy(confirmedUntil = null)), updates)
    }

    @Test
    fun `TP-6_41x confirmDisconnectGoogle answering NOT_FOUND - the dialog closed, refresh, no message`() = runTest {
        coEvery { repository.getMe() } returns linked
        coEvery { repository.disconnectGoogle() } throws failure("NOT_FOUND", 404)
        val vm = viewModel()
        vm.openDisconnectGoogle(onMeUpdated)
        advanceUntilIdle()

        vm.confirmDisconnectGoogle(onMeUpdated)
        advanceUntilIdle()

        assertNull(vm.state.disconnectGoogle)
        coVerify(exactly = 2) { repository.getMe() }
        assertNull(vm.state.message)
    }

    @Test
    fun `TP-6_41x confirmDisconnectGoogle answering RATE_LIMITED - formError in the dialog (write), busy false`() = runTest {
        val limited = ApiError.Defined("RATE_LIMITED", 429, buildJsonObject { put("retryAfterSeconds", 60) })
        coEvery { repository.getMe() } returns linked
        coEvery { repository.disconnectGoogle() } throws ApiException(limited)
        val vm = viewModel()
        vm.openDisconnectGoogle(onMeUpdated)
        advanceUntilIdle()

        vm.confirmDisconnectGoogle(onMeUpdated)
        advanceUntilIdle()

        assertEquals(DisconnectGoogleState(formError = IdentityErrorMessages.forError(limited, Operation.Mutation)), vm.state.disconnectGoogle)
        assertNull(vm.state.message)
    }

    @Test
    fun `TP-6_41x dismissDisconnectGoogle - the dialog gone, ignored while busy`() = runTest {
        coEvery { repository.getMe() } returns linked
        coEvery { repository.disconnectGoogle() } coAnswers { delay(1_000) }
        val vm = viewModel()
        vm.openDisconnectGoogle(onMeUpdated)
        advanceUntilIdle()
        vm.dismissDisconnectGoogle()
        assertNull(vm.state.disconnectGoogle)

        vm.openDisconnectGoogle(onMeUpdated)
        advanceUntilIdle()
        vm.confirmDisconnectGoogle(onMeUpdated)
        runCurrent()
        vm.dismissDisconnectGoogle()

        assertEquals("ignored while busy", true, vm.state.disconnectGoogle?.busy)
        advanceUntilIdle()
        coVerify(exactly = 1) { repository.disconnectGoogle() }
    }
}
