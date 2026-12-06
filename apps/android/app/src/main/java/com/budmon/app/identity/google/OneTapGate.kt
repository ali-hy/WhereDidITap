// F-221: lets Google one-tap run once per process start.
package com.budmon.app.identity.google

import java.util.concurrent.atomic.AtomicBoolean
import javax.inject.Inject
import javax.inject.Singleton

@Singleton
class OneTapGate
@Inject
constructor() {
    private val used = AtomicBoolean(false)

    /** True on the first call in the process only. */
    fun tryConsume(): Boolean = used.compareAndSet(false, true)
}
