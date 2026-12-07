// F-206's pure Credential Manager helpers (identity LLD §8.2's S-6 block, A-123): googleFailureOf,
// googleResultOf, googleRequest, and Token's toString. TP-6.33 (b), plus TP-6.33x.
// Robolectric, for the Bundles the credential types carry.
// IDs ending in "x" are test-architect additions, not LLD test-plan IDs.
package com.budmon.app.identity.google

import android.os.Bundle
import androidx.credentials.CustomCredential
import androidx.credentials.PasswordCredential
import androidx.credentials.exceptions.GetCredentialCancellationException
import androidx.credentials.exceptions.GetCredentialInterruptedException
import androidx.credentials.exceptions.GetCredentialUnknownException
import androidx.credentials.exceptions.NoCredentialException
import com.google.android.libraries.identity.googleid.GetGoogleIdOption
import com.google.android.libraries.identity.googleid.GetSignInWithGoogleOption
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/** A JWT-shaped ID token, as Google returns it. */
private const val ID_TOKEN = "eyJhbGciOiJSUzI1NiIsImtpZCI6IjEifQ.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJl"

@RunWith(RobolectricTestRunner::class)
class GoogleCredentialHelpersTest {
    // ---- googleFailureOf ----

    @Test
    fun `TP-6_33 (b) googleFailureOf - GetCredentialCancellationException → Cancelled, NoCredentialException → NoAccount, GetCredentialUnknownException → Failed`() {
        assertEquals(GoogleCredentialResult.Cancelled, googleFailureOf(GetCredentialCancellationException()))
        assertEquals(GoogleCredentialResult.NoAccount, googleFailureOf(NoCredentialException()))
        assertEquals(GoogleCredentialResult.Failed, googleFailureOf(GetCredentialUnknownException()))
    }

    @Test
    fun `TP-6_33x googleFailureOf - another GetCredentialException (interrupted) → Failed`() {
        assertEquals(GoogleCredentialResult.Failed, googleFailureOf(GetCredentialInterruptedException()))
    }

    // ---- googleResultOf ----

    @Test
    fun `TP-6_33 (b) googleResultOf with a Google ID-token CustomCredential → Token with its idToken`() {
        val google = GoogleIdTokenCredential.Builder().setId("gia@gmail.example").setIdToken(ID_TOKEN).build()
        val credential = CustomCredential(GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL, google.data)

        assertEquals(GoogleCredentialResult.Token(ID_TOKEN), googleResultOf(credential))
    }

    @Test
    fun `TP-6_33 (b) googleResultOf with a PasswordCredential → Failed`() {
        assertEquals(GoogleCredentialResult.Failed, googleResultOf(PasswordCredential("mona@example.com", "violet staircase umbrella")))
    }

    @Test
    fun `TP-6_33x googleResultOf with a CustomCredential of another type, and a Google type whose data doesn't parse → Failed`() {
        val otherType = CustomCredential("com.example.OTHER_CREDENTIAL", Bundle())
        val unparsable = CustomCredential(GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL, Bundle())

        assertEquals(GoogleCredentialResult.Failed, googleResultOf(otherType))
        assertEquals(GoogleCredentialResult.Failed, googleResultOf(unparsable))
    }

    // ---- googleRequest ----

    @Test
    fun `TP-6_33 (b) googleRequest(id, n, oneTap true) - one GetGoogleIdOption, filterByAuthorizedAccounts true, autoSelectEnabled false, server client ID id, nonce n`() {
        val request = googleRequest("id", "n", oneTap = true)

        val option = request.credentialOptions.single() as GetGoogleIdOption
        assertTrue(option.filterByAuthorizedAccounts)
        assertFalse(option.autoSelectEnabled)
        assertEquals("id", option.serverClientId)
        assertEquals("n", option.nonce)
    }

    @Test
    fun `TP-6_33 (b) googleRequest(id, n, oneTap false) - one GetSignInWithGoogleOption with id and n`() {
        val request = googleRequest("id", "n", oneTap = false)

        val option = request.credentialOptions.single() as GetSignInWithGoogleOption
        assertEquals("id", option.serverClientId)
        assertEquals("n", option.nonce)
    }

    // ---- Token's toString ----

    @Test
    fun `TP-6_33 (b) Token(t)_toString holds no token`() {
        val secret = "secret-id-token-value"

        val text = GoogleCredentialResult.Token(secret).toString()

        assertFalse(text.contains(secret))
        assertFalse("no t (the LLD's own example)", GoogleCredentialResult.Token("t").toString().contains("t"))
    }

    // ---- the interface's default ----

    @Test
    fun `TP-6_33x GoogleCredentialClient_Unavailable - isAvailable false`() {
        assertFalse(GoogleCredentialClient.Unavailable.isAvailable)
    }
}
