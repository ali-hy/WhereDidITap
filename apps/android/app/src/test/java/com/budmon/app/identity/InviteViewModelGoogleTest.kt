// F-212 InviteViewModel's Google sign-up (identity LLD §8.2's S-6 block, A-123; HLD J-1, J-2):
// continueWithGoogle, the Google set-up mode (googleEmail, the ticket in memory), submit through
// acceptInvitationWithGoogle, SIGNUP_TICKET_INVALID and backToJoin. TP-6.41's Invite rows, plus TP-6.41x.
// TP-6.55 (a) to (c) and (e) (A-132): GOOGLE_ACCOUNT_IN_USE's own invitation text.
// TP-7.39x (A-145): the Google submit, prefill and blank check use trimDisplayName.
// acceptInvitationWithGoogle's body is AuthRepositoryGoogleTest.
// Setup: a MockK AuthRepository (preview, options, Google calls), the real OutboxOwnerGuard over a MockK
// OutboxDao (empty) and relaxed MockK TokenStore and OutboxRepository, a FakeGoogleClient;
// Dispatchers.setMain(StandardTestDispatcher); the default locale pinned to en-EG (F-212's default
// currency comes from it), restored after each test.
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
package com.budmon.app.identity

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import com.budmon.app.R
import com.budmon.app.core.error.Operation
import com.budmon.app.core.error.UiText
import com.budmon.app.core.network.ApiError
import com.budmon.app.core.outbox.OutboxDao
import com.budmon.app.core.outbox.OutboxRepository
import com.budmon.app.identity.google.GoogleCredentialResult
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
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.time.Instant
import java.util.Locale

private const val TICKET = "bmt_signup-ticket-0123456789abcdefABCDEF"
private const val GOOGLE_EMAIL = "mona.h@gmail.example"

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
class InviteViewModelGoogleTest {
    private val token = "bmi_" + "Ab-_cdEFghIJklMNopQRstUVwxYZ0123456789-_abc"
    private val preview = InvitationPreview(
        email = "mona@example.com",
        inviterName = "Ahmed",
        expiresAt = Instant.parse("2026-11-20T10:00:00Z"),
        origin = "direct",
    )
    private val options = SignUpOptions(currencies = listOf("EGP", "USD"), locales = listOf("en"))
    private val pending = PendingSignIn(
        session = storedSession(Instant.parse("2026-12-15T10:00:00Z")),
        deviceToken = "bmd_" + "D".repeat(43),
        me = ME,
        viaGoogle = true,
    )

    private val repository = mockk<AuthRepository> {
        coEvery { previewInvitation(token) } returns preview
        coEvery { signUpOptions() } returns options
        coEvery { googleNonce(GoogleIntent.SignUp) } returns GOOGLE_NONCE
        coEvery { googleAndroid(GOOGLE_ID_TOKEN, token) } returns GoogleSignInOutcome.SignUp(TICKET, GOOGLE_EMAIL, "Mona G.")
        coEvery { acceptInvitationWithGoogle(any(), any(), any(), any(), any(), any(), any()) } returns pending
        coEvery { acceptInvitation(any(), any(), any(), any(), any(), any(), any()) } returns pending
        coEvery { commitSignIn(any()) } returns Unit
    }
    private val dao = mockk<OutboxDao> { coEvery { countAll() } returns 0 }
    private val tokenStore = mockk<TokenStore>(relaxed = true) { coEvery { outboxOwnerUserId() } returns null }
    private val outbox = mockk<OutboxRepository>(relaxed = true)
    private val guard = OutboxOwnerGuard(dao, tokenStore, outbox, repository)
    private val google = FakeGoogleClient()
    private val activity = anyActivity()
    private val savedLocale = Locale.getDefault()

    @Before
    fun pinLocale() {
        Locale.setDefault(Locale.forLanguageTag("en-EG"))
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
        Locale.setDefault(savedLocale)
    }

    /** A view model on the join screen for [token]. */
    private fun TestScope.joined(client: FakeGoogleClient = google): InviteViewModel {
        Dispatchers.setMain(StandardTestDispatcher(testScheduler))
        val vm = InviteViewModel(repository, guard, google = client)
        vm.open(token)
        advanceUntilIdle()
        assertEquals(InviteState.Join(preview), vm.state)
        return vm
    }

    /** Continues with Google from the join screen into Google set-up. */
    private fun TestScope.googleSetUp(): InviteViewModel {
        val vm = joined()
        vm.continueWithGoogle(activity)
        advanceUntilIdle()
        assertEquals(InviteState.SetUp(preview, options), vm.state)
        return vm
    }

    private fun failure(key: String, status: Int, data: JsonObject? = null) =
        ApiException(ApiError.Defined(key, status, data))

    // ---- TP-6.41 Invite ----

    @Test
    fun `TP-6_41 continueWithGoogle answering SignUp with another Google email and a suggested name - SetUp, googleEmail set, the name prefilled`() =
        runTest {
            val vm = joined()

            vm.continueWithGoogle(activity)
            advanceUntilIdle()

            coVerify(exactly = 1) { repository.googleNonce(GoogleIntent.SignUp) }
            assertEquals(listOf(FakeGoogleClient.Call(GOOGLE_NONCE, oneTap = false)), google.calls.toList())
            coVerify(exactly = 1) { repository.googleAndroid(GOOGLE_ID_TOKEN, token) }
            assertEquals(InviteState.SetUp(preview, options), vm.state)
            assertEquals(GOOGLE_EMAIL, vm.googleEmail)
            assertEquals("Mona G.", vm.name)
            assertEquals("EGP", vm.currency)
            assertNull(vm.formError)
            assertFalse(vm.busy)
        }

    @Test
    fun `TP-6_41 submit in Google mode - no password check, acceptInvitationWithGoogle with the ticket, then onDone(me)`() = runTest {
        val vm = googleSetUp()
        var done: Me? = null

        vm.submit { done = it }
        advanceUntilIdle()

        assertNull("the password isn't checked", vm.passwordError)
        coVerify(exactly = 1) {
            repository.acceptInvitationWithGoogle(token, preview.email, "Mona G.", "en", any(), "EGP", TICKET)
        }
        coVerify(exactly = 0) { repository.acceptInvitation(any(), any(), any(), any(), any(), any(), any()) }
        coVerify(exactly = 1) { repository.commitSignIn(pending) }
        assertEquals(ME, done)
    }

    @Test
    fun `TP-6_41 submit answering SIGNUP_TICKET_INVALID - Join with setup_ticket_expired, the ticket and googleEmail cleared`() = runTest {
        coEvery { repository.acceptInvitationWithGoogle(any(), any(), any(), any(), any(), any(), any()) } throws
            failure("SIGNUP_TICKET_INVALID", 400)
        val vm = googleSetUp()

        vm.submit { }
        advanceUntilIdle()

        assertEquals(InviteState.Join(preview), vm.state)
        assertEquals(UiText(R.string.setup_ticket_expired), vm.formError)
        assertNull(vm.googleEmail)

        // The ticket is gone: the password path now runs, with its own check.
        vm.usePassword()
        advanceUntilIdle()
        assertNull(vm.googleEmail)
        vm.password = "violet staircase umbrella"
        vm.submit { }
        advanceUntilIdle()
        coVerify(exactly = 1) { repository.acceptInvitationWithGoogle(any(), any(), any(), any(), any(), any(), any()) }
        coVerify(exactly = 1) {
            repository.acceptInvitation(token, preview.email, "Mona G.", any(), any(), any(), "violet staircase umbrella")
        }
    }

    @Test
    fun `TP-6_41 googleAndroid answering INVITATION_EXPIRED - Problem(Expired) with the inviter and origin`() = runTest {
        val expiredAt = Instant.parse("2026-11-20T10:00:00Z")
        coEvery { repository.googleAndroid(any(), any()) } throws
            failure("INVITATION_EXPIRED", 410, buildJsonObject { put("expiredAt", expiredAt.toString()) })
        val vm = joined()

        vm.continueWithGoogle(activity)
        advanceUntilIdle()

        assertEquals(InviteState.Problem(InviteProblem.Expired(expiredAt), inviter = "Ahmed", origin = "direct"), vm.state)
        assertNull(vm.googleEmail)
    }

    @Test
    fun `TP-6_41 backToJoin from Google set-up - Join, the ticket and googleEmail cleared`() = runTest {
        val vm = googleSetUp()

        vm.backToJoin()

        assertEquals(InviteState.Join(preview), vm.state)
        assertNull(vm.googleEmail)
        vm.usePassword()
        advanceUntilIdle()
        assertNull("password set-up after backToJoin", vm.googleEmail)
        vm.password = "short"
        vm.submit { }
        advanceUntilIdle()
        assertEquals(R.string.password_too_short, vm.passwordError)
        coVerify(exactly = 0) { repository.acceptInvitationWithGoogle(any(), any(), any(), any(), any(), any(), any()) }
    }

    // ---- TP-6.41x ----

    @Test
    fun `TP-6_41x continueWithGoogle with a name already typed - the name kept`() = runTest {
        val vm = joined()
        vm.name = "Mona"

        vm.continueWithGoogle(activity)
        advanceUntilIdle()

        assertEquals("Mona", vm.name)
        assertEquals(GOOGLE_EMAIL, vm.googleEmail)
    }

    @Test
    fun `TP-6_41x SignUp with suggestedName null - the name stays blank`() = runTest {
        coEvery { repository.googleAndroid(any(), any()) } returns GoogleSignInOutcome.SignUp(TICKET, GOOGLE_EMAIL, null)
        val vm = joined()

        vm.continueWithGoogle(activity)
        advanceUntilIdle()

        assertEquals("", vm.name)
        assertEquals(GOOGLE_EMAIL, vm.googleEmail)
    }

    // ---- TP-7.39x: the name trim in Google set-up (A-145) ----

    @Test
    fun `TP-7_39x Google-mode submit with name U+3000 'Mona' U+FEFF - acceptInvitationWithGoogle gets Mona`() = runTest {
        val vm = googleSetUp()
        vm.name = "　Mona﻿"

        vm.submit { }
        advanceUntilIdle()

        assertNull(vm.nameError)
        coVerify(exactly = 1) {
            repository.acceptInvitationWithGoogle(token, preview.email, "Mona", any(), any(), any(), TICKET)
        }
    }

    @Test
    fun `TP-7_39x a suggested name with U+00A0 and U+FEFF at the ends - prefilled trimmed`() = runTest {
        coEvery { repository.googleAndroid(any(), any()) } returns
            GoogleSignInOutcome.SignUp(TICKET, GOOGLE_EMAIL, " Mona G.﻿")
        val vm = joined()

        vm.continueWithGoogle(activity)
        advanceUntilIdle()

        assertEquals("Mona G.", vm.name)
    }

    @Test
    fun `TP-7_39x a typed name of U+FEFF U+3000 is blank - the suggested name replaces it`() = runTest {
        val vm = joined()
        vm.name = "﻿　"

        vm.continueWithGoogle(activity)
        advanceUntilIdle()

        assertEquals("Mona G.", vm.name)
    }

    @Test
    fun `TP-7_39x a typed name of U+001F isn't blank - kept, not prefilled`() = runTest {
        val vm = joined()
        vm.name = "\u001F"

        vm.continueWithGoogle(activity)
        advanceUntilIdle()

        assertEquals("\u001F", vm.name)
    }

    @Test
    fun `TP-6_41x continueWithGoogle Cancelled - formError google_cancelled, still Join, NoAccount, Failed - error_google_signin_failed`() = runTest {
        val vm = joined()

        google.answer = { GoogleCredentialResult.Cancelled }
        vm.continueWithGoogle(activity)
        advanceUntilIdle()
        assertEquals(UiText(R.string.google_cancelled), vm.formError)
        assertEquals(InviteState.Join(preview), vm.state)

        for (answer in listOf(GoogleCredentialResult.NoAccount, GoogleCredentialResult.Failed)) {
            google.answer = { answer }
            vm.continueWithGoogle(activity)
            advanceUntilIdle()
            assertEquals(answer.toString(), UiText(R.string.error_google_signin_failed), vm.formError)
        }
        coVerify(exactly = 0) { repository.googleAndroid(any(), any()) }
        assertNull(vm.googleEmail)
    }

    @Test
    fun `TP-6_41 googleAndroid answering Ready (a sign_up nonce never signs in) - ApiError Unknown's create text (A-124), still Join, nothing committed`() =
        runTest {
            coEvery { repository.googleAndroid(any(), any()) } returns GoogleSignInOutcome.Ready(pending, googleLinked = false)
            val vm = joined()

            vm.continueWithGoogle(activity)
            advanceUntilIdle()

            assertEquals(IdentityErrorMessages.forError(ApiError.Unknown, Operation.Create), vm.formError)
            assertEquals(InviteState.Join(preview), vm.state)
            assertNull(vm.googleEmail)
            assertFalse(vm.busy)
            coVerify(exactly = 0) { repository.commitSignIn(any()) }
        }

    @Test
    fun `TP-6_41 googleAndroid answering TwoStepRequired - ApiError Unknown's create text (A-124), still Join, nothing committed`() =
        runTest {
            coEvery { repository.googleAndroid(any(), any()) } returns
                GoogleSignInOutcome.TwoStepRequired("bmc_" + "C".repeat(43), Instant.parse("2026-11-15T10:05:00Z"))
            val vm = joined()

            vm.continueWithGoogle(activity)
            advanceUntilIdle()

            assertEquals(IdentityErrorMessages.forError(ApiError.Unknown, Operation.Create), vm.formError)
            assertEquals(InviteState.Join(preview), vm.state)
            assertNull(vm.googleEmail)
            assertFalse(vm.busy)
            coVerify(exactly = 0) { repository.commitSignIn(any()) }
        }

    // ---- TP-6.55 (A-132): the invitation page's own "already used" text ----

    /** R.string.invite_google_account_in_use, looked up by name so a missing string fails only these cases. */
    private fun inviteInUse(): Int {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val id = context.resources.getIdentifier("invite_google_account_in_use", "string", context.packageName)
        assertTrue("string invite_google_account_in_use exists", id != 0)
        return id
    }

    @Test
    fun `TP-6_55 (a) continueWithGoogle with googleAndroid throwing GOOGLE_ACCOUNT_IN_USE - still Join, formError invite_google_account_in_use`() =
        runTest {
            coEvery { repository.googleAndroid(any(), any()) } throws failure("GOOGLE_ACCOUNT_IN_USE", 409)
            val vm = joined()

            vm.continueWithGoogle(activity)
            advanceUntilIdle()

            assertEquals(InviteState.Join(preview), vm.state)
            assertEquals(UiText(inviteInUse()), vm.formError)
            assertNull(vm.googleEmail)
        }

    @Test
    fun `TP-6_55 (b) Google-mode submit with acceptInvitationWithGoogle throwing GOOGLE_ACCOUNT_IN_USE - Join, ticket and googleEmail cleared, formError invite_google_account_in_use`() =
        runTest {
            coEvery { repository.acceptInvitationWithGoogle(any(), any(), any(), any(), any(), any(), any()) } throws
                failure("GOOGLE_ACCOUNT_IN_USE", 409)
            val vm = googleSetUp()

            vm.submit { }
            advanceUntilIdle()

            assertEquals(InviteState.Join(preview), vm.state)
            assertEquals(UiText(inviteInUse()), vm.formError)
            assertNull(vm.googleEmail)

            // The ticket is gone: the password path runs next.
            vm.usePassword()
            advanceUntilIdle()
            vm.password = "violet staircase umbrella"
            vm.submit { }
            advanceUntilIdle()
            coVerify(exactly = 1) { repository.acceptInvitationWithGoogle(any(), any(), any(), any(), any(), any(), any()) }
            coVerify(exactly = 1) { repository.acceptInvitation(any(), any(), any(), any(), any(), any(), "violet staircase umbrella") }
        }

    @Test
    fun `TP-6_55 (c) Google-mode submit with acceptInvitationWithGoogle throwing GOOGLE_ACCOUNT_NOT_ALLOWED - formError error_google_account_not_allowed`() =
        runTest {
            coEvery { repository.acceptInvitationWithGoogle(any(), any(), any(), any(), any(), any(), any()) } throws
                failure("GOOGLE_ACCOUNT_NOT_ALLOWED", 403)
            val vm = googleSetUp()

            vm.submit { }
            advanceUntilIdle()

            assertEquals(UiText(R.string.error_google_account_not_allowed), vm.formError)
        }

    @Test
    fun `TP-6_55 (e) invite_google_account_in_use reads the two sentences`() {
        val context = ApplicationProvider.getApplicationContext<Context>()

        assertEquals(
            "This Google account is already used by another account. Use a different Google account or a password.",
            context.getString(inviteInUse()),
        )
    }

    @Test
    fun `TP-6_41x googleAvailable follows the client's isAvailable`() = runTest {
        assertFalse(joined(FakeGoogleClient(isAvailable = false)).googleAvailable)
        assertTrue(joined().googleAvailable)
    }

    @Test
    fun `TP-6_41 continueWithGoogle with isAvailable false - ignored (A-124), no nonce, no Credential Manager call, nothing changed`() =
        runTest {
            val unavailable = FakeGoogleClient(isAvailable = false)
            val vm = joined(unavailable)

            vm.continueWithGoogle(activity)
            advanceUntilIdle()

            coVerify(exactly = 0) { repository.googleNonce(any()) }
            assertTrue(unavailable.calls.isEmpty())
            assertEquals(InviteState.Join(preview), vm.state)
            assertFalse(vm.busy)
            assertNull(vm.formError)
            assertNull(vm.googleEmail)
        }

    @Test
    fun `TP-6_41x continueWithGoogle twice while busy - one Credential Manager call`() = runTest {
        google.hold()
        val vm = joined()

        vm.continueWithGoogle(activity)
        runCurrent()
        assertTrue(vm.busy)
        vm.continueWithGoogle(activity)
        runCurrent()
        google.release()
        advanceUntilIdle()

        assertEquals(1, google.calls.size)
        coVerify(exactly = 1) { repository.googleNonce(GoogleIntent.SignUp) }
    }
}
