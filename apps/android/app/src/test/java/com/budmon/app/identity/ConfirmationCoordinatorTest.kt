// F-216 ConfirmationCoordinator (identity LLD §8.2's S-4 signatures, A-83, A-99, A-100, A-102). TP-4.35's
// ConfirmationCoordinator rows (with A-100's form: onValueChange, toggleRecovery, submit(); a wrong
// password or code in form.error, anything else in form.formError), plus TP-4.35x. TP-4.45 (b)'s
// coordinator half (A-104: cancel() ignored while busy), plus TP-4.45x (cancel() works again once
// the confirm has failed). The sheet half is in ui/TwoStepScreensTest.
// Setup per TP-4.35: the real coordinator around a MockK AuthRepository;
// Dispatchers.setMain(StandardTestDispatcher). The LLD doesn't say which scope submit() runs
// repository.confirm on, so tests wait on the coordinator's StateFlows and on the callers' results
// rather than on virtual time alone.
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
package com.budmon.app.identity

import android.content.Context
import androidx.annotation.StringRes
import androidx.test.core.app.ApplicationProvider
import com.budmon.app.R
import com.budmon.app.core.network.ApiError
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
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
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
class ConfirmationCoordinatorTest {
    private val repository = mockk<AuthRepository> {
        coEvery { confirm(any(), any(), any()) } returns Instant.parse("2026-11-15T10:20:00Z")
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

    private fun TestScope.coordinator(): ConfirmationCoordinator {
        Dispatchers.setMain(StandardTestDispatcher(testScheduler))
        return ConfirmationCoordinator(repository)
    }

    /** Types [value] into the sheet's form and submits it (A-100: the coordinator owns the form). */
    private fun ConfirmationCoordinator.enter(value: String) {
        onValueChange(value)
        submit()
    }

    /** A form error's English text (A-119's strings are checked by text, as the user reads them). */
    private fun text(@StringRes id: Int?): String? =
        id?.let { ApplicationProvider.getApplicationContext<Context>().getString(it) }

    private fun confirmationRequired(factor: String) =
        ApiException(ApiError.Defined("CONFIRMATION_REQUIRED", 403, buildJsonObject { put("factor", factor) }))

    /** A run() that throws CONFIRMATION_REQUIRED on its first call and returns [result] after; counts its calls. */
    private class Run(private val factor: String, private val result: String, private val always: Boolean = false) {
        val calls = AtomicInteger(0)

        fun block(error: (String) -> ApiException): suspend () -> String = {
            val n = calls.incrementAndGet()
            if (n == 1 || always) throw error(factor)
            result
        }
    }

    // ---- TP-4.35 ----

    @Test
    fun `TP-4_35 run throws CONFIRMATION_REQUIRED two_step, then a correct code - request TwoStep, confirm(code), run once more, its result returned`() =
        runTest {
            val coordinator = coordinator()
            val run = Run("two_step", "done")

            val outcome = async { runCatching { coordinator.withConfirmation(run.block(::confirmationRequired)) } }
            assertEquals(ConfirmFactor.TwoStep, coordinator.request.first { it != null })
            assertEquals(1, run.calls.get())
            coordinator.enter("123456")

            assertEquals("done", outcome.await().getOrThrow())
            coVerify(exactly = 1) { repository.confirm(null, "123456", null) }
            assertEquals("run() called exactly once more", 2, run.calls.get())
            assertNull("the sheet closes", coordinator.request.first { it == null })
        }

    @Test
    fun `TP-4_35 run throws CONFIRMATION_REQUIRED two_step, then cancel - null, run not called again, no confirm`() = runTest {
        val coordinator = coordinator()
        val run = Run("two_step", "done")

        val outcome = async { runCatching { coordinator.withConfirmation(run.block(::confirmationRequired)) } }
        coordinator.request.first { it != null }
        coordinator.cancel()

        assertNull(outcome.await().getOrThrow())
        assertEquals(1, run.calls.get())
        coVerify(exactly = 0) { repository.confirm(any(), any(), any()) }
        assertNull(coordinator.request.first { it == null })
    }

    // ---- additions ----

    @Test
    fun `TP-4_35x run succeeding at once - its result, no sheet, no confirm`() = runTest {
        val coordinator = coordinator()

        val result = coordinator.withConfirmation { "done" }

        assertEquals("done", result)
        assertNull(coordinator.request.value)
        coVerify(exactly = 0) { repository.confirm(any(), any(), any()) }
    }

    @Test
    fun `TP-4_35x run throwing another error - it propagates, no sheet`() = runTest {
        val coordinator = coordinator()
        val internal = ApiException(ApiError.Defined("INTERNAL", 500, null))

        val outcome = runCatching { coordinator.withConfirmation<String> { throw internal } }

        assertEquals(internal, outcome.exceptionOrNull())
        assertNull(coordinator.request.value)
    }

    @Test
    fun `TP-4_35x factor password - request Password, confirm(password) then run once more`() = runTest {
        val coordinator = coordinator()
        val run = Run("password", "done")

        val outcome = async { runCatching { coordinator.withConfirmation(run.block(::confirmationRequired)) } }
        assertEquals(ConfirmFactor.Password, coordinator.request.first { it != null })
        coordinator.enter("violet staircase umbrella")

        assertEquals("done", outcome.await().getOrThrow())
        coVerify(exactly = 1) { repository.confirm("violet staircase umbrella", null, null) }
        assertEquals(2, run.calls.get())
    }

    @Test
    fun `TP-4_35x a recovery code - confirm(recoveryCode) then run once more`() = runTest {
        val coordinator = coordinator()
        val run = Run("two_step", "done")

        val outcome = async { runCatching { coordinator.withConfirmation(run.block(::confirmationRequired)) } }
        coordinator.request.first { it != null }
        coordinator.toggleRecovery()
        assertTrue(coordinator.form.value.useRecovery)
        coordinator.enter("7KQ2M3XD4TRA")

        assertEquals("done", outcome.await().getOrThrow())
        coVerify(exactly = 1) { repository.confirm(null, null, "7KQ2M3XD4TRA") }
    }

    @Test
    fun `TP-5_26 a wrong recovery code - form error twostep_recovery_wrong, the sheet stays open, run not rerun`() =
        runTest {
            val coordinator = coordinator()
            coEvery { repository.confirm(null, null, "7KQ2M3XD4TRA") } throws
                ApiException(ApiError.Defined("TWO_STEP_CODE_INVALID", 400, null))
            val run = Run("two_step", "done")

            val outcome = async { runCatching { coordinator.withConfirmation(run.block(::confirmationRequired)) } }
            coordinator.request.first { it != null }
            coordinator.toggleRecovery()
            coordinator.enter("7KQ2M3XD4TRA")

            coordinator.form.first { it.error != null }
            runCurrent()
            assertEquals(RECOVERY_WRONG, text(coordinator.form.value.error))
            assertEquals(ConfirmFactor.TwoStep, coordinator.request.value)
            assertFalse("still waiting", outcome.isCompleted)
            assertEquals(1, run.calls.get())
            coordinator.cancel()
            assertNull(outcome.await().getOrThrow())
        }

    @Test
    fun `TP-5_26 a wrong code in code mode - form error still twostep_code_wrong`() = runTest {
        val coordinator = coordinator()
        coEvery { repository.confirm(null, "111111", null) } throws
            ApiException(ApiError.Defined("TWO_STEP_CODE_INVALID", 400, null))
        val run = Run("two_step", "done")

        val outcome = async { runCatching { coordinator.withConfirmation(run.block(::confirmationRequired)) } }
        coordinator.request.first { it != null }
        coordinator.enter("111111")

        coordinator.form.first { it.error != null }
        runCurrent()
        assertEquals(CODE_WRONG, text(coordinator.form.value.error))
        coordinator.cancel()
        assertNull(outcome.await().getOrThrow())
    }

    @Test
    fun `TP-4_35x a second CONFIRMATION_REQUIRED after confirming - it propagates, run called twice`() = runTest {
        val coordinator = coordinator()
        val run = Run("two_step", "done", always = true)

        val outcome = async { runCatching { coordinator.withConfirmation(run.block(::confirmationRequired)) } }
        coordinator.request.first { it != null }
        coordinator.enter("123456")

        val error = outcome.await().exceptionOrNull() as ApiException
        assertEquals("CONFIRMATION_REQUIRED", (error.error as ApiError.Defined).key)
        assertEquals(2, run.calls.get())
    }

    @Test
    fun `TP-4_35x a wrong code - form error twostep_code_wrong, the sheet stays open, run not rerun, then a correct code completes`() =
        runTest {
            val coordinator = coordinator()
            coEvery { repository.confirm(null, "111111", null) } throws
                ApiException(ApiError.Defined("TWO_STEP_CODE_INVALID", 400, null))
            val run = Run("two_step", "done")

            val outcome = async { runCatching { coordinator.withConfirmation(run.block(::confirmationRequired)) } }
            coordinator.request.first { it != null }
            coordinator.enter("111111")

            coordinator.form.first { it.error != null }
            runCurrent()
            assertEquals("A-100: the field's error", R.string.twostep_code_wrong, coordinator.form.value.error)
            assertNull(coordinator.form.value.formError)
            assertEquals(ConfirmFactor.TwoStep, coordinator.request.value)
            assertFalse("still waiting", outcome.isCompleted)
            assertEquals(1, run.calls.get())

            coordinator.enter("123456")
            assertEquals("done", outcome.await().getOrThrow())
            assertEquals(2, run.calls.get())
        }

    @Test
    fun `TP-4_35 onValueChange and submit() with a wrong password - form error confirm_password_wrong (A-119 D-4), the sheet stays open, run not rerun (A-100)`() = runTest {
        val coordinator = coordinator()
        coEvery { repository.confirm("wrong", null, null) } throws
            ApiException(ApiError.Defined("INVALID_CREDENTIALS", 401, null))
        val run = Run("password", "done")

        val outcome = async { runCatching { coordinator.withConfirmation(run.block(::confirmationRequired)) } }
        coordinator.request.first { it != null }
        coordinator.enter("wrong")

        coordinator.form.first { it.error != null }
        runCurrent()
        assertEquals("A-100, A-119 D-4: the field's error", PASSWORD_WRONG, text(coordinator.form.value.error))
        assertNull(coordinator.form.value.formError)
        assertEquals(ConfirmFactor.Password, coordinator.request.value)
        assertFalse("still waiting", outcome.isCompleted)
        assertEquals(1, run.calls.get())
        coordinator.cancel()
        assertNull(outcome.await().getOrThrow())
    }

    @Test
    fun `TP-4_35x two callers while the sheet is open - one sheet, each run once more in call order, each result (A-83)`() = runTest {
        val coordinator = coordinator()
        val order = CopyOnWriteArrayList<String>()
        val first = Run("two_step", "first")
        val second = Run("two_step", "second")
        fun tracked(name: String, run: Run): suspend () -> String {
            val block = run.block(::confirmationRequired)
            return {
                val result = block()
                order += name
                result
            }
        }

        val a = async { runCatching { coordinator.withConfirmation(tracked("a", first)) } }
        coordinator.request.first { it != null }
        val b = async { runCatching { coordinator.withConfirmation(tracked("b", second)) } }
        runCurrent()
        assertEquals("both asked", 1, second.calls.get())
        coordinator.enter("123456")

        assertEquals("first", a.await().getOrThrow())
        assertEquals("second", b.await().getOrThrow())
        coVerify(exactly = 1) { repository.confirm(any(), any(), any()) }
        assertEquals(2, first.calls.get())
        assertEquals(2, second.calls.get())
        assertEquals(listOf("a", "b"), order)
    }

    @Test
    fun `TP-4_35x two callers while the sheet is open, then cancel - both null, neither run again (A-83)`() = runTest {
        val coordinator = coordinator()
        val first = Run("two_step", "first")
        val second = Run("two_step", "second")

        val a = async { runCatching { coordinator.withConfirmation(first.block(::confirmationRequired)) } }
        coordinator.request.first { it != null }
        val b = async { runCatching { coordinator.withConfirmation(second.block(::confirmationRequired)) } }
        runCurrent()
        coordinator.cancel()

        assertNull(a.await().getOrThrow())
        assertNull(b.await().getOrThrow())
        assertEquals(1, first.calls.get())
        assertEquals(1, second.calls.get())
        assertTrue(coordinator.request.value == null)
    }

    // ---- TP-4.35, A-100: the form's other errors; normalised values; busy; reset ----

    @Test
    fun `TP-4_35 submit() answered 503 - form formError set, error null, the sheet stays open, run not rerun (A-100)`() = runTest {
        val coordinator = coordinator()
        coEvery { repository.confirm("violet staircase umbrella", null, null) } throws ApiException(ApiError.Unavailable)
        val run = Run("password", "done")

        val outcome = async { runCatching { coordinator.withConfirmation(run.block(::confirmationRequired)) } }
        coordinator.request.first { it != null }
        coordinator.enter("violet staircase umbrella")

        coordinator.form.first { it.formError != null }
        runCurrent()
        assertNull(coordinator.form.value.error)
        assertEquals(false, coordinator.form.value.busy)
        assertEquals(ConfirmFactor.Password, coordinator.request.value)
        assertFalse("still waiting", outcome.isCompleted)
        assertEquals(1, run.calls.get())
        coordinator.cancel()
        assertNull(outcome.await().getOrThrow())
    }

    @Test
    fun `TP-4_35x a code typed as 123 456 - confirm(code = 123456) (A-100)`() = runTest {
        val coordinator = coordinator()
        val run = Run("two_step", "done")

        val outcome = async { runCatching { coordinator.withConfirmation(run.block(::confirmationRequired)) } }
        coordinator.request.first { it != null }
        coordinator.enter("123 456")

        assertEquals("done", outcome.await().getOrThrow())
        coVerify(exactly = 1) { repository.confirm(null, "123456", null) }
        coVerify(exactly = 1) { repository.confirm(any(), any(), any()) }
    }

    @Test
    fun `TP-4_35x a recovery code typed as 7kq2-m3xd 4tra - confirm(recoveryCode = 7KQ2M3XD4TRA) (A-100)`() = runTest {
        val coordinator = coordinator()
        val run = Run("two_step", "done")

        val outcome = async { runCatching { coordinator.withConfirmation(run.block(::confirmationRequired)) } }
        coordinator.request.first { it != null }
        coordinator.toggleRecovery()
        coordinator.enter("7kq2-m3xd 4tra")

        assertEquals("done", outcome.await().getOrThrow())
        coVerify(exactly = 1) { repository.confirm(null, null, "7KQ2M3XD4TRA") }
        coVerify(exactly = 1) { repository.confirm(any(), any(), any()) }
    }

    @Test
    fun `TP-4_35x submit() twice at once - one confirm call, run once more (A-100 busy)`() = runTest {
        val coordinator = coordinator()
        val run = Run("password", "done")

        val outcome = async { runCatching { coordinator.withConfirmation(run.block(::confirmationRequired)) } }
        coordinator.request.first { it != null }
        coordinator.onValueChange("violet staircase umbrella")
        coordinator.submit()
        coordinator.submit()

        assertEquals("done", outcome.await().getOrThrow())
        coVerify(exactly = 1) { repository.confirm(any(), any(), any()) }
        assertEquals(2, run.calls.get())
    }

    @Test
    fun `TP-4_35x a new request after a cancel - the form reset (A-100)`() = runTest {
        val coordinator = coordinator()
        val first = Run("two_step", "first")
        val firstOutcome = async { runCatching { coordinator.withConfirmation(first.block(::confirmationRequired)) } }
        coordinator.request.first { it != null }
        coordinator.toggleRecovery()
        coordinator.onValueChange("7KQ2")
        coordinator.cancel()
        assertNull(firstOutcome.await().getOrThrow())

        val second = Run("two_step", "second")
        val secondOutcome = async { runCatching { coordinator.withConfirmation(second.block(::confirmationRequired)) } }
        coordinator.request.first { it != null }

        assertEquals(
            ConfirmFormState(useRecovery = false, value = "", error = null, formError = null, busy = false),
            coordinator.form.value,
        )
        coordinator.cancel()
        assertNull(secondOutcome.await().getOrThrow())
    }

    @Test
    fun `TP-4_35x code factor with 12345 - form error twostep_code_invalid, no confirm, the sheet stays (A-102)`() = runTest {
        val coordinator = coordinator()
        val run = Run("two_step", "done")

        val outcome = async { runCatching { coordinator.withConfirmation(run.block(::confirmationRequired)) } }
        coordinator.request.first { it != null }
        coordinator.enter("12345")
        runCurrent()

        assertEquals(R.string.twostep_code_invalid, coordinator.form.value.error)
        coVerify(exactly = 0) { repository.confirm(any(), any(), any()) }
        assertEquals(ConfirmFactor.TwoStep, coordinator.request.value)
        coordinator.cancel()
        assertNull(outcome.await().getOrThrow())
    }

    @Test
    fun `TP-4_35x recovery factor with 7KQ2-M3XD - form error twostep_recovery_invalid, no confirm (A-102)`() = runTest {
        val coordinator = coordinator()
        val run = Run("two_step", "done")

        val outcome = async { runCatching { coordinator.withConfirmation(run.block(::confirmationRequired)) } }
        coordinator.request.first { it != null }
        coordinator.toggleRecovery()
        coordinator.enter("7KQ2-M3XD")
        runCurrent()

        assertEquals(R.string.twostep_recovery_invalid, coordinator.form.value.error)
        coVerify(exactly = 0) { repository.confirm(any(), any(), any()) }
        coordinator.cancel()
        assertNull(outcome.await().getOrThrow())
    }

    // ---- TP-4.45 (b), A-104: no dismissal while a confirm is in flight ----

    /** A confirm() that waits for [gate]; [started] completes when it is entered. */
    private class HeldConfirm {
        val started = CompletableDeferred<Unit>()
        val gate = CompletableDeferred<Unit>()
    }

    private fun holdConfirm(answer: suspend () -> Instant): HeldConfirm {
        val held = HeldConfirm()
        coEvery { repository.confirm(any(), any(), any()) } coAnswers {
            held.started.complete(Unit)
            held.gate.await()
            answer()
        }
        return held
    }

    @Test
    fun `TP-4_45 submit() with confirm suspended, then cancel() - ignored, the sheet stays open, run() called again exactly once after confirm returns`() =
        runTest {
            val held = holdConfirm { Instant.parse("2026-11-15T10:20:00Z") }
            val coordinator = coordinator()
            val run = Run("password", "done")

            val outcome = async { runCatching { coordinator.withConfirmation(run.block(::confirmationRequired)) } }
            coordinator.request.first { it != null }
            coordinator.enter("violet staircase umbrella")
            held.started.await()
            assertTrue("busy while confirm runs", coordinator.form.value.busy)

            coordinator.cancel()
            runCurrent()

            assertEquals("the sheet stays open", ConfirmFactor.Password, coordinator.request.value)
            assertFalse(outcome.isCompleted)
            assertEquals(1, run.calls.get())

            held.gate.complete(Unit)

            assertEquals("done", outcome.await().getOrThrow())
            assertEquals("run() called again exactly once", 2, run.calls.get())
            coVerify(exactly = 1) { repository.confirm("violet staircase umbrella", null, null) }
            assertNull(coordinator.request.first { it == null })
        }

    @Test
    fun `TP-4_45x cancel() while busy ignored, then confirm answered INVALID_CREDENTIALS - confirm_password_wrong, cancel() works again, null, run not rerun`() =
        runTest {
            val held = holdConfirm { throw ApiException(ApiError.Defined("INVALID_CREDENTIALS", 401, null)) }
            val coordinator = coordinator()
            val run = Run("password", "done")

            val outcome = async { runCatching { coordinator.withConfirmation(run.block(::confirmationRequired)) } }
            coordinator.request.first { it != null }
            coordinator.enter("wrong password")
            held.started.await()
            coordinator.cancel()
            runCurrent()
            assertEquals(ConfirmFactor.Password, coordinator.request.value)

            held.gate.complete(Unit)
            coordinator.form.first { !it.busy && it.error != null }
            assertEquals(PASSWORD_WRONG, text(coordinator.form.value.error))
            coordinator.cancel()

            assertNull(outcome.await().getOrThrow())
            assertEquals(1, run.calls.get())
            assertNull(coordinator.request.first { it == null })
        }
}
