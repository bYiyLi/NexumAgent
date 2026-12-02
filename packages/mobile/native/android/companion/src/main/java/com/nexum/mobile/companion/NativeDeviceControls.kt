package com.nexum.mobile.companion

import android.app.Activity
import android.app.Application
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Color
import android.graphics.PixelFormat
import android.os.Bundle
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.view.Gravity
import android.view.WindowManager
import android.widget.TextView
import org.json.JSONObject
import java.util.Collections
import java.util.IdentityHashMap

/** Android-owned controls. Clipboard contents are returned only by explicit clipboard requests. */
internal object NativeDeviceControls {
    private lateinit var context: Context
    private val activities = Collections.newSetFromMap(IdentityHashMap<Activity, Boolean>())
    @Volatile private var foreground = false
    private val wakeLocks = mutableMapOf<String, PowerManager.WakeLock>()
    private var overlayOwner: String? = null
    private var overlay: TextView? = null
    private var overlayParams: WindowManager.LayoutParams? = null

    fun start(application: Application) {
        context = application.applicationContext
        application.registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
            override fun onActivityResumed(activity: Activity) { activities.add(activity); foreground = activities.isNotEmpty() }
            override fun onActivityPaused(activity: Activity) { activities.remove(activity); foreground = activities.isNotEmpty() }
            override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {}
            override fun onActivityStarted(activity: Activity) {}
            override fun onActivityStopped(activity: Activity) {}
            override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}
            override fun onActivityDestroyed(activity: Activity) { activities.remove(activity); foreground = activities.isNotEmpty() }
        })
    }

    fun capabilities(): List<String> = buildList {
        add("actions.screen.keepAwake")
        if (Settings.canDrawOverlays(context)) add("actions.overlay")
        if (foreground) { add("clipboard.get"); add("clipboard.set") }
    }

    fun diagnostics(): JSONObject = JSONObject()
        .put("clipboardRequiresCompanionForeground", true).put("companionForeground", foreground)
        .put("overlayPermission", Settings.canDrawOverlays(context))
        .put("interactive", context.getSystemService(PowerManager::class.java).isInteractive)
        .put("batteryOptimizationExempt", context.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(context.packageName))
        .put("keepAwakeMaximumMs", 600_000)

    fun handle(route: String, session: DeviceSession, input: JSONObject, guard: RequestGuard): JSONObject? {
        if (route !in setOf("system/clipboard/get", "system/clipboard/set", "system/keep-awake", "system/overlay")) return null
        return CompanionRuntime.onMain(guard.remainingMs(), if (route.endsWith("/get")) "no_effect" else "unknown", guard) {
            CompanionRuntime.withActiveSession(session) {
                when (route) {
                    "system/clipboard/get" -> getClipboard()
                    "system/clipboard/set" -> setClipboard(input)
                    "system/keep-awake" -> keepAwake(session.id, input)
                    else -> setOverlay(session.id, input)
                }
            }
        }
    }

    private fun requireClipboardForeground() {
        if (!foreground) throw ProtocolFailure("MOBILE_PERMISSION_REQUIRED", "Open the Nexum Companion Activity to access the Android clipboard.", 403)
    }

    private fun getClipboard(): JSONObject {
        requireClipboardForeground()
        val clip = context.getSystemService(ClipboardManager::class.java).primaryClip
        val item = if (clip != null && clip.itemCount > 0) clip.getItemAt(0) else null
        if (item != null && item.text == null) {
            throw ProtocolFailure("MOBILE_CAPABILITY_UNAVAILABLE", "This clipboard item contains non-text data.", 409)
        }
        val text = item?.text?.toString() ?: ""
        if (text.length > 16_384) throw ProtocolFailure("MOBILE_RESOURCE_LIMIT", "Clipboard text exceeds the read limit.", 413)
        return JSONObject().put("text", text)
    }

    private fun setClipboard(input: JSONObject): JSONObject {
        requireClipboardForeground()
        val text = input.get("text")
        if (text !is String || text.length > 16_384) throw ProtocolFailure("MOBILE_INVALID_INPUT", "Clipboard text is invalid or exceeds its limit.")
        val clipboard = context.getSystemService(ClipboardManager::class.java)
        clipboard.setPrimaryClip(ClipData.newPlainText("Nexum", text))
        val verified = clipboard.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.text?.toString() == text
        return JSONObject().put("written", true).put("verified", verified)
    }

    private fun keepAwake(owner: String, input: JSONObject): JSONObject {
        val enabled = input.get("enabled")
        if (enabled !is Boolean) throw ProtocolFailure("MOBILE_INVALID_INPUT", "Keep-awake enabled must be boolean.")
        val current = wakeLocks[owner]
        if (current?.isHeld == true) current.release()
        wakeLocks.remove(owner)
        if (enabled) {
            val power = context.getSystemService(PowerManager::class.java)
            @Suppress("DEPRECATION")
            val lock = power.newWakeLock(PowerManager.SCREEN_BRIGHT_WAKE_LOCK, "NexumMobile:screen")
            lock.setReferenceCounted(false)
            wakeLocks[owner] = lock
            lock.acquire(600_000L)
        }
        return JSONObject().put("enabled", wakeLocks[owner]?.isHeld == true).put("maximumMs", 600_000)
    }

    private fun setOverlay(owner: String, input: JSONObject): JSONObject {
        val visible = input.get("visible")
        if (visible !is Boolean) throw ProtocolFailure("MOBILE_INVALID_INPUT", "Overlay visibility must be boolean.")
        if (overlayOwner != null && overlayOwner != owner) throw ProtocolFailure("MOBILE_DEVICE_BUSY", "Another paired session owns the overlay.", 409)
        if (!visible) {
            removeOverlay(owner)
            return JSONObject().put("visible", false)
        }
        if (!Settings.canDrawOverlays(context)) throw ProtocolFailure("MOBILE_PERMISSION_REQUIRED", "Grant Nexum display-over-other-apps access in Android Settings.", 403)
        val maximum = context.resources.displayMetrics.heightPixels - 100
        val offset = if (input.has("offset")) input.getInt("offset") else 100
        if (offset !in 0..maximum.coerceAtLeast(0)) throw ProtocolFailure("MOBILE_INVALID_INPUT", "Overlay offset is outside the display.")
        val manager = context.getSystemService(WindowManager::class.java)
        val params = overlayParams ?: WindowManager.LayoutParams(WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE,
            PixelFormat.TRANSLUCENT).apply { gravity = Gravity.TOP or Gravity.END; x = 16 }
        params.y = offset
        if (overlay == null) {
            val view = TextView(context).apply {
                text = "Nexum"
                setTextColor(Color.WHITE)
                setBackgroundColor(0xCC222222.toInt())
                setPadding(12, 8, 12, 8)
                importantForAccessibility = android.view.View.IMPORTANT_FOR_ACCESSIBILITY_NO
            }
            // Retain identity before attachment so a partial add can still be cleaned up.
            overlayOwner = owner
            overlay = view
            overlayParams = params
            manager.addView(view, params)
        } else manager.updateViewLayout(requireNotNull(overlay), params)
        return JSONObject().put("visible", true).put("attached", overlay?.isAttachedToWindow == true)
            .put("offset", offset).put("coordinateUnit", "px")
    }

    private fun removeOverlay(owner: String) {
        if (overlayOwner != owner) return
        val view = overlay
        if (view != null) {
            try { context.getSystemService(WindowManager::class.java).removeViewImmediate(view) }
            catch (error: IllegalArgumentException) { if (view.isAttachedToWindow) throw error }
            if (view.isAttachedToWindow) throw ProtocolFailure("MOBILE_OPERATION_TIMEOUT", "Overlay removal is still pending.", 408)
        }
        overlay = null
        overlayOwner = null
        overlayParams = null
    }

    fun closeSession(owner: String) {
        val cleanup = {
            val lock = wakeLocks[owner]
            if (lock?.isHeld == true) lock.release()
            wakeLocks.remove(owner)
            removeOverlay(owner)
        }
        if (Looper.myLooper() == CompanionRuntime.main.looper) cleanup()
        else CompanionRuntime.onMain(5_000) { cleanup() }
    }
}
