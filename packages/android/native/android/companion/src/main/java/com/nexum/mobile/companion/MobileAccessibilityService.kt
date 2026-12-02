package com.nexum.mobile.companion

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Bitmap
import android.graphics.Path
import android.graphics.Rect
import android.hardware.display.DisplayManager
import android.os.Bundle
import android.os.SystemClock
import android.util.DisplayMetrics
import android.view.Display
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

class MobileAccessibilityService : AccessibilityService() {
    private var foregroundPackage: String? = null
    override fun onServiceConnected() {
        CompanionRuntime.accessibility = this
        CompanionRuntime.event("accessibility.connected", JSONObject(), true)
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null) return
        CompanionRuntime.event("accessibility.changed", JSONObject()
            .put("packageName", event.packageName?.toString())
            .put("eventType", event.eventType), true)
        val packageName = event.packageName?.toString()
        if (event.eventType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED && packageName != null && packageName != foregroundPackage) {
            foregroundPackage?.let { CompanionRuntime.event("app.exited", JSONObject().put("packageName", it)) }
            CompanionRuntime.event("app.entered", JSONObject().put("packageName", packageName))
            foregroundPackage = packageName
        }
    }

    override fun onInterrupt() {
        CompanionRuntime.event("accessibility.interrupted", JSONObject())
    }

    override fun onDestroy() {
        if (CompanionRuntime.accessibility === this) CompanionRuntime.accessibility = null
        CompanionRuntime.invalidateAccessibilityNodes()
        CompanionRuntime.event("accessibility.disconnected", JSONObject(), true)
        super.onDestroy()
    }

    internal fun observe(session: DeviceSession): JSONObject {
        assertAvailable(session)
        session.releaseNodes()
        session.observationId = UUID.randomUUID().toString()
        session.observationGeneration = CompanionRuntime.generation
        val warnings = JSONArray()
        val root = rootInActiveWindow
        val packageName = root?.packageName?.toString() ?: ""
        val tree = JSONArray()
        if (root != null) {
            try {
                session.observationFingerprint = windowFingerprint(root)
                tree.put(serialize(root, session, warnings, 0))
            }
            finally { root.recycle() }
        } else warnings.put("The active window has no accessibility root.")
        val metrics = DisplayMetrics()
        val display = getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY)
            ?: throw ProtocolFailure("MOBILE_DISPLAY_UNAVAILABLE", "The default display is unavailable.", 409)
        @Suppress("DEPRECATION")
        display.getRealMetrics(metrics)
        return JSONObject().put("observationId", session.observationId)
            .put("sessionGeneration", session.observationGeneration)
            .put("observedAt", System.currentTimeMillis())
            .put("display", JSONObject().put("width", metrics.widthPixels).put("height", metrics.heightPixels)
                .put("coordinateUnit", "px"))
            .put("tree", tree)
            .put("foregroundApp", JSONObject().put("id", packageName))
            .put("coverage", JSONObject().put("complete", warnings.length() == 0)
                .put("warnings", warnings).put("source", "android-accessibility"))
    }

    private fun serialize(node: AccessibilityNodeInfo, session: DeviceSession, warnings: JSONArray, depth: Int): JSONObject {
        val id = UUID.randomUUID().toString()
        session.nodes[id] = AccessibilityNodeInfo.obtain(node)
        session.nodeFingerprints[id] = nodeFingerprint(node)
        val bounds = Rect()
        node.getBoundsInScreen(bounds)
        val result = JSONObject().put("id", id).put("resourceId", boundedText(node.viewIdResourceName, warnings))
            .put("className", boundedText(node.className, warnings))
            .put("text", if (node.isPassword) "" else boundedText(node.text, warnings))
            .put("hintText", if (node.isPassword) "" else boundedText(node.hintText, warnings))
            .put("showingHintText", node.isShowingHintText)
            .put("label", if (node.isPassword) "" else boundedText(node.contentDescription, warnings)).put("clickable", node.isClickable)
            .put("editable", node.isEditable).put("enabled", node.isEnabled).put("visible", node.isVisibleToUser)
            .put("scrollable", node.isScrollable).put("selected", node.isSelected).put("checked", node.isChecked)
            .put("focused", node.isFocused).put("password", node.isPassword)
            .put("bounds", JSONObject().put("x", bounds.left).put("y", bounds.top)
                .put("width", bounds.width()).put("height", bounds.height()).put("coordinateUnit", "px"))
        val children = JSONArray()
        if (depth >= 40 || session.nodes.size >= 2000) {
            if (node.childCount > 0) warnings.put("Accessibility tree was truncated at its node/depth limit.")
        } else {
            for (index in 0 until node.childCount) {
                if (session.nodes.size >= 2000) { warnings.put("Accessibility node limit reached."); break }
                val child = node.getChild(index) ?: continue
                try { children.put(serialize(child, session, warnings, depth + 1)) }
                finally { child.recycle() }
            }
        }
        return result.put("children", children)
    }

    private fun boundedText(value: CharSequence?, warnings: JSONArray): String? {
        if (value == null) return null
        if (value.length > 4096) warnings.put("Accessibility node text was truncated at its limit.")
        return value.take(4096).toString()
    }

    private fun node(session: DeviceSession, input: JSONObject): AccessibilityNodeInfo {
        if (input.optString("observationId") != session.observationId ||
            input.optLong("sessionGeneration", -1) != session.observationGeneration) {
            throw ProtocolFailure("MOBILE_STALE_OBSERVATION", "Observe the current screen before using this node.", 409)
        }
        if (session.observationGeneration != CompanionRuntime.generation) {
            val root = rootInActiveWindow
            val currentFingerprint = try { root?.let { windowFingerprint(it) } } finally { root?.recycle() }
            if (currentFingerprint == null || currentFingerprint != session.observationFingerprint) {
                throw ProtocolFailure("MOBILE_STALE_OBSERVATION", "The observed screen changed before the action.", 409)
            }
        }
        val nodeId = input.optString("nodeId")
        val value = session.nodes[nodeId]
            ?: throw ProtocolFailure("MOBILE_STALE_OBSERVATION", "The node reference is unavailable.", 409)
        if (!value.refresh()) throw ProtocolFailure("MOBILE_STALE_OBSERVATION", "The node is no longer available.", 409)
        if (nodeFingerprint(value) != session.nodeFingerprints[nodeId]) {
            throw ProtocolFailure("MOBILE_STALE_OBSERVATION", "The target node changed before the action.", 409)
        }
        return value
    }

    private fun nodeFingerprint(node: AccessibilityNodeInfo): String {
        val bounds = Rect().also { node.getBoundsInScreen(it) }
        return JSONArray(listOf(node.windowId, node.viewIdResourceName, node.className?.toString(),
            if (node.isPassword) "" else node.text?.toString(), if (node.isPassword) "" else node.contentDescription?.toString(), bounds.flattenToString(),
            node.isClickable, node.isEditable, node.isEnabled, node.isVisibleToUser, node.isScrollable,
            node.isSelected, node.isChecked, node.isFocused, node.isPassword, node.isShowingHintText, node.childCount)).toString()
    }

    private fun windowFingerprint(root: AccessibilityNodeInfo): String? {
        val digest = java.security.MessageDigest.getInstance("SHA-256")
        var count = 0
        var complete = true
        fun visit(node: AccessibilityNodeInfo, depth: Int) {
            if (++count > 2000 || depth > 40) { complete = false; return }
            digest.update(nodeFingerprint(node).toByteArray(Charsets.UTF_8))
            digest.update(0.toByte())
            for (index in 0 until node.childCount) {
                val child = node.getChild(index)
                if (child == null) { complete = false; continue }
                try { visit(child, depth + 1) } finally { child.recycle() }
                if (!complete) return
            }
        }
        visit(root, 0)
        if (!complete) return null
        return android.util.Base64.encodeToString(digest.digest(), android.util.Base64.NO_WRAP or android.util.Base64.NO_PADDING)
    }

    internal fun action(session: DeviceSession, input: JSONObject): JSONObject {
        assertAvailable(session)
        val performed = when (input.optString("type")) {
            "tapNode" -> node(session, input).performAction(AccessibilityNodeInfo.ACTION_CLICK)
            "type", "clearInput", "inputCredential" -> {
                val actionType = input.getString("type")
                val owned = !input.has("nodeId")
                val root = rootInActiveWindow
                var target: AccessibilityNodeInfo? = null
                try {
                    val expectedAppId = if (input.has("expectedAppId")) {
                        val expected = input.get("expectedAppId")
                        if (expected !is String || expected.isBlank() || expected.length > 255) {
                            throw ProtocolFailure("MOBILE_INVALID_INPUT", "The expected application ID is invalid.")
                        }
                        expected
                    } else null
                    if (actionType == "inputCredential" && expectedAppId == null) {
                        throw ProtocolFailure("MOBILE_INVALID_INPUT", "Credential input requires an expected application ID.")
                    }
                    if (expectedAppId != null && root?.packageName?.toString() != expectedAppId) {
                        throw ProtocolFailure("MOBILE_CREDENTIAL_APP_MISMATCH", "The expected application is not in the foreground.", 403)
                    }
                    target = if (owned) root?.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) else node(session, input)
                    if (target == null || !target.isEditable) {
                        throw ProtocolFailure("MOBILE_FOCUS_REQUIRED", "Focus an editable field before typing.", 409)
                    }
                    if (expectedAppId != null && target.packageName?.toString() != expectedAppId) {
                        throw ProtocolFailure("MOBILE_CREDENTIAL_APP_MISMATCH", "The focused input belongs to another application.", 403)
                    }
                    val text = if (actionType == "clearInput") "" else input.getString("text")
                    if (text.length > 16_384) throw ProtocolFailure("MOBILE_INVALID_INPUT", "Input text exceeds its limit.")
                    val replace = actionType != "type" || input.opt("clearFirst") == true
                    if (target.isPassword && !replace) {
                        throw ProtocolFailure("MOBILE_CAPABILITY_UNAVAILABLE", "Password fields support explicit replacement only.", 409)
                    }
                    val value = if (replace) text else {
                        val currentText = if (target.isShowingHintText) "" else target.text?.toString().orEmpty()
                        currentText + text
                    }
                    target.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply {
                        putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value)
                    })
                } finally {
                    if (owned) target?.recycle()
                    root?.recycle()
                }
            }
            "global" -> {
                val action = when (input.getString("action")) {
                    "home" -> GLOBAL_ACTION_HOME
                    "back" -> GLOBAL_ACTION_BACK
                    "app_switch" -> GLOBAL_ACTION_RECENTS
                    "notifications" -> GLOBAL_ACTION_NOTIFICATIONS
                    "quick_settings" -> GLOBAL_ACTION_QUICK_SETTINGS
                    else -> throw ProtocolFailure("MOBILE_CAPABILITY_UNAVAILABLE", "The global action is unavailable.")
                }
                performGlobalAction(action)
            }
            else -> throw ProtocolFailure("MOBILE_CAPABILITY_UNAVAILABLE", "The action is unavailable.")
        }
        return JSONObject().put("dispatched", true).put("performed", performed)
            .put("effect", if (performed) "unknown" else "no_effect")
    }

    internal fun gesture(session: DeviceSession, input: JSONObject, timeoutMs: Long, guard: RequestGuard): JSONObject {
        val deadline = SystemClock.elapsedRealtime() + timeoutMs
        val type = input.optString("type")
        if (input.has("coordinateUnit") && input.getString("coordinateUnit") != "px") {
            throw ProtocolFailure("MOBILE_INVALID_INPUT", "Android gestures require pixel coordinates.")
        }
        val pointAction = type in listOf("tap", "longPress", "doubleTap")
        val path = if (type == "scroll") scrollPath(input) else {
            val startX = finiteCoordinate(input, if (pointAction) "x" else "startX", true)
            val startY = finiteCoordinate(input, if (pointAction) "y" else "startY", false)
            Path().apply {
                moveTo(startX, startY)
                if (!pointAction) lineTo(finiteCoordinate(input, "endX", true), finiteCoordinate(input, "endY", false))
            }
        }
        val duration = when (type) {
            "tap", "doubleTap" -> 50L
            "longPress" -> input.optLong("durationMs", 600)
            else -> input.optLong("durationMs", 300)
        }
        if (duration !in 1..5000) throw ProtocolFailure("MOBILE_INVALID_INPUT", "Gesture duration is outside its allowed range.")
        if (type == "longPress" && duration < 400) throw ProtocolFailure("MOBILE_INVALID_INPUT", "Long press requires at least 400 milliseconds.")
        val builder = GestureDescription.Builder().addStroke(GestureDescription.StrokeDescription(path, 0, duration))
        if (type == "doubleTap") {
            val interval = input.optLong("intervalMs", 120)
            if (interval !in 50..1000) throw ProtocolFailure("MOBILE_INVALID_INPUT", "Double tap interval is outside its allowed range.")
            builder.addStroke(GestureDescription.StrokeDescription(path, duration + interval, duration))
        }
        val gesture = builder.build()
        val finished = CountDownLatch(1)
        var completed = false
        val accepted = CompanionRuntime.onMain(timeoutMs, "unknown", guard) {
            assertAvailable(session)
            dispatchGesture(gesture, object : GestureResultCallback() {
                override fun onCompleted(gestureDescription: GestureDescription?) { completed = true; finished.countDown() }
                override fun onCancelled(gestureDescription: GestureDescription?) { finished.countDown() }
            }, CompanionRuntime.main)
        }
        if (!accepted) return JSONObject().put("dispatched", false).put("performed", false).put("effect", "no_effect")
        if (!finished.await((deadline - SystemClock.elapsedRealtime()).coerceAtLeast(0), TimeUnit.MILLISECONDS)) {
            throw ProtocolFailure("MOBILE_ACTION_EFFECT_UNKNOWN", "The gesture did not complete before the deadline.", 408, "unknown")
        }
        return JSONObject().put("dispatched", true).put("performed", completed).put("effect", "unknown")
    }

    private fun scrollPath(input: JSONObject): Path {
        val direction = input.getString("direction")
        if (direction !in listOf("up", "down", "left", "right")) {
            throw ProtocolFailure("MOBILE_INVALID_INPUT", "Scroll direction is invalid.")
        }
        val metrics = DisplayMetrics()
        val display = getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY)
            ?: throw ProtocolFailure("MOBILE_DISPLAY_UNAVAILABLE", "The default display is unavailable.", 409)
        @Suppress("DEPRECATION")
        display.getRealMetrics(metrics)
        val dimension = if (direction in listOf("up", "down")) metrics.heightPixels else metrics.widthPixels
        val distance = input.optDouble("distance", dimension * 0.5)
        if (!distance.isFinite() || distance <= 0 || distance > dimension * 0.8) {
            throw ProtocolFailure("MOBILE_INVALID_INPUT", "Scroll distance is outside the display budget.")
        }
        val centerX = metrics.widthPixels / 2f
        val centerY = metrics.heightPixels / 2f
        val half = (distance / 2).toFloat()
        return Path().apply {
            when (direction) {
                "down" -> { moveTo(centerX, centerY + half); lineTo(centerX, centerY - half) }
                "up" -> { moveTo(centerX, centerY - half); lineTo(centerX, centerY + half) }
                "right" -> { moveTo(centerX + half, centerY); lineTo(centerX - half, centerY) }
                "left" -> { moveTo(centerX - half, centerY); lineTo(centerX + half, centerY) }
            }
        }
    }

    private fun finiteCoordinate(input: JSONObject, key: String, horizontal: Boolean): Float {
        val value = input.getDouble(key)
        val metrics = DisplayMetrics()
        val display = getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY)
            ?: throw ProtocolFailure("MOBILE_DISPLAY_UNAVAILABLE", "The default display is unavailable.", 409)
        @Suppress("DEPRECATION")
        display.getRealMetrics(metrics)
        val maximum = if (horizontal) metrics.widthPixels else metrics.heightPixels
        if (!value.isFinite() || value < 0 || value >= maximum) {
            throw ProtocolFailure("MOBILE_INVALID_INPUT", "A gesture coordinate is outside the display.")
        }
        return value.toFloat()
    }

    internal fun screenshot(session: DeviceSession, timeoutMs: Long, guard: RequestGuard): JSONObject {
        val deadline = SystemClock.elapsedRealtime() + timeoutMs
        val finished = CountDownLatch(1)
        val result = AtomicReference<JSONObject>()
        val failure = AtomicReference<ProtocolFailure>()
        CompanionRuntime.onMain(timeoutMs, guard = guard) {
            assertAvailable(session)
            takeScreenshot(Display.DEFAULT_DISPLAY, mainExecutor, object : TakeScreenshotCallback {
                override fun onSuccess(screenshot: ScreenshotResult) {
                    val hardware = screenshot.hardwareBuffer
                    try {
                        if (hardware.width.toLong() * hardware.height > 16_777_216) {
                            throw IllegalStateException("Screenshot dimensions exceed their limit")
                        }
                        val wrapped = Bitmap.wrapHardwareBuffer(hardware, screenshot.colorSpace)
                            ?: throw IllegalStateException("Screenshot bitmap is unavailable")
                        try {
                            val bitmap = wrapped.copy(Bitmap.Config.ARGB_8888, false)
                                ?: throw IllegalStateException("Screenshot conversion failed")
                            try {
                                val bytes = ByteArrayOutputStream()
                                if (!bitmap.compress(Bitmap.CompressFormat.PNG, 100, bytes)) {
                                    throw IllegalStateException("Screenshot compression failed")
                                }
                                if (bytes.size() > 8 * 1024 * 1024) {
                                    throw IllegalStateException("Screenshot exceeds its limit")
                                }
                                result.set(JSONObject().put("dataBase64", android.util.Base64.encodeToString(bytes.toByteArray(), android.util.Base64.NO_WRAP))
                                    .put("mimeType", "image/png").put("width", bitmap.width).put("height", bitmap.height)
                                    .put("source", "android-accessibility"))
                            } finally { bitmap.recycle() }
                        } finally { wrapped.recycle() }
                    } catch (_: Exception) {
                        failure.set(ProtocolFailure("MOBILE_SCREENSHOT_FAILED", "The accessibility screenshot could not be encoded.", 500))
                    } finally { hardware.close(); finished.countDown() }
                }
                override fun onFailure(errorCode: Int) {
                    failure.set(ProtocolFailure("MOBILE_SCREENSHOT_FAILED", "Accessibility screenshot failed with code $errorCode.", 409))
                    finished.countDown()
                }
            })
        }
        if (!finished.await((deadline - SystemClock.elapsedRealtime()).coerceAtLeast(0), TimeUnit.MILLISECONDS)) {
            throw ProtocolFailure("MOBILE_OPERATION_TIMEOUT", "The screenshot timed out.", 408)
        }
        failure.get()?.let { throw it }
        return result.get() ?: throw ProtocolFailure("MOBILE_SCREENSHOT_FAILED", "Screenshot result was unavailable.", 500)
    }

    private fun assertAvailable(session: DeviceSession) {
        CompanionRuntime.assertActive(session)
        if (CompanionRuntime.accessibility !== this) {
            throw ProtocolFailure("MOBILE_PERMISSION_REQUIRED", "The Nexum Accessibility Service is unavailable.", 403)
        }
    }
}
