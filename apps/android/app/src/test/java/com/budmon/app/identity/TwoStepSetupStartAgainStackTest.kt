// QA Q-7 (HLD J-7 step 2, A-100): Start again after an expired setup, when the access token and
// the step-up have both lapsed too, opens "Confirm it's you" and then shows the new secret.
// The real stack: AuthRepository over AppModule's clients (AuthInterceptor, F-203's refresh) and
// MockWebServer; the real ConfirmationCoordinator; TwoStepSetupViewModel on a TestTimeSource.
// viewModelScope runs on its own thread (setMain), so the waits poll with `eventually`.
// Extra cases for TP-4.34 (TP-4.34x); IDs ending in "x" are test-architect additions.
package com.budmon.app.identity

import com.budmon.app.core.di.AppModule
import com.budmon.app.identity.net.AuthInterceptor
import com.budmon.app.identity.net.TokenRefreshAuthenticator
import com.budmon.app.identity.store.TokenStore
import io.mockk.mockk
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.util.concurrent.Executors
import kotlin.time.Duration.Companion.minutes
import kotlin.time.TestTimeSource

private const val VERSION = 7
private const val PASSWORD = "violet staircase umbrella"

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
class TwoStepSetupStartAgainStackTest {
    private val server = MockWebServer()
    private val http = PathDispatcher()
    private val store: TokenStore = testTokenStore()
    private val old: WireTokens = wireTokens('O')
    private val new: WireTokens = wireTokens('N', deviceToken = null)
    private val main: ExecutorCoroutineDispatcher = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
    private val time = TestTimeSource()

    private val otpauth = "otpauth://totp/x:mona%40example.com?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP"
    private val secretJson =
        """{"secret":"JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP","otpauthUri":"$otpauth","expiresAt":"2026-11-15T10:10:00.000Z"}"""

    /** After the setup has expired: the old access token is refused and a step-up is needed. */
    @Volatile private var lapsed = false

    @Volatile private var confirmed = false

    private lateinit var coordinator: ConfirmationCoordinator
    private lateinit var vm: TwoStepSetupViewModel

    @Before
    fun setUp() {
        Dispatchers.setMain(main)
        runBlocking {
            store.resetAll()
            store.save(old.stored(userId = ME.id))
        }
        http.answers[PATH_REFRESH] = { jsonResponse(refreshJson(new)) }
        http.answers[PATH_TWO_STEP_SETUP] = { request ->
            when {
                !lapsed -> jsonResponse(secretJson)
                request.authorization != "Bearer ${new.accessToken}" -> unauthenticated()
                !confirmed -> definedError("CONFIRMATION_REQUIRED", 403, """{"factor":"password"}""")
                else -> jsonResponse(secretJson)
            }
        }
        http.answers[PATH_CONFIRM] = { request ->
            if (request.authorization == "Bearer ${new.accessToken}") {
                confirmed = true
                jsonResponse("""{"confirmedUntil":"2026-11-15T10:40:00.000Z"}""")
            } else {
                unauthenticated()
            }
        }
        server.dispatcher = http
        server.start()
        val baseUrl = server.url("/")
        val authenticator = TokenRefreshAuthenticator(store, AppModule.refreshClient(VERSION), baseUrl, SessionEvents())
        val client = AppModule.okHttpClient(VERSION, AuthInterceptor(store, baseUrl), authenticator)
        val repository = AuthRepository(client, baseUrl, store, mockk(relaxed = true))
        coordinator = ConfirmationCoordinator(repository)
        vm = TwoStepSetupViewModel(repository, coordinator, time)
    }

    @After
    fun tearDown() {
        server.shutdown()
        Dispatchers.resetMain()
        main.close()
    }

    /** Scan, then 15 minutes: Expired with no request; then the token and the step-up lapse. */
    private fun expiredWithEverythingLapsed() {
        vm.start(false)
        eventually("step Scan") { vm.state.step == SetupStep.Scan }
        time += 15.minutes
        vm.onCodeChange("123456")
        vm.submit()
        eventually("step Expired") { vm.state.step == SetupStep.Expired && !vm.state.busy }
        lapsed = true
    }

    @Test
    fun `TP-4_34x (Q-7) Start again with the access token and the step-up lapsed - the coordinator asks for the password, not the Failed step`() {
        expiredWithEverythingLapsed()

        vm.startAgain()

        eventually("the step-up asked, or the Failed step") {
            coordinator.request.value != null || vm.state.step == SetupStep.Failed
        }
        assertNotEquals("formError ${vm.state.formError}", SetupStep.Failed, vm.state.step)
        assertEquals(ConfirmFactor.Password, coordinator.request.value)
    }

    @Test
    fun `TP-4_34x (Q-7) Start again with everything lapsed, the password confirmed - step Scan with the secret`() {
        expiredWithEverythingLapsed()
        vm.startAgain()
        eventually("the step-up asked, or the Failed step") {
            coordinator.request.value != null || vm.state.step == SetupStep.Failed
        }
        assertEquals("formError ${vm.state.formError}", ConfirmFactor.Password, coordinator.request.value)

        coordinator.onValueChange(PASSWORD)
        coordinator.submit()

        eventually("step Scan") { vm.state.step == SetupStep.Scan }
        assertEquals(1, http.of(PATH_CONFIRM).size)
        assertEquals(otpauth, vm.state.secret?.otpauthUri)
    }
}
