// F-213 ProfileViewModel and displayNameError (identity LLD §8.2's S-7 block, A-137, A-138; HLD J-9).
// - TP-7.31 rows (a) to (l), plus TP-7.31x.
// - TP-7.33's ProfileViewModel part: a saved theme reaches F-207 and ThemeSettingStore.
// - TP-7.35's ProfileViewModel part (A-51): a name with a control character, client and server.
// - displayNameError's order and bounds (TP-7.35x).
// - TP-7.39 (a) to (c), plus TP-7.39x (A-145): trimDisplayName is F-90's name trim, not Kotlin's trim().
// Setup per TP-7.31: Robolectric; a MockK AuthRepository (signUpOptions → OPTIONS; updateProfile →
// ME with the patch applied); a recording onMeUpdated; Dispatchers.setMain(StandardTestDispatcher).
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
package com.budmon.app.identity

import com.budmon.app.R
import com.budmon.app.core.error.Operation
import com.budmon.app.core.error.UiText
import com.budmon.app.core.network.ApiError
import com.budmon.app.core.network.ConnectivityMonitor
import com.budmon.app.ui.theme.ThemeSetting
import io.mockk.coEvery
import io.mockk.coVerify
import io.mockk.every
import io.mockk.mockk
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset

private val OPTIONS = SignUpOptions(listOf("EGP", "EUR", "USD"), listOf("en", "en-XA"))

/** [me] with [patch]'s non-null fields applied, as the server answers a valid patch. */
private fun patched(me: Me, patch: ProfilePatch): Me = me.copy(
    displayName = patch.displayName ?: me.displayName,
    locale = patch.locale ?: me.locale,
    timeZone = patch.timeZone ?: me.timeZone,
    baseCurrency = patch.baseCurrency ?: me.baseCurrency,
    theme = patch.theme ?: me.theme,
)

/** A `VALIDATION_FAILED` failure with one issue at [path] with [code]. */
private fun validationFailed(path: List<String>, code: String): ApiException =
    validationFailed(path to code)

/** A `VALIDATION_FAILED` failure with one issue per (path, code), in order. */
private fun validationFailed(vararg issues: Pair<List<String>, String>): ApiException {
    val data: JsonObject = buildJsonObject {
        putJsonArray("issues") {
            issues.forEach { (path, code) ->
                addJsonObject {
                    putJsonArray("path") { path.forEach { add(it) } }
                    put("code", code)
                    put("message", code)
                }
            }
        }
    }
    return ApiException(ApiError.Defined("VALIDATION_FAILED", 400, data))
}

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
class ProfileViewModelTest {
    /** Every patch updateProfile received, in order. */
    private val patches = mutableListOf<ProfilePatch>()

    private val repository = mockk<AuthRepository> {
        coEvery { signUpOptions() } returns OPTIONS
        coEvery { updateProfile(any()) } coAnswers {
            val patch = firstArg<ProfilePatch>()
            patches += patch
            patched(ME, patch)
        }
    }

    /** Every me passed to onMeUpdated, in order. */
    private val updates = mutableListOf<Me>()
    private val onMeUpdated: (Me) -> Unit = { updates += it }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

    private fun TestScope.viewModel(): ProfileViewModel {
        Dispatchers.setMain(StandardTestDispatcher(testScheduler))
        return ProfileViewModel(repository)
    }

    /** A view model started with [me], its options loaded. */
    private fun TestScope.started(me: Me = ME): ProfileViewModel = viewModel().also {
        it.start(me)
        advanceUntilIdle()
    }

    private fun TestScope.save(vm: ProfileViewModel) {
        vm.save(onMeUpdated)
        advanceUntilIdle()
    }

    private fun noCall() = coVerify(exactly = 0) { repository.updateProfile(any()) }

    private fun ProfileViewModel.fields() = listOf(name, currency, timeZone, language, theme)

    private fun fieldsOf(me: Me) = listOf(me.displayName, me.baseCurrency, me.timeZone, me.locale, me.theme)

    // ==== TP-7.31 (a): start ====

    @Test
    fun `TP-7_31 (a) start(ME) - the fields are ME's, baseline ME, options set, no changes, a second start changes nothing`() = runTest {
        val vm = started()

        assertEquals(fieldsOf(ME), vm.fields())
        assertEquals(ME, vm.baseline)
        assertEquals(OPTIONS, vm.options)
        assertFalse(vm.optionsLoading)
        assertNull(vm.optionsError)
        assertFalse(vm.hasChanges)
        assertNull(vm.zoneHint)

        vm.start(ME.copy(displayName = "Other"))
        advanceUntilIdle()

        assertEquals(fieldsOf(ME), vm.fields())
        assertEquals(ME, vm.baseline)
        coVerify(exactly = 1) { repository.signUpOptions() }
    }

    @Test
    fun `TP-7_31x a second start after an edit keeps the edit`() = runTest {
        val vm = started()
        vm.name = "Mona Edited"

        vm.start(ME.copy(displayName = "Other"))
        advanceUntilIdle()

        assertEquals("Mona Edited", vm.name)
        assertEquals(ME, vm.baseline)
    }

    @Test
    fun `TP-7_31x before start - baseline and options null, save sends nothing`() = runTest {
        val vm = viewModel()

        assertNull(vm.baseline)
        assertNull(vm.options)
        vm.name = "Mona Two"
        save(vm)

        noCall()
        assertTrue(updates.isEmpty())
    }

    @Test
    fun `TP-7_31x optionsLoading is true while signUpOptions runs, false after`() = runTest {
        val gate = CompletableDeferred<SignUpOptions>()
        coEvery { repository.signUpOptions() } coAnswers { gate.await() }
        val vm = viewModel()

        vm.start(ME)
        runCurrent()

        assertTrue(vm.optionsLoading)
        assertNull(vm.options)

        gate.complete(OPTIONS)
        advanceUntilIdle()

        assertFalse(vm.optionsLoading)
        assertEquals(OPTIONS, vm.options)
    }

    // ==== TP-7.31 (b) to (e): what save sends ====

    @Test
    fun `TP-7_31 (b) save with nothing changed - no updateProfile call`() = runTest {
        val vm = started()

        save(vm)

        noCall()
        assertTrue(updates.isEmpty())
        assertNull(vm.message)
        assertNull(vm.formError)
    }

    @Test
    fun `TP-7_31 (c) name ' Mona Adel ' then save - one call with the trimmed name only, the answer becomes baseline and fields, Saved, onMeUpdated once`() = runTest {
        val vm = started()
        vm.name = " Mona Adel "

        assertTrue(vm.hasChanges)
        save(vm)

        val answer = ME.copy(displayName = "Mona Adel")
        assertEquals(listOf(ProfilePatch(displayName = "Mona Adel")), patches)
        assertEquals(answer, vm.baseline)
        assertEquals(fieldsOf(answer), vm.fields())
        assertEquals(UiText(R.string.profile_saved), vm.message)
        assertEquals(listOf(answer), updates)
        assertFalse(vm.hasChanges)
        assertFalse(vm.busy)
    }

    @Test
    fun `TP-7_31x the fields take the server's answer, not what was typed (canonical zone, NFC name)`() = runTest {
        val canonical = ME.copy(displayName = "Moná", timeZone = "Asia/Kolkata")
        coEvery { repository.updateProfile(any()) } returns canonical
        val vm = started()
        vm.name = "Moná"
        vm.timeZone = "Asia/Calcutta"

        save(vm)

        assertEquals(canonical, vm.baseline)
        assertEquals("Moná", vm.name)
        assertEquals("Asia/Kolkata", vm.timeZone)
        assertFalse(vm.hasChanges)
        assertEquals(listOf(canonical), updates)
    }

    @Test
    fun `TP-7_31x a name differing only by surrounding spaces is no change`() = runTest {
        val vm = started()

        vm.name = "  ${ME.displayName}  "

        assertFalse(vm.hasChanges)
        save(vm)
        noCall()
    }

    @Test
    fun `TP-7_31 (d) the name changed then changed back - no call and no changes`() = runTest {
        val vm = started()
        vm.name = "Someone Else"
        assertTrue(vm.hasChanges)

        vm.name = ME.displayName

        assertFalse(vm.hasChanges)
        save(vm)
        noCall()
        assertNull(vm.message)
    }

    @Test
    fun `TP-7_31 (e) zone Asia-Dubai and language en-XA - the zone hint before saving, one call with locale and timeZone only, no hint after`() = runTest {
        val vm = started()
        vm.timeZone = "Asia/Dubai"
        vm.language = "en-XA"

        assertEquals("Asia/Dubai", vm.zoneHint)
        save(vm)

        assertEquals(listOf(ProfilePatch(locale = "en-XA", timeZone = "Asia/Dubai")), patches)
        assertNull(vm.zoneHint)
        assertEquals("Asia/Dubai", vm.timeZone)
        assertEquals("en-XA", vm.language)
        assertFalse(vm.hasChanges)
    }

    @Test
    fun `TP-7_31x the zone hint goes when the zone is changed back`() = runTest {
        val vm = started()
        vm.timeZone = "Asia/Dubai"
        assertEquals("Asia/Dubai", vm.zoneHint)

        vm.timeZone = ME.timeZone

        assertNull(vm.zoneHint)
    }

    @Test
    fun `TP-7_31x theme alone - one call ProfilePatch(theme = DARK)`() = runTest {
        val vm = started()
        vm.theme = ThemeSetting.DARK

        assertTrue(vm.hasChanges)
        save(vm)

        assertEquals(listOf(ProfilePatch(theme = ThemeSetting.DARK)), patches)
        assertEquals(ThemeSetting.DARK, vm.theme)
        assertEquals(listOf(ME.copy(theme = ThemeSetting.DARK)), updates)
    }

    // ==== TP-7.31 (f): the currency dialog ====

    @Test
    fun `TP-7_31 (f) currency EUR - save opens the dialog with no call, dismiss keeps EUR and sends nothing, save then confirm sends baseCurrency only`() = runTest {
        val vm = started()
        vm.currency = "EUR"

        save(vm)

        assertEquals("EUR", vm.currencyConfirm)
        noCall()

        vm.dismissCurrencyConfirm()
        advanceUntilIdle()

        assertNull(vm.currencyConfirm)
        assertEquals("EUR", vm.currency)
        noCall()

        save(vm)
        assertEquals("EUR", vm.currencyConfirm)
        vm.confirmCurrency(onMeUpdated)
        advanceUntilIdle()

        assertNull(vm.currencyConfirm)
        assertEquals(listOf(ProfilePatch(baseCurrency = "EUR")), patches)
        assertEquals(ME.copy(baseCurrency = "EUR"), vm.baseline)
        assertEquals(UiText(R.string.profile_saved), vm.message)
        assertEquals(listOf(ME.copy(baseCurrency = "EUR")), updates)
    }

    @Test
    fun `TP-7_31x currency and name changed - the dialog first, then confirm sends every changed field in one call`() = runTest {
        val vm = started()
        vm.currency = "USD"
        vm.name = "Mona Adel"

        save(vm)
        assertEquals("USD", vm.currencyConfirm)
        noCall()
        vm.confirmCurrency(onMeUpdated)
        advanceUntilIdle()

        assertEquals(listOf(ProfilePatch(displayName = "Mona Adel", baseCurrency = "USD")), patches)
    }

    @Test
    fun `TP-7_31x confirmCurrency without the dialog open sends nothing`() = runTest {
        val vm = started()
        vm.currency = "EUR"

        vm.confirmCurrency(onMeUpdated)
        advanceUntilIdle()

        noCall()
        assertNull(vm.currencyConfirm)
    }

    @Test
    fun `TP-7_31x save while the currency dialog is open sends nothing`() = runTest {
        val vm = started()
        vm.currency = "EUR"
        save(vm)
        assertEquals("EUR", vm.currencyConfirm)

        save(vm)

        noCall()
        assertEquals("EUR", vm.currencyConfirm)
    }

    @Test
    fun `TP-7_31x the currency dialog doesn't open when the name is invalid`() = runTest {
        val vm = started()
        vm.currency = "EUR"
        vm.name = ""

        save(vm)

        assertEquals(R.string.profile_name_required, vm.nameError)
        assertNull(vm.currencyConfirm)
        noCall()
    }

    // ==== TP-7.31 (g): client name rule ====

    @Test
    fun `TP-7_31 (g) name empty then 81 code points - nameError required then too long, no call`() = runTest {
        val vm = started()
        vm.name = ""

        save(vm)

        assertEquals(R.string.profile_name_required, vm.nameError)
        noCall()

        vm.name = "a".repeat(81)
        save(vm)

        assertEquals(R.string.profile_name_too_long, vm.nameError)
        noCall()
    }

    @Test
    fun `TP-7_31x a valid save clears an earlier nameError`() = runTest {
        val vm = started()
        vm.name = ""
        save(vm)
        assertEquals(R.string.profile_name_required, vm.nameError)

        vm.name = "Mona Adel"
        save(vm)

        assertNull(vm.nameError)
        assertEquals(listOf(ProfilePatch(displayName = "Mona Adel")), patches)
    }

    // ==== TP-7.31 (h): the server's VALIDATION_FAILED issues ====

    /** Starts, changes the name to a valid one, and saves against [failure]. */
    private fun TestScope.savedAgainst(failure: Exception): ProfileViewModel {
        coEvery { repository.updateProfile(any()) } throws failure
        val vm = started()
        vm.name = "Mona Two"
        save(vm)
        return vm
    }

    /** The fields are kept as typed, nothing was handed on, the save is over. */
    private fun assertKept(vm: ProfileViewModel) {
        assertEquals("Mona Two", vm.name)
        assertEquals(ME, vm.baseline)
        assertTrue(vm.hasChanges)
        assertFalse(vm.busy)
        assertNull(vm.message)
        assertTrue(updates.isEmpty())
    }

    @Test
    fun `TP-7_31 (h) displayName too_small - nameError profile_name_required, fields kept`() = runTest {
        val vm = savedAgainst(validationFailed(listOf("displayName"), "too_small"))

        assertEquals(R.string.profile_name_required, vm.nameError)
        assertNull(vm.formError)
        assertKept(vm)
    }

    @Test
    fun `TP-7_31 (h) displayName too_big - nameError profile_name_too_long, fields kept`() = runTest {
        val vm = savedAgainst(validationFailed(listOf("displayName"), "too_big"))

        assertEquals(R.string.profile_name_too_long, vm.nameError)
        assertNull(vm.formError)
        assertKept(vm)
    }

    @Test
    fun `TP-7_31x displayName with another code - nameError error_validation_form`() = runTest {
        val vm = savedAgainst(validationFailed(listOf("displayName"), "custom"))

        assertEquals(R.string.error_validation_form, vm.nameError)
        assertNull(vm.formError)
        assertKept(vm)
    }

    @Test
    fun `TP-7_31 (h) baseCurrency unknown_currency - currencyError profile_currency_required, fields kept`() = runTest {
        val vm = savedAgainst(validationFailed(listOf("baseCurrency"), "unknown_currency"))

        assertEquals(R.string.profile_currency_required, vm.currencyError)
        assertNull(vm.nameError)
        assertNull(vm.formError)
        assertKept(vm)
    }

    @Test
    fun `TP-7_31 (h) timeZone invalid_time_zone - timeZoneError profile_time_zone_required, fields kept`() = runTest {
        val vm = savedAgainst(validationFailed(listOf("timeZone"), "invalid_time_zone"))

        assertEquals(R.string.profile_time_zone_required, vm.timeZoneError)
        assertNull(vm.formError)
        assertKept(vm)
    }

    @Test
    fun `TP-7_31 (h) locale unsupported_locale - formError is F-220's mutation text for the error, fields kept`() = runTest {
        val failure = validationFailed(listOf("locale"), "unsupported_locale")
        val vm = savedAgainst(failure)

        assertEquals(IdentityErrorMessages.forError(failure.error, Operation.Mutation), vm.formError)
        assertNull(vm.nameError)
        assertNull(vm.currencyError)
        assertNull(vm.timeZoneError)
        assertKept(vm)
    }

    @Test
    fun `TP-7_31 (l) displayName too_big and locale unsupported_locale - nameError profile_name_too_long and formError the mutation text, fields kept (A-149)`() = runTest {
        val failure = validationFailed(
            listOf("displayName") to "too_big",
            listOf("locale") to "unsupported_locale",
        )
        val vm = savedAgainst(failure)

        assertEquals(R.string.profile_name_too_long, vm.nameError)
        assertEquals(IdentityErrorMessages.forError(failure.error, Operation.Mutation), vm.formError)
        assertNull(vm.currencyError)
        assertNull(vm.timeZoneError)
        assertKept(vm)
    }

    @Test
    fun `TP-7_31x every issue mapped (baseCurrency and timeZone) - both field errors, no formError (A-149)`() = runTest {
        val vm = savedAgainst(
            validationFailed(
                listOf("baseCurrency") to "unknown_currency",
                listOf("timeZone") to "invalid_time_zone",
            ),
        )

        assertEquals(R.string.profile_currency_required, vm.currencyError)
        assertEquals(R.string.profile_time_zone_required, vm.timeZoneError)
        assertNull(vm.nameError)
        assertNull(vm.formError)
        assertKept(vm)
    }

    @Test
    fun `TP-7_31x an issue with an empty path (empty_patch) - formError, no field error`() = runTest {
        val failure = validationFailed(emptyList(), "empty_patch")
        val vm = savedAgainst(failure)

        assertEquals(IdentityErrorMessages.forError(failure.error, Operation.Mutation), vm.formError)
        assertNull(vm.nameError)
        assertKept(vm)
    }

    @Test
    fun `TP-7_31x a field error from the server is cleared by the next save`() = runTest {
        val vm = savedAgainst(validationFailed(listOf("timeZone"), "invalid_time_zone"))
        assertEquals(R.string.profile_time_zone_required, vm.timeZoneError)
        coEvery { repository.updateProfile(any()) } coAnswers { patched(ME, firstArg()) }

        save(vm)

        assertNull(vm.timeZoneError)
        assertEquals(ME.copy(displayName = "Mona Two"), vm.baseline)
    }

    // ==== TP-7.31 (i): other failures ====

    @Test
    fun `TP-7_31 (i) Network then IllegalStateException - formError the Network then Unknown mutation texts, busy false after each`() = runTest {
        coEvery { repository.updateProfile(any()) } throws ApiException(ApiError.Network)
        val vm = started()
        vm.name = "Mona Two"

        save(vm)

        assertEquals(IdentityErrorMessages.forError(ApiError.Network, Operation.Mutation), vm.formError)
        assertKept(vm)

        coEvery { repository.updateProfile(any()) } throws IllegalStateException("boom")
        save(vm)

        assertEquals(IdentityErrorMessages.forError(ApiError.Unknown, Operation.Mutation), vm.formError)
        assertKept(vm)
        coVerify(exactly = 2) { repository.updateProfile(ProfilePatch(displayName = "Mona Two")) }
    }

    @Test
    fun `TP-7_31x a successful save clears an earlier formError`() = runTest {
        coEvery { repository.updateProfile(any()) } throws ApiException(ApiError.Network)
        val vm = started()
        vm.name = "Mona Two"
        save(vm)
        assertNotNull(vm.formError)
        coEvery { repository.updateProfile(any()) } coAnswers { patched(ME, firstArg()) }

        save(vm)

        assertNull(vm.formError)
        assertEquals(UiText(R.string.profile_saved), vm.message)
    }

    // ==== TP-7.31 (j): one save at a time ====

    @Test
    fun `TP-7_31 (j) save twice while the first call is suspended - one call, busy while it runs`() = runTest {
        val gate = CompletableDeferred<Unit>()
        coEvery { repository.updateProfile(any()) } coAnswers {
            gate.await()
            patched(ME, firstArg())
        }
        val vm = started()
        vm.name = "Mona Two"

        vm.save(onMeUpdated)
        runCurrent()
        assertTrue(vm.busy)
        vm.save(onMeUpdated)
        runCurrent()
        gate.complete(Unit)
        advanceUntilIdle()

        coVerify(exactly = 1) { repository.updateProfile(any()) }
        assertFalse(vm.busy)
        assertEquals(1, updates.size)
    }

    // ==== TP-7.31 (k): the options load ====

    @Test
    fun `TP-7_31 (k) signUpOptions failing with Network, then retryOptions succeeding - optionsError the Network read text, then options set`() = runTest {
        coEvery { repository.signUpOptions() } throws ApiException(ApiError.Network) andThen OPTIONS
        val vm = started()

        assertEquals(IdentityErrorMessages.forError(ApiError.Network, Operation.Read), vm.optionsError)
        assertNull(vm.options)
        assertFalse(vm.optionsLoading)

        vm.retryOptions()
        advanceUntilIdle()

        assertEquals(OPTIONS, vm.options)
        assertNull(vm.optionsError)
        assertFalse(vm.optionsLoading)
        coVerify(exactly = 2) { repository.signUpOptions() }
    }

    @Test
    fun `TP-7_31x signUpOptions throwing a non-API exception - optionsError is ApiError Unknown's read text`() = runTest {
        coEvery { repository.signUpOptions() } throws IllegalStateException("boom")
        val vm = started()

        assertEquals(IdentityErrorMessages.forError(ApiError.Unknown, Operation.Read), vm.optionsError)
        assertNull(vm.options)
    }

    @Test
    fun `TP-7_31x retryOptions once options are set does nothing`() = runTest {
        val vm = started()

        vm.retryOptions()
        advanceUntilIdle()

        coVerify(exactly = 1) { repository.signUpOptions() }
    }

    @Test
    fun `TP-7_31x save while options failed to load sends nothing`() = runTest {
        coEvery { repository.signUpOptions() } throws ApiException(ApiError.Network)
        val vm = started()
        vm.name = "Mona Two"

        save(vm)

        noCall()
    }

    @Test
    fun `TP-7_31x messageShown clears the message`() = runTest {
        val vm = started()
        vm.name = "Mona Two"
        save(vm)
        assertEquals(UiText(R.string.profile_saved), vm.message)

        vm.messageShown()

        assertNull(vm.message)
    }

    // ==== TP-7.35: a name with a control character (A-51) ====

    @Test
    fun `TP-7_35 name 'Mona u0007' then save - nameError profile_name_invalid_characters, no request`() = runTest {
        val vm = started()
        vm.name = "Mona\u0007"

        save(vm)

        assertEquals(R.string.profile_name_invalid_characters, vm.nameError)
        noCall()
    }

    @Test
    fun `TP-7_35 the server's displayName invalid_format - the same nameError`() = runTest {
        val vm = savedAgainst(validationFailed(listOf("displayName"), "invalid_format"))

        assertEquals(R.string.profile_name_invalid_characters, vm.nameError)
        assertNull(vm.formError)
        assertKept(vm)
    }

    // ==== displayNameError (A-137): order required, hidden characters, too long ====

    @Test
    fun `TP-7_35x displayNameError - empty and blank are required`() {
        assertEquals(R.string.profile_name_required, displayNameError(""))
        assertEquals(R.string.profile_name_required, displayNameError("   "))
    }

    @Test
    fun `TP-7_35x displayNameError - C0, DEL and C1 controls inside the name are hidden characters`() {
        for (name in listOf("Mona\u0007", "Mo\u0000na", "Mo\tna", "Mo\u007Fna", "Mo\u0085na", "Mo\u009Fna")) {
            assertEquals(name, R.string.profile_name_invalid_characters, displayNameError(name))
        }
    }

    @Test
    fun `TP-7_35x displayNameError - format characters such as U+200B aren't controls`() {
        assertNull(displayNameError("Mo​na"))
        assertNull(displayNameError("Mona  Adel"))
    }

    @Test
    fun `TP-7_35x displayNameError - 80 code points pass, 81 are too long, counted after trimming and by code point`() {
        assertNull(displayNameError("a".repeat(80)))
        assertNull(displayNameError("  " + "a".repeat(80) + "  "))
        assertEquals(R.string.profile_name_too_long, displayNameError("a".repeat(81)))
        val emoji = "😀"
        assertNull(displayNameError(emoji.repeat(80)))
        assertEquals(R.string.profile_name_too_long, displayNameError(emoji.repeat(81)))
    }

    @Test
    fun `TP-7_35x displayNameError - a long name with a control character is hidden characters (checked before length)`() {
        assertEquals(R.string.profile_name_invalid_characters, displayNameError("a".repeat(90) + "\u0007" + "b"))
    }

    // ==== TP-7.39: one name trim on server, web and Android (A-145) ====

    @Test
    fun `TP-7_39 (a) trimDisplayName - keeps U+001C to U+001F and U+0085, removes U+FEFF, U+00A0, U+3000, U+2028, U+202F and ASCII space controls`() {
        val cases = listOf(
            "Mona\u001F" to "Mona\u001F",
            "\u001CMona" to "\u001CMona",
            "﻿ Mona　\t\n" to "Mona",
            "Mona\u0085" to "Mona\u0085",
            "  " to "",
        )
        for ((input, expected) in cases) {
            assertEquals(input.codePoints().toArray().joinToString { "U+%04X".format(it) }, expected, trimDisplayName(input))
        }
    }

    @Test
    fun `TP-7_39 (b) displayNameError - 'Mona U+001F' hidden characters, 80 a then U+FEFF passes, U+FEFF U+2003 required`() {
        assertEquals(R.string.profile_name_invalid_characters, displayNameError("Mona\u001F"))
        assertNull(displayNameError("a".repeat(80) + "﻿"))
        assertEquals(R.string.profile_name_required, displayNameError("﻿ "))
    }

    @Test
    fun `TP-7_39 (c) name 'Mona U+001F' - nameError hidden characters, no call, then U+FEFF 'Mona Adel' U+00A0 - no changes, no call`() = runTest {
        val vm = started(ME.copy(displayName = "Mona Adel"))
        vm.name = "Mona\u001F"

        save(vm)

        assertEquals(R.string.profile_name_invalid_characters, vm.nameError)
        noCall()

        vm.name = "﻿Mona Adel "
        save(vm)

        assertFalse(vm.hasChanges)
        noCall()
    }

    /** F-90's name trim (A-145): the code points String.prototype.trim removes. */
    private val nameTrim: List<Int> =
        (0x09..0x0D) + 0x20 + 0xA0 + 0x1680 + (0x2000..0x200A) + listOf(0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF)

    @Test
    fun `TP-7_39x trimDisplayName removes each of the name trim's code points from both ends`() {
        for (cp in nameTrim) {
            val c = String(Character.toChars(cp))
            assertEquals("U+%04X".format(cp), "Mona", trimDisplayName("$c${c}Mona$c"))
        }
    }

    @Test
    fun `TP-7_39x trimDisplayName keeps other code points at the ends and every code point inside`() {
        for (cp in listOf(0x1C, 0x1D, 0x1E, 0x1F, 0x85, 0x180E, 0x200B)) {
            val c = String(Character.toChars(cp))
            assertEquals("U+%04X".format(cp), "${c}Mona$c", trimDisplayName("${c}Mona$c"))
        }
        assertEquals("Mona ﻿Adel", trimDisplayName(" Mona ﻿Adel　"))
    }

    @Test
    fun `TP-7_39x displayNameError - a leading U+001C is hidden characters, not trimmed away`() {
        assertEquals(R.string.profile_name_invalid_characters, displayNameError("\u001CMona"))
    }

    @Test
    fun `TP-7_39x a changed name with U+FEFF and U+00A0 at the ends - the patch carries the name trimmed`() = runTest {
        val vm = started()
        vm.name = "﻿Mona Two "

        save(vm)

        assertNull(vm.nameError)
        assertEquals(listOf(ProfilePatch(displayName = "Mona Two")), patches)
    }

    // ==== TP-7.33: the saved theme reaches F-207 and the store (A-24, A-138) ====

    @Test
    fun `TP-7_33 Light saved through sessionViewModel onMeUpdated - one call ProfilePatch(theme = LIGHT), the session holds the answer and the store light`() = runTest {
        Dispatchers.setMain(StandardTestDispatcher(testScheduler))
        val tokenStore = testTokenStore()
        tokenStore.resetAll()
        tokenStore.save(storedSession(Instant.parse("2026-11-15T11:00:00Z")))
        val themeSettings = testThemeSettings()
        val answer = ME.copy(theme = ThemeSetting.LIGHT)
        coEvery { repository.getMe() } returns ME
        coEvery { repository.updateProfile(any()) } returns answer
        val connectivity = mockk<ConnectivityMonitor> { every { isOnline } returns MutableStateFlow(true) }
        val session = SessionViewModel(
            repository,
            tokenStore,
            connectivity,
            Clock.fixed(Instant.parse("2026-11-15T10:00:00Z"), ZoneOffset.UTC),
            SessionEvents(),
            themeSettings,
            backgroundScope,
        ).also { it.onForeground() }
        assertEquals(SessionUiState.SignedIn(ME), session.state.first { it !is SessionUiState.Loading })
        val vm = ProfileViewModel(repository)
        vm.start(ME)
        advanceUntilIdle()

        vm.theme = ThemeSetting.LIGHT
        vm.save(session::onMeUpdated)
        advanceUntilIdle()

        coVerify(exactly = 1) { repository.updateProfile(ProfilePatch(theme = ThemeSetting.LIGHT)) }
        assertEquals(SessionUiState.SignedIn(answer), session.state.value)
        eventually("the store holds light", step = { runCurrent() }) { themeSettings.current() == ThemeSetting.LIGHT }
    }
}
