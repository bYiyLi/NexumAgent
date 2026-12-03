package com.nexum.mobile.testapp

import android.Manifest
import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.text.Editable
import android.text.TextWatcher
import android.view.GestureDetector
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import java.util.Locale
import java.util.UUID

/** Independent local fixtures; existing TestActivity layout and resource semantics stay intact. */
class FixtureActivity : Activity() {
    private var longPressCount = 0
    private var doubleTapCount = 0
    private var deepLinkState = "idle"
    private var verifiedTag: String? = null
    private lateinit var longPressCounter: TextView
    private lateinit var doubleTapCounter: TextView
    private lateinit var deepLinkStatus: TextView
    private lateinit var deepLinkPath: TextView
    private lateinit var deepLinkTag: TextView
    private lateinit var notificationPermission: TextView
    private lateinit var notificationsEnabled: TextView
    private lateinit var notificationStatus: TextView
    private val notifications get() = getSystemService(NotificationManager::class.java)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        longPressCount = savedInstanceState?.getInt("longPressCount")?.coerceAtLeast(0) ?: 0
        doubleTapCount = savedInstanceState?.getInt("doubleTapCount")?.coerceAtLeast(0) ?: 0
        if (savedInstanceState == null) acceptDeepLink(intent)
        else {
            deepLinkState = savedInstanceState.getString("deepLinkState")
                ?.takeIf { it in setOf("idle", "verified", "rejected") } ?: "idle"
            verifiedTag = canonicalTag(savedInstanceState.getString("verifiedTag"))
        }
        notifications.createNotificationChannel(NotificationChannel(
            NOTIFICATION_CHANNEL, getString(R.string.fixture_notification_channel),
            NotificationManager.IMPORTANCE_DEFAULT,
        ))

        val content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            isFocusableInTouchMode = true
            setPadding(dp(20), dp(16), dp(20), dp(16))
        }
        fun status(resourceId: Int): TextView = TextView(this).apply {
            id = resourceId
            textSize = 18f
            setPadding(0, dp(3), 0, dp(3))
            content.addView(this)
        }
        fun button(resourceId: Int, textResource: Int): Button = Button(this).apply {
            id = resourceId
            setText(textResource)
            content.addView(this, LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(56),
            ))
        }
        content.addView(TextView(this).apply {
            setText(R.string.fixture_title)
            textSize = 22f
        })
        deepLinkStatus = status(R.id.fixture_deep_link_state)
        deepLinkPath = status(R.id.fixture_deep_link_path)
        deepLinkTag = status(R.id.fixture_deep_link_tag).apply { textSize = 14f }
        longPressCounter = status(R.id.fixture_long_press_count)
        button(R.id.fixture_long_press_target, R.string.fixture_long_press_target).apply {
            setOnLongClickListener {
                if (longPressCount < Int.MAX_VALUE) longPressCount += 1
                updateGestureCounters()
                true
            }
        }
        doubleTapCounter = status(R.id.fixture_double_tap_count)
        button(R.id.fixture_double_tap_target, R.string.fixture_double_tap_target).apply {
            val gestures = GestureDetector(this@FixtureActivity,
                object : GestureDetector.SimpleOnGestureListener() {
                    override fun onDown(event: MotionEvent) = true
                    override fun onDoubleTap(event: MotionEvent): Boolean {
                        if (doubleTapCount < Int.MAX_VALUE) doubleTapCount += 1
                        updateGestureCounters()
                        return true
                    }
                    override fun onDoubleTapEvent(event: MotionEvent) = true
                    override fun onSingleTapConfirmed(event: MotionEvent) = true
                }).apply { setIsLongpressEnabled(false) }
            setOnTouchListener { view, event ->
                gestures.onTouchEvent(event)
                // 正常点击事件不会改变手势计数，只有真实 onDoubleTap 会计数。
                if (event.actionMasked == MotionEvent.ACTION_UP) view.performClick()
                true
            }
        }
        button(R.id.fixture_reset, R.string.fixture_reset).setOnClickListener {
            longPressCount = 0
            doubleTapCount = 0
            updateGestureCounters()
        }
        notificationPermission = status(R.id.fixture_notification_permission)
        notificationsEnabled = status(R.id.fixture_notification_enabled)
        notificationStatus = status(R.id.fixture_notification_status)
        button(R.id.fixture_notification_request, R.string.fixture_notification_request)
            .setOnClickListener {
                if (Build.VERSION.SDK_INT >= 33 &&
                    checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                    requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), NOTIFICATION_PERMISSION_REQUEST)
                } else updateNotificationPermission()
            }
        button(R.id.fixture_notification_post, R.string.fixture_notification_post)
            .setOnClickListener { postLocalNotification() }
        button(R.id.fixture_notification_cancel, R.string.fixture_notification_cancel)
            .setOnClickListener {
                notifications.cancel(NOTIFICATION_ID)
                notificationStatus.text = getString(R.string.fixture_notification_status, "cancelled")
            }
        // 只用于真实树的隐私验收；三个标记都是固定假值，不是真实凭据。
        val passwordLength = status(R.id.fixture_password_length)
        content.addView(EditText(this).apply {
            id = R.id.fixture_password_input
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            setSingleLine(true)
            setTransformationMethod(android.text.method.PasswordTransformationMethod.getInstance())
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
            isSaveEnabled = false
            hint = FAKE_PASSWORD_HINT
            contentDescription = FAKE_PASSWORD_LABEL
            setText(FAKE_PASSWORD_VALUE)
            passwordLength.text = getString(R.string.fixture_password_length, length())
            addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(text: CharSequence?, start: Int, count: Int, after: Int) {}
                override fun onTextChanged(text: CharSequence?, start: Int, before: Int, count: Int) {
                    passwordLength.text = getString(R.string.fixture_password_length, text?.length ?: 0)
                }
                override fun afterTextChanged(text: Editable?) {}
            })
        }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(56)))

        val scroll = ScrollView(this).apply {
            isFillViewport = true
            addView(content)
            setOnApplyWindowInsetsListener { view, insets ->
                val bars = insets.getInsets(WindowInsets.Type.systemBars())
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
                insets
            }
        }
        setContentView(scroll)
        content.requestFocus()
        scroll.requestApplyInsets()
        updateDeepLinkStatus()
        updateGestureCounters()
        updateNotificationPermission()
        notificationStatus.text = getString(R.string.fixture_notification_status, "idle")
    }

    override fun onResume() {
        super.onResume()
        updateNotificationPermission()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        acceptDeepLink(intent)
        updateDeepLinkStatus()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == NOTIFICATION_PERMISSION_REQUEST) updateNotificationPermission()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        outState.putInt("longPressCount", longPressCount)
        outState.putInt("doubleTapCount", doubleTapCount)
        outState.putString("deepLinkState", deepLinkState)
        outState.putString("verifiedTag", verifiedTag)
        super.onSaveInstanceState(outState)
    }

    private fun acceptDeepLink(input: Intent) {
        deepLinkState = if (input.action == Intent.ACTION_VIEW) "rejected" else "idle"
        verifiedTag = null
        if (input.action != Intent.ACTION_VIEW) return
        val uri = input.data ?: return
        if (!uri.isHierarchical || uri.scheme != "nexum-test" || uri.encodedAuthority != "fixture" ||
            uri.encodedPath != "/verify" || uri.encodedFragment != null) return
        val tag = if (uri.encodedQuery == null) null else {
            if (uri.queryParameterNames != setOf("tag")) return
            val values = uri.getQueryParameters("tag")
            if (values.size != 1) return
            canonicalTag(values[0]) ?: return
        }
        // 只保存 canonical UUID 或固定 verified 状态；从不保存或显示原始 URI。
        verifiedTag = tag
        deepLinkState = "verified"
    }

    private fun canonicalTag(value: String?): String? {
        if (value == null || !UUID_SHAPE.matches(value)) return null
        return UUID.fromString(value).toString().lowercase(Locale.ROOT)
    }

    private fun updateDeepLinkStatus() {
        deepLinkStatus.text = getString(R.string.fixture_deep_link_state, deepLinkState)
        deepLinkPath.text = getString(R.string.fixture_deep_link_path, if (deepLinkState == "verified") "/verify" else "none")
        deepLinkTag.text = getString(R.string.fixture_deep_link_tag, verifiedTag ?: "none")
    }

    private fun updateGestureCounters() {
        longPressCounter.text = getString(R.string.fixture_long_press_count, longPressCount)
        doubleTapCounter.text = getString(R.string.fixture_double_tap_count, doubleTapCount)
    }

    private fun updateNotificationPermission() {
        val permission = if (Build.VERSION.SDK_INT < 33) "not_required"
            else if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) "granted"
            else "denied"
        notificationPermission.text = getString(R.string.fixture_notification_permission, permission)
        notificationsEnabled.text = getString(R.string.fixture_notification_enabled, notifications.areNotificationsEnabled().toString())
    }

    private fun postLocalNotification() {
        updateNotificationPermission()
        val state = if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) "permission_required"
        else if (!notifications.areNotificationsEnabled()) "notifications_disabled"
        else if (notifications.getNotificationChannel(NOTIFICATION_CHANNEL)?.importance == NotificationManager.IMPORTANCE_NONE) "channel_disabled"
        else {
            try {
                notifications.notify(NOTIFICATION_ID, Notification.Builder(this, NOTIFICATION_CHANNEL)
                    .setSmallIcon(android.R.drawable.ic_dialog_info)
                    .setContentTitle(getString(R.string.fixture_notification_title))
                    .setContentText(getString(R.string.fixture_notification_text))
                    .setCategory(Notification.CATEGORY_STATUS)
                    .setVisibility(Notification.VISIBILITY_PRIVATE)
                    .setOnlyAlertOnce(true)
                    .setAutoCancel(false)
                    .build())
                "posted"
            } catch (_: SecurityException) {
                updateNotificationPermission()
                "permission_required"
            }
        }
        notificationStatus.text = getString(R.string.fixture_notification_status, state)
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    private companion object {
        const val FAKE_PASSWORD_VALUE = "NEXUM_TEST_ONLY_FAKE_PASSWORD_VALUE_56"
        const val FAKE_PASSWORD_HINT = "NEXUM_TEST_ONLY_FAKE_PASSWORD_HINT_56"
        const val FAKE_PASSWORD_LABEL = "NEXUM_TEST_ONLY_FAKE_PASSWORD_LABEL_56"
        const val NOTIFICATION_CHANNEL = "nexum_fixture"
        const val NOTIFICATION_ID = 5602
        const val NOTIFICATION_PERMISSION_REQUEST = 5602
        val UUID_SHAPE = Regex("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
    }
}
