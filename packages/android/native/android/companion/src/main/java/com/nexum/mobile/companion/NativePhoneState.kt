package com.nexum.mobile.companion

import android.accessibilityservice.AccessibilityServiceInfo
import android.app.KeyguardManager
import android.graphics.Rect
import android.os.Looper
import android.os.PowerManager
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import org.json.JSONArray
import org.json.JSONObject

/** Read-only default-display facts. No input text or persistent device identity is read. */
@Suppress("DEPRECATION")
internal object NativePhoneState {
    fun read(session: DeviceSession, guard: RequestGuard): JSONObject {
        check(Looper.myLooper() == CompanionRuntime.main.looper)
        guard.assertPending()
        CompanionRuntime.assertActive(session)
        val warnings = linkedSetOf<String>()
        val context = CompanionRuntime.context
        val interactive = try {
            context.getSystemService(PowerManager::class.java)?.isInteractive
                ?: run { warnings.add("interactive_state_unavailable"); null }
        } catch (_: Exception) { warnings.add("interactive_state_unavailable"); null }
        val locked = try {
            context.getSystemService(KeyguardManager::class.java)?.isKeyguardLocked
                ?: run { warnings.add("lock_state_unavailable"); null }
        } catch (_: Exception) { warnings.add("lock_state_unavailable"); null }
        var foregroundApp: JSONObject? = null
        var focus: JSONObject? = null
        var keyboard = unknownKeyboard("accessibility_unavailable")
        val service = CompanionRuntime.accessibility
        if (service == null) {
            warnings.add("accessibility_unavailable")
        } else {
            val windows = try {
                if (((service.serviceInfo?.flags ?: 0) and AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS) == 0) {
                    warnings.add("interactive_windows_not_enabled")
                    null
                } else service.windows
            } catch (_: Exception) { warnings.add("window_snapshot_unavailable"); null }
            try {
                if (windows == null) {
                    keyboard = unknownKeyboard("keyboard_window_snapshot_unavailable")
                    warnings.add("foreground_window_snapshot_unavailable")
                } else if (windows.isEmpty()) {
                    keyboard = unknownKeyboard("keyboard_window_snapshot_empty")
                    warnings.add("foreground_window_snapshot_empty")
                } else {
                    keyboard = keyboardState(windows, warnings)
                    val root = applicationRoot(service, windows, warnings)
                    if (root != null) {
                        try {
                            val packageName = root.packageName?.toString()
                            if (packageName.isNullOrBlank() || packageName.length > 255 || packageName.any { it.code < 32 || it.code == 127 }) {
                                warnings.add("foreground_package_unavailable")
                            } else foregroundApp = JSONObject().put("id", packageName)
                            var focused: AccessibilityNodeInfo? = null
                            try {
                                focused = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
                                if (focused != null) focus = JSONObject()
                                    .put("resourceId", metadata(focused.viewIdResourceName, 1024, "focus_resource_id_unavailable", warnings))
                                    .put("className", metadata(focused.className, 512, "focus_class_unavailable", warnings))
                                    .put("editable", focused.isEditable)
                                    .put("password", focused.isPassword)
                            } catch (_: Exception) { warnings.add("focus_metadata_unavailable") }
                            finally { if (focused !== root) focused?.recycle() }
                        } catch (_: Exception) { warnings.add("foreground_metadata_unavailable") }
                        finally { root.recycle() }
                    }
                }
            } finally { windows?.forEach { it.recycle() } }
        }
        if (keyboard.isNull("visible")) warnings.add(keyboard.getString("reason"))
        guard.assertPending()
        CompanionRuntime.assertActive(session)
        return JSONObject().put("observedAt", System.currentTimeMillis())
            .put("foregroundApp", foregroundApp ?: JSONObject.NULL)
            .put("focus", focus ?: JSONObject.NULL)
            .put("keyboard", keyboard)
            .put("interactive", interactive ?: JSONObject.NULL)
            .put("locked", locked ?: JSONObject.NULL)
            .put("coverage", JSONObject().put("source", "android-native")
                .put("complete", warnings.isEmpty()).put("warnings", JSONArray(warnings.toList())))
    }

    private fun unknownKeyboard(reason: String) = JSONObject()
        .put("visible", JSONObject.NULL).put("source", "android-accessibility-windows").put("reason", reason)

    private fun keyboardState(windows: List<AccessibilityWindowInfo>, warnings: MutableSet<String>): JSONObject {
        return try {
            val inputWindows = windows.filter { it.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD }
            val visible = inputWindows.any { window ->
                val bounds = Rect()
                window.getBoundsInScreen(bounds)
                !bounds.isEmpty
            }
            if (inputWindows.isNotEmpty() && !visible) {
                unknownKeyboard("keyboard_window_bounds_unavailable")
            } else JSONObject().put("visible", visible).put("source", "android-accessibility-windows")
        } catch (_: Exception) {
            warnings.add("keyboard_window_snapshot_unavailable")
            unknownKeyboard("keyboard_window_snapshot_unavailable")
        }
    }

    private fun applicationRoot(service: MobileAccessibilityService, windows: List<AccessibilityWindowInfo>, warnings: MutableSet<String>): AccessibilityNodeInfo? {
        var candidate: AccessibilityNodeInfo? = null
        return try {
            val applications = windows.filter { it.type == AccessibilityWindowInfo.TYPE_APPLICATION }
            val focused = applications.filter { it.isFocused }
            val active = applications.filter { it.isActive }
            val preferred = when {
                focused.size == 1 -> focused.single()
                active.size == 1 -> active.single()
                else -> null
            }
            preferred?.root?.let { return it }
            candidate = service.rootInActiveWindow
            val root = candidate
            if (root != null && applications.any { it.id == root.windowId }) {
                candidate = null
                return root
            }
            warnings.add("foreground_application_root_unavailable")
            null
        } catch (_: Exception) { warnings.add("foreground_window_snapshot_unavailable"); null }
        finally { candidate?.recycle() }
    }

    private fun metadata(value: CharSequence?, maximum: Int, warning: String, warnings: MutableSet<String>): Any {
        if (value == null) return JSONObject.NULL
        if (value.length > maximum || value.any { it.code < 32 || it.code == 127 }) {
            warnings.add(warning)
            return JSONObject.NULL
        }
        return value.toString()
    }
}
