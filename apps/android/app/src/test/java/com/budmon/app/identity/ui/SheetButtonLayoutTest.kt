// TP-5.36 (identity LLD A-122 N-2): the buttons of identity's two bottom sheets, F-214's
// ChangePasswordSheet and F-216's ConfirmItsYouSheet, are stacked full width, primary first.
// - 360 x 640 dp, font scale 1.5 and 1.0 (RuntimeEnvironment.setFontScale before composing).
// - Each sheet idle and busy; fake lambdas.
// - Checks: same left and right bounds (± 1 dp), primary above Cancel, each label on one line,
//   Cancel disabled while busy (A-114).
package com.budmon.app.identity.ui

import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.budmon.app.R
import com.budmon.app.identity.ChangePasswordFormState
import com.budmon.app.identity.ConfirmFactor
import com.budmon.app.identity.ConfirmFormState
import com.budmon.app.ui.theme.AppTheme
import com.budmon.app.ui.theme.ThemeSetting
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import kotlin.math.abs

@RunWith(AndroidJUnit4::class)
@Config(qualifiers = "w360dp-h640dp")
class SheetButtonLayoutTest {
    @get:Rule
    val compose = createComposeRule()

    private val context: Context = ApplicationProvider.getApplicationContext()
    private fun text(id: Int) = context.getString(id)

    /** The font scale the composition saw. */
    private var seenFontScale = Float.NaN

    /** Sets the font scale, then composes [content] in the app theme. */
    private fun show(fontScale: Float, content: @Composable () -> Unit) {
        RuntimeEnvironment.setFontScale(fontScale)
        compose.setContent {
            seenFontScale = LocalDensity.current.fontScale
            AppTheme(ThemeSetting.LIGHT) { content() }
        }
        compose.waitForIdle()
        assertEquals("font scale", fontScale, seenFontScale, 0.001f)
    }

    private fun showChangePassword(fontScale: Float, busy: Boolean) = show(fontScale) {
        ChangePasswordSheet(
            form = ChangePasswordFormState(busy = busy),
            onPasswordChange = {},
            onSignOutOthersChange = {},
            onSave = {},
            onDismiss = {},
        )
    }

    private fun showConfirm(fontScale: Float, busy: Boolean) = show(fontScale) {
        ConfirmItsYouSheet(
            factor = ConfirmFactor.Password,
            form = ConfirmFormState(busy = busy),
            onValueChange = {},
            onToggleRecovery = {},
            onSubmit = {},
            onCancel = {},
        )
    }

    /** The clickable button labelled [labelId], scrolled into view when its sheet scrolls. */
    private fun button(labelId: Int): SemanticsNodeInteraction {
        val node = compose.onNode(hasText(text(labelId)) and hasClickAction())
        var parent = node.fetchSemanticsNode().parent
        while (parent != null) {
            if (parent.config.contains(SemanticsActions.ScrollBy)) return node.performScrollTo()
            parent = parent.parent
        }
        return node
    }

    /** The line count of the label [labelId]'s own text node. */
    private fun lineCount(labelId: Int): Int {
        val label = compose.onNode(
            hasText(text(labelId)) and !hasClickAction(),
            useUnmergedTree = true,
        ).fetchSemanticsNode()
        val results = mutableListOf<TextLayoutResult>()
        val getLayout = label.config[SemanticsActions.GetTextLayoutResult].action
        assertTrue("text layout for ${text(labelId)}", getLayout?.invoke(results) == true)
        return results.single().lineCount
    }

    /** The shared checks; [primaryId] is the sheet's primary label. */
    private fun assertStacked(primaryId: Int, busy: Boolean) {
        val primary = button(primaryId).getBoundsInRoot()
        val cancel = button(R.string.confirm_cancel).getBoundsInRoot()
        val tolerance = 1.dp

        // Full width alike: the same left and right edges.
        assertTrue("left ${primary.left} vs ${cancel.left}", abs((primary.left - cancel.left).value) <= tolerance.value)
        assertTrue("right ${primary.right} vs ${cancel.right}", abs((primary.right - cancel.right).value) <= tolerance.value)
        // Stacked, primary first.
        assertTrue("primary bottom ${primary.bottom} above Cancel top ${cancel.top}", primary.bottom <= cancel.top)
        // Each label on one line.
        assertEquals(text(primaryId), 1, lineCount(primaryId))
        assertEquals(text(R.string.confirm_cancel), 1, lineCount(R.string.confirm_cancel))
        // A-114: Cancel is disabled while busy.
        val cancelButton = button(R.string.confirm_cancel)
        if (busy) cancelButton.assertIsNotEnabled() else cancelButton.assertIsEnabled()
    }

    // ---- Font scale 1.5 ----

    @Test
    fun `TP-5_36 ChangePasswordSheet at 360dp and font scale 1_5, idle - Save password and Cancel stacked full width, one line each`() {
        showChangePassword(1.5f, busy = false)
        assertStacked(R.string.password_save, busy = false)
    }

    @Test
    fun `TP-5_36 ChangePasswordSheet at 360dp and font scale 1_5, busy - stacked full width, one line each, Cancel disabled`() {
        showChangePassword(1.5f, busy = true)
        assertStacked(R.string.password_save, busy = true)
    }

    @Test
    fun `TP-5_36 ConfirmItsYouSheet (password) at 360dp and font scale 1_5, idle - Confirm and Cancel stacked full width, one line each`() {
        showConfirm(1.5f, busy = false)
        assertStacked(R.string.confirm_submit, busy = false)
    }

    @Test
    fun `TP-5_36 ConfirmItsYouSheet (password) at 360dp and font scale 1_5, busy - stacked full width, one line each, Cancel disabled`() {
        showConfirm(1.5f, busy = true)
        assertStacked(R.string.confirm_submit, busy = true)
    }

    // ---- Font scale 1.0 ----

    @Test
    fun `TP-5_36 ChangePasswordSheet at 360dp and font scale 1_0, idle - stacked full width, one line each`() {
        showChangePassword(1.0f, busy = false)
        assertStacked(R.string.password_save, busy = false)
    }

    @Test
    fun `TP-5_36 ChangePasswordSheet at 360dp and font scale 1_0, busy - stacked full width, Cancel disabled`() {
        showChangePassword(1.0f, busy = true)
        assertStacked(R.string.password_save, busy = true)
    }

    @Test
    fun `TP-5_36 ConfirmItsYouSheet (password) at 360dp and font scale 1_0, idle - stacked full width, one line each`() {
        showConfirm(1.0f, busy = false)
        assertStacked(R.string.confirm_submit, busy = false)
    }

    @Test
    fun `TP-5_36 ConfirmItsYouSheet (password) at 360dp and font scale 1_0, busy - stacked full width, Cancel disabled`() {
        showConfirm(1.0f, busy = true)
        assertStacked(R.string.confirm_submit, busy = true)
    }
}
