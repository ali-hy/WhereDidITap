// F-221: set when a Google sign-in linked the account; Home shows a notice once.
package com.budmon.app.identity.google

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class GoogleLinkedNotice
@Inject
constructor() {
    private val state = MutableStateFlow(false)

    /** A Google sign-in linked the account and the person hasn't been told yet. */
    val pending: StateFlow<Boolean> = state.asStateFlow()

    fun post() {
        state.value = true
    }

    fun consume() {
        state.value = false
    }
}
