// F-206: Credential Manager's Google sign-in, behind an interface so view models can use a fake.
package com.budmon.app.identity.google

import android.app.Activity
import androidx.credentials.Credential
import androidx.credentials.CredentialManager
import androidx.credentials.CustomCredential
import androidx.credentials.GetCredentialRequest
import androidx.credentials.exceptions.GetCredentialCancellationException
import androidx.credentials.exceptions.GetCredentialException
import androidx.credentials.exceptions.NoCredentialException
import com.budmon.app.BuildConfig
import com.google.android.libraries.identity.googleid.GetGoogleIdOption
import com.google.android.libraries.identity.googleid.GetSignInWithGoogleOption
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential
import javax.inject.Inject

sealed interface GoogleCredentialResult {
    data class Token(val idToken: String) : GoogleCredentialResult {
        // The ID token never reaches a log.
        override fun toString() = "Token(…)"
    }

    /** The person closed the sheet. */
    data object Cancelled : GoogleCredentialResult

    /** No Google account, or none authorised for one-tap. */
    data object NoAccount : GoogleCredentialResult

    /** Any other failure, or a credential that isn't a Google ID token. */
    data object Failed : GoogleCredentialResult
}

interface GoogleCredentialClient {
    /** The server client ID is configured. */
    val isAvailable: Boolean

    suspend fun signIn(
        activity: Activity,
        nonce: String,
        oneTap: Boolean,
    ): GoogleCredentialResult

    /** The default for tests and builds without Google. */
    object Unavailable : GoogleCredentialClient {
        override val isAvailable = false

        override suspend fun signIn(
            activity: Activity,
            nonce: String,
            oneTap: Boolean,
        ) = GoogleCredentialResult.Failed
    }
}

class CredentialManagerGoogleClient
@Inject
constructor() : GoogleCredentialClient {
    override val isAvailable: Boolean get() = BuildConfig.GOOGLE_SERVER_CLIENT_ID.isNotEmpty()

    override suspend fun signIn(
        activity: Activity,
        nonce: String,
        oneTap: Boolean,
    ): GoogleCredentialResult {
        if (!isAvailable) return GoogleCredentialResult.Failed
        return try {
            val response =
                CredentialManager.create(activity)
                    .getCredential(activity, googleRequest(BuildConfig.GOOGLE_SERVER_CLIENT_ID, nonce, oneTap))
            googleResultOf(response.credential)
        } catch (e: GetCredentialException) {
            googleFailureOf(e)
        }
    }
}

/** One option: one-tap (authorised accounts only, no auto-select) or the full "Sign in with Google" sheet. */
internal fun googleRequest(
    serverClientId: String,
    nonce: String,
    oneTap: Boolean,
): GetCredentialRequest {
    val option =
        if (oneTap) {
            GetGoogleIdOption.Builder()
                .setFilterByAuthorizedAccounts(true)
                .setAutoSelectEnabled(false)
                .setServerClientId(serverClientId)
                .setNonce(nonce)
                .build()
        } else {
            GetSignInWithGoogleOption.Builder(serverClientId).setNonce(nonce).build()
        }
    return GetCredentialRequest.Builder().addCredentialOption(option).build()
}

/** A Google ID-token credential becomes a [GoogleCredentialResult.Token]; anything else fails. */
internal fun googleResultOf(credential: Credential): GoogleCredentialResult {
    if (credential !is CustomCredential || credential.type != GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL) {
        return GoogleCredentialResult.Failed
    }
    return try {
        GoogleCredentialResult.Token(GoogleIdTokenCredential.createFrom(credential.data).idToken)
    } catch (_: Exception) {
        GoogleCredentialResult.Failed
    }
}

internal fun googleFailureOf(e: GetCredentialException): GoogleCredentialResult =
    when (e) {
        is GetCredentialCancellationException -> GoogleCredentialResult.Cancelled
        is NoCredentialException -> GoogleCredentialResult.NoAccount
        else -> GoogleCredentialResult.Failed
    }
