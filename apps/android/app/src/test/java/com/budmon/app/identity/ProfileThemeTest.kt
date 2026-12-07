// S-7 on Android (identity LLD A-24, A-51, §8.2): F-204's getMe reads `theme` into Me.theme (the value
// F-207 writes to ThemeSettingStore), and the A-51 string's exact text. TP-7.33x and TP-7.35x.
// Setup: Robolectric; MockWebServer; the real AuthRepository and TokenStore (in-memory key).
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
package com.budmon.app.identity

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import com.budmon.app.R
import com.budmon.app.identity.store.TokenStore
import com.budmon.app.ui.theme.ThemeSetting
import io.mockk.mockk
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class ProfileThemeTest {
    private val server = MockWebServer()
    private val store: TokenStore = testTokenStore()

    @Before
    fun setUp() {
        runBlocking { store.resetAll() }
        server.start()
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    private fun repository() = AuthRepository(OkHttpClient(), server.url("/"), store, mockk(relaxed = true))

    @Test
    fun `TP-7_33x getMe reads each theme value into Me theme`() = runBlocking {
        for (theme in ThemeSetting.entries) {
            server.enqueue(jsonResponse(meJson(ME.copy(theme = theme))))

            val me = repository().getMe("bma_" + "A".repeat(43))

            assertEquals(theme.wire, theme, me.theme)
            assertEquals(ME.copy(theme = theme), me)
        }
    }

    @Test
    fun `TP-7_35x profile_name_invalid_characters reads Remove the hidden characters from your name`() {
        val context: Context = ApplicationProvider.getApplicationContext()

        assertEquals(
            "Remove the hidden characters from your name.",
            context.getString(R.string.profile_name_invalid_characters),
        )
    }
}
