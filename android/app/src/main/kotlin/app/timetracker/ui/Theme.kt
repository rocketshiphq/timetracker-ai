package app.timetracker.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

private val Light = lightColorScheme(
    primary = Color(0xFF2F4B8F), onPrimary = Color.White,
    primaryContainer = Color(0xFFDCE4FA), onPrimaryContainer = Color(0xFF0E1B3D),
    secondary = Color(0xFFD9502F), tertiary = Color(0xFF0B7A75),
    background = Color(0xFFF8F9FC), surface = Color(0xFFF8F9FC),
    surfaceContainer = Color(0xFFEDF0F7), surfaceContainerHigh = Color(0xFFE6EAF3),
    error = Color(0xFFC62828),
)
private val Dark = darkColorScheme(
    primary = Color(0xFFAFC2FF), onPrimary = Color(0xFF0E1B3D),
    primaryContainer = Color(0xFF23386F), onPrimaryContainer = Color(0xFFDCE4FA),
    secondary = Color(0xFFFF9B80), tertiary = Color(0xFF63D6CE),
    background = Color(0xFF10131B), surface = Color(0xFF10131B),
    surfaceContainer = Color(0xFF1A1F2B), surfaceContainerHigh = Color(0xFF232937),
    error = Color(0xFFFF8A80),
)

@Composable
fun TimeTrackerTheme(dark: Boolean = isSystemInDarkTheme(), content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = if (dark) Dark else Light, content = content)
}
