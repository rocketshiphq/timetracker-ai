package app.timetracker.data

import java.time.Duration
import java.time.Instant

data class PomodoroConfig(
    val focusMinutes: Int = 25,
    val breakMinutes: Int = 5,
    val autoStartBreak: Boolean = true,
    val autoStartFocus: Boolean = false,
    val trackBreaks: Boolean = false,
)

enum class PomodoroPhase { IDLE, FOCUS, AWAITING_BREAK, ON_BREAK, AWAITING_FOCUS }

enum class PomodoroEffect { NOTIFY_FOCUS_COMPLETE, NOTIFY_BREAK_COMPLETE, START_FOCUS_ENTRY, STOP_ENTRY, START_BREAK_ENTRY }

/** Focus/break interval state machine (port of the Mac PomodoroMachine). Time is passed in. */
class PomodoroMachine(val config: PomodoroConfig = PomodoroConfig()) {
    var phase = PomodoroPhase.IDLE; private set
    var phaseStart: Instant? = null; private set
    var completedFocus = 0; private set

    private val phaseSeconds: Long?
        get() = when (phase) {
            PomodoroPhase.FOCUS -> config.focusMinutes * 60L
            PomodoroPhase.ON_BREAK -> config.breakMinutes * 60L
            else -> null
        }

    fun remainingSeconds(now: Instant): Long? {
        val d = phaseSeconds ?: return null
        val s = phaseStart ?: return null
        return maxOf(0L, d - Duration.between(s, now).seconds)
    }

    fun start(now: Instant, entryAlreadyRunning: Boolean = false): List<PomodoroEffect> {
        phase = PomodoroPhase.FOCUS; phaseStart = now
        return if (entryAlreadyRunning) emptyList() else listOf(PomodoroEffect.START_FOCUS_ENTRY)
    }

    fun stop(): List<PomodoroEffect> {
        val wasActive = phase == PomodoroPhase.FOCUS || (phase == PomodoroPhase.ON_BREAK && config.trackBreaks)
        phase = PomodoroPhase.IDLE; phaseStart = null
        return if (wasActive) listOf(PomodoroEffect.STOP_ENTRY) else emptyList()
    }

    fun tick(now: Instant): List<PomodoroEffect> {
        val d = phaseSeconds ?: return emptyList()
        val s = phaseStart ?: return emptyList()
        if (Duration.between(s, now).seconds < d) return emptyList()
        when (phase) {
            PomodoroPhase.FOCUS -> {
                completedFocus += 1
                val fx = mutableListOf(PomodoroEffect.NOTIFY_FOCUS_COMPLETE, PomodoroEffect.STOP_ENTRY)
                if (config.autoStartBreak) {
                    phase = PomodoroPhase.ON_BREAK; phaseStart = s.plusSeconds(d)
                    if (config.trackBreaks) fx.add(PomodoroEffect.START_BREAK_ENTRY)
                } else { phase = PomodoroPhase.AWAITING_BREAK; phaseStart = null }
                return fx
            }
            PomodoroPhase.ON_BREAK -> {
                val fx = mutableListOf(PomodoroEffect.NOTIFY_BREAK_COMPLETE)
                if (config.trackBreaks) fx.add(PomodoroEffect.STOP_ENTRY)
                if (config.autoStartFocus) {
                    phase = PomodoroPhase.FOCUS; phaseStart = s.plusSeconds(d)
                    fx.add(PomodoroEffect.START_FOCUS_ENTRY)
                } else { phase = PomodoroPhase.AWAITING_FOCUS; phaseStart = null }
                return fx
            }
            else -> return emptyList()
        }
    }

    fun advance(now: Instant): List<PomodoroEffect> = when (phase) {
        PomodoroPhase.IDLE -> start(now)
        PomodoroPhase.FOCUS -> {
            phase = PomodoroPhase.ON_BREAK; phaseStart = now
            listOf(PomodoroEffect.STOP_ENTRY) + if (config.trackBreaks) listOf(PomodoroEffect.START_BREAK_ENTRY) else emptyList()
        }
        PomodoroPhase.AWAITING_BREAK -> {
            phase = PomodoroPhase.ON_BREAK; phaseStart = now
            if (config.trackBreaks) listOf(PomodoroEffect.START_BREAK_ENTRY) else emptyList()
        }
        PomodoroPhase.ON_BREAK -> {
            phase = PomodoroPhase.FOCUS; phaseStart = now
            (if (config.trackBreaks) listOf(PomodoroEffect.STOP_ENTRY) else emptyList()) + PomodoroEffect.START_FOCUS_ENTRY
        }
        PomodoroPhase.AWAITING_FOCUS -> {
            phase = PomodoroPhase.FOCUS; phaseStart = now
            listOf(PomodoroEffect.START_FOCUS_ENTRY)
        }
    }
}
