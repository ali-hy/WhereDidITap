// F-208 SignInViewModel's Google paths and F-221 (identity LLD §8.2's S-6 block, A-123; HLD J-3):
// continueWithGoogle, maybeOneTap through OneTapGate, and GoogleLinkedNotice. TP-6.36 (a) to (c)
// and (e) to (g), TP-6.41's sign-in rows, F-221's two classes, plus TP-6.36x and TP-6.41x.
// TP-6.36 (d) (the route) is ui/SignInRouteOneTapTest.
// Setup per TP-6.36: a MockK AuthRepository and TokenStore, a real OutboxOwnerGuard (over a MockK
// OutboxDao, empty, and a relaxed OutboxRepository), a FakeGoogleClient (isAvailable true), one
// OneTapGate per test unless it says otherwise, a real GoogleLinkedNotice;
// Dispatchers.setMain(StandardTestDispatcher) so viewModelScope runs on virtual time. `log` records
// commitSignIn and onSignedIn in order (with the notice's value at onSignedIn).
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
package com.budmon.app.identity

import com.budmon.app.R
import com.budmon.app.core.error.Operation
import com.budmon.app.core.error.UiText
import com.budmon.app.core.network.ApiError
import com.budmon.app.core.outbox.OutboxDao
import com.budmon.app.core.outbox.OutboxRepository
import com.budmon.app.identity.google.GoogleCredentialResult
import com.budmon.app.identity.google.GoogleLinkedNotice
import com.budmon.app.identity.google.OneTapGate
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

private const val CHALLENGE_TOKEN = "bmc_CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC"

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
class SignInViewModelGoogleTest {
    private val log = mutableListOf<String>()

    private val pending = PendingSignIn(
        session = storedSession(Instant.parse("2026-12-15T10:00:00Z")),
        deviceToken = "bmd_" + "D".repeat(43),
        me = ME,
        viaGoogle = true,
    )

    private val repository = mockk<AuthRepository> {
        coEvery { googleNonce(GoogleIntent.SignIn) } returns GOOGLE_NONCE
        coEvery { googleAndroid(any(), any()) } returns GoogleSignInOutcome.Ready(pending, googleLinked = false)
        coEvery { commitSignIn(any()) } answers { log += "commit viaGoogle=${firstArg<PendingSignIn>().viaGoogle}" }
        coEvery { abandonSignIn(any()) } answers { log += "abandon" }
    }

    /** usedGoogleBefore() as the store reports it. */
    private var usedGoogleBefore = true
    private var lastEmail: String? = null
    private val tokenStore = mockk<TokenStore>(relaxed = true) {
        coEvery { usedGoogleBefore() } answers { usedGoogleBefore }
        coEvery { lastEmail() } answers { lastEmail }
        coEvery { outboxOwnerUserId() } returns null
    }
    private val dao = mockk<OutboxDao> { coEvery { countAll() } returns 0 }
    private val outbox = mockk<OutboxRepository>(relaxed = true)
    private val guard = OutboxOwnerGuard(dao, tokenStore, outbox, repository)

    private val google = FakeGoogleClient()
    private val gate = OneTapGate()
    private val notice = GoogleLinkedNotice()
    private val activity = anyActivity()

    private val onSignedIn: (Me) -> Unit = { me -> log += "signedIn ${me.id} notice=${notice.pending.value}" }
    private val challenges = mutableListOf<TwoStepChallenge>()
    private val onTwoStep: (TwoStepChallenge) -> Unit = { challenges += it }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

    private fun TestScope.viewModel(
        client: FakeGoogleClient = google,
        oneTap: OneTapGate = gate,
    ): SignInViewModel {
        Dispatchers.setMain(StandardTestDispatcher(testScheduler))
        return SignInViewModel(repository, guard, tokenStore, google = client, oneTap = oneTap, linkedNotice = notice)
            .also { advanceUntilIdle() }
    }

    private fun TestScope.button(vm: SignInViewModel, isOnline: Boolean = true) {
        vm.continueWithGoogle(activity, isOnline, onSignedIn, onTwoStep)
        advanceUntilIdle()
    }

    private fun TestScope.oneTap(vm: SignInViewModel, isOnline: Boolean = true) {
        vm.maybeOneTap(activity, isOnline, onSignedIn, onTwoStep)
        advanceUntilIdle()
    }

    private fun failure(key: String, status: Int, email: String? = null) =
        ApiException(ApiError.Defined(key, status, email?.let { buildJsonObject { put("email", it) } }))

    // ---- F-221 ----

    @Test
    fun `TP-6_36 OneTapGate - the first tryConsume is true, every later one false, a new gate (a new process) is true again`() {
        val first = OneTapGate()

        val answers = listOf(first.tryConsume(), first.tryConsume(), first.tryConsume())

        assertEquals(listOf(true, false, false), answers)
        assertTrue(OneTapGate().tryConsume())
    }

    @Test
    fun `TP-6_41x GoogleLinkedNotice - false at first, post makes it true, consume false again`() {
        val linked = GoogleLinkedNotice()
        val initially = linked.pending.value

        linked.post()
        val posted = linked.pending.value
        linked.consume()

        assertFalse(initially)
        assertTrue(posted)
        assertFalse(linked.pending.value)
    }

    // ---- TP-6.36: one-tap ----

    @Test
    fun `TP-6_36 (a) usedGoogleBefore, online - maybeOneTap twice - google_signIn(oneTap = true) once`() = runTest {
        val vm = viewModel()

        oneTap(vm)
        oneTap(vm)

        assertEquals(listOf(FakeGoogleClient.Call(GOOGLE_NONCE, oneTap = true)), google.calls)
        coVerify(exactly = 1) { repository.googleNonce(GoogleIntent.SignIn) }
    }

    @Test
    fun `TP-6_36 (b) a new OneTapGate (a process start) - maybeOneTap calls once more`() = runTest {
        oneTap(viewModel())
        assertEquals(1, google.calls.size)

        oneTap(viewModel(oneTap = OneTapGate()))

        assertEquals(2, google.calls.size)
        assertTrue(google.calls.all { it.oneTap })
    }

    @Test
    fun `TP-6_36 (c) usedGoogleBefore false - maybeOneTap, then usedGoogleBefore true and maybeOneTap with the same gate - no call either time`() =
        runTest {
            usedGoogleBefore = false
            val vm = viewModel()

            oneTap(vm)
            usedGoogleBefore = true
            oneTap(vm)

            assertTrue(google.calls.isEmpty())
            coVerify(exactly = 0) { repository.googleNonce(any()) }
        }

    @Test
    fun `TP-6_36 (e) one-tap answering Cancelled, NoAccount, Failed - no formError, the form unchanged`() = runTest {
        for (answer in listOf(GoogleCredentialResult.Cancelled, GoogleCredentialResult.NoAccount, GoogleCredentialResult.Failed)) {
            val client = FakeGoogleClient().also { it.answer = { answer } }
            val vm = viewModel(client = client, oneTap = OneTapGate())
            vm.onEmailChange("typed@example.com")
            val before = vm.form

            oneTap(vm)

            assertEquals("one call for $answer", 1, client.calls.size)
            assertNull("no formError for $answer", vm.form.formError)
            assertEquals("the form unchanged for $answer", before, vm.form)
        }
        coVerify(exactly = 0) { repository.googleAndroid(any(), any()) }
    }

    @Test
    fun `TP-6_36 (e) one-tap with googleNonce throwing Network - no formError, no Credential Manager call, the form unchanged`() = runTest {
        coEvery { repository.googleNonce(GoogleIntent.SignIn) } throws ApiException(ApiError.Network)
        val vm = viewModel()
        val before = vm.form

        oneTap(vm)

        assertNull(vm.form.formError)
        assertEquals(before, vm.form)
        assertTrue(google.calls.isEmpty())
    }

    @Test
    fun `TP-6_36 (f) one-tap Token with googleAndroid Ready - commitSignIn with viaGoogle, then onSignedIn`() = runTest {
        val vm = viewModel()

        oneTap(vm)

        coVerify(exactly = 1) { repository.googleAndroid(GOOGLE_ID_TOKEN, null) }
        assertEquals(listOf("commit viaGoogle=true", "signedIn ${ME.id} notice=false"), log)
        assertNull(vm.form.formError)
    }

    @Test
    fun `TP-6_36 (f) one-tap Token with googleAndroid throwing GOOGLE_ACCOUNT_UNKNOWN {email} - formError error_google_account_unknown with the email`() =
        runTest {
            val unknown = failure("GOOGLE_ACCOUNT_UNKNOWN", 404, email = "new@gmail.example")
            coEvery { repository.googleAndroid(any(), any()) } throws unknown
            val vm = viewModel()

            oneTap(vm)

            val formError = vm.form.formError
            assertEquals(IdentityErrorMessages.forError(unknown.error, Operation.Read), formError)
            assertEquals(R.string.error_google_account_unknown, formError?.resId)
            assertTrue(formError?.args.orEmpty().any { it.toString().contains("new@gmail.example") })
            assertTrue(log.isEmpty())
        }

    @Test
    fun `TP-6_36 (g) offline - no call, isAvailable false - no call`() = runTest {
        oneTap(viewModel(), isOnline = false)
        val unavailable = FakeGoogleClient(isAvailable = false)
        oneTap(viewModel(client = unavailable, oneTap = OneTapGate()))

        assertTrue(google.calls.isEmpty())
        assertTrue(unavailable.calls.isEmpty())
        coVerify(exactly = 0) { repository.googleNonce(any()) }
    }

    @Test
    fun `TP-6_36x an offline first maybeOneTap consumes the gate - a later online one does nothing`() = runTest {
        val vm = viewModel()

        oneTap(vm, isOnline = false)
        oneTap(vm, isOnline = true)

        assertTrue(google.calls.isEmpty())
    }

    // ---- TP-6.41: the button ----

    @Test
    fun `TP-6_41 continueWithGoogle → Token → Ready(googleLinked = true) - nonce for SignIn, signIn(oneTap = false), commitSignIn with viaGoogle, the notice posted, then onSignedIn`() =
        runTest {
            coEvery { repository.googleAndroid(GOOGLE_ID_TOKEN, null) } returns GoogleSignInOutcome.Ready(pending, googleLinked = true)
            val vm = viewModel()

            button(vm)

            assertEquals(listOf(FakeGoogleClient.Call(GOOGLE_NONCE, oneTap = false)), google.calls)
            assertEquals(listOf("commit viaGoogle=true", "signedIn ${ME.id} notice=true"), log)
            assertTrue(notice.pending.value)
            assertFalse(vm.form.busy)
            assertNull(vm.form.formError)
        }

    @Test
    fun `TP-6_41x Ready with googleLinked false - no notice`() = runTest {
        val vm = viewModel()

        button(vm)

        assertEquals(listOf("commit viaGoogle=true", "signedIn ${ME.id} notice=false"), log)
        assertFalse(notice.pending.value)
    }

    @Test
    fun `TP-6_41 continueWithGoogle → TwoStepRequired - onTwoStep with password null, viaGoogle, the last email`() = runTest {
        lastEmail = ME.email
        val expiresAt = Instant.parse("2026-11-15T10:05:00Z")
        coEvery { repository.googleAndroid(any(), any()) } returns GoogleSignInOutcome.TwoStepRequired(CHALLENGE_TOKEN, expiresAt)
        val vm = viewModel()

        button(vm)

        assertEquals(listOf(TwoStepChallenge(CHALLENGE_TOKEN, expiresAt, ME.email, null, viaGoogle = true)), challenges)
        assertTrue(log.isEmpty())
    }

    @Test
    fun `TP-6_41x TwoStepRequired with no last email - the challenge's email is empty`() = runTest {
        val expiresAt = Instant.parse("2026-11-15T10:05:00Z")
        coEvery { repository.googleAndroid(any(), any()) } returns GoogleSignInOutcome.TwoStepRequired(CHALLENGE_TOKEN, expiresAt)
        val vm = viewModel()

        button(vm)

        assertEquals("", challenges.single().email)
        assertNull(challenges.single().password)
    }

    @Test
    fun `TP-6_41 continueWithGoogle → Cancelled - formError google_cancelled`() = runTest {
        google.answer = { GoogleCredentialResult.Cancelled }
        val vm = viewModel()

        button(vm)

        assertEquals(UiText(R.string.google_cancelled), vm.form.formError)
        coVerify(exactly = 0) { repository.googleAndroid(any(), any()) }
    }

    @Test
    fun `TP-6_41 continueWithGoogle → NoAccount, and Failed - formError error_google_signin_failed`() = runTest {
        google.answer = { GoogleCredentialResult.NoAccount }
        val vm = viewModel()
        button(vm)
        val afterNoAccount = vm.form.formError
        google.answer = { GoogleCredentialResult.Failed }
        button(vm)

        assertEquals(UiText(R.string.error_google_signin_failed), afterNoAccount)
        assertEquals(UiText(R.string.error_google_signin_failed), vm.form.formError)
    }

    @Test
    fun `TP-6_41 continueWithGoogle with googleAndroid throwing GOOGLE_EMAIL_UNVERIFIED - that key's text (Operation_Read), the email field untouched`() =
        runTest {
            val unverified = failure("GOOGLE_EMAIL_UNVERIFIED", 400)
            coEvery { repository.googleAndroid(any(), any()) } throws unverified
            val vm = viewModel()
            vm.onEmailChange("typed@example.com")

            button(vm)

            assertEquals(IdentityErrorMessages.forError(unverified.error, Operation.Read), vm.form.formError)
            assertEquals(R.string.error_google_email_unverified, vm.form.formError?.resId)
            assertEquals("typed@example.com", vm.form.email)
            assertFalse(vm.form.busy)
        }

    @Test
    fun `TP-6_41 continueWithGoogle offline - formError signin_offline, no call`() = runTest {
        val vm = viewModel()

        button(vm, isOnline = false)

        assertEquals(UiText(R.string.signin_offline), vm.form.formError)
        assertTrue(google.calls.isEmpty())
        coVerify(exactly = 0) { repository.googleNonce(any()) }
    }

    @Test
    fun `TP-6_41 continueWithGoogle while busy - ignored (one nonce, one Credential Manager call)`() = runTest {
        google.hold()
        val vm = viewModel()

        vm.continueWithGoogle(activity, true, onSignedIn, onTwoStep)
        advanceUntilIdle()
        assertTrue(vm.form.busy)
        vm.continueWithGoogle(activity, true, onSignedIn, onTwoStep)
        advanceUntilIdle()
        google.release()
        advanceUntilIdle()

        assertEquals(1, google.calls.size)
        coVerify(exactly = 1) { repository.googleNonce(GoogleIntent.SignIn) }
        assertEquals(1, log.count { it.startsWith("signedIn") })
        assertFalse(vm.form.busy)
    }

    @Test
    fun `TP-6_41x continueWithGoogle when Google isn't available - ignored, googleAvailable mirrors isAvailable`() = runTest {
        val unavailable = FakeGoogleClient(isAvailable = false)
        val vm = viewModel(client = unavailable)

        button(vm)

        assertFalse(vm.googleAvailable)
        assertTrue(viewModel(oneTap = OneTapGate()).googleAvailable)
        assertTrue(unavailable.calls.isEmpty())
        assertNull(vm.form.formError)
    }

    @Test
    fun `TP-6_41x continueWithGoogle → SignUp (a sign_in nonce can't sign up) - ApiError Unknown's text (Operation_Read), nothing committed`() =
        runTest {
            coEvery { repository.googleAndroid(any(), any()) } returns GoogleSignInOutcome.SignUp("bmt_" + "T".repeat(43), "g@x.com", null)
            val vm = viewModel()

            button(vm)

            assertEquals(IdentityErrorMessages.forError(ApiError.Unknown, Operation.Read), vm.form.formError)
            assertTrue(log.isEmpty())
        }

    @Test
    fun `TP-6_41x continueWithGoogle with googleNonce throwing RATE_LIMITED - that key's text, no Credential Manager call`() = runTest {
        val limited = ApiException(ApiError.Defined("RATE_LIMITED", 429, buildJsonObject { put("retryAfterSeconds", 60) }))
        coEvery { repository.googleNonce(GoogleIntent.SignIn) } throws limited
        val vm = viewModel()

        button(vm)

        assertEquals(IdentityErrorMessages.forError(limited.error, Operation.Read), vm.form.formError)
        assertTrue(google.calls.isEmpty())
    }
}
