package com.nexum.mobile.companion

import android.app.Activity
import android.graphics.Canvas
import android.graphics.Color
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricPrompt
import android.os.Bundle
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import android.text.Layout
import android.text.StaticLayout
import android.text.TextPaint
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

/** Exact preview is drawn locally; no recipient/body is placed in text, hint or AX descriptions. */
class NativeSmsConsentActivity : Activity() {
    private var nonce: String? = null
    private val handler = Handler(Looper.getMainLooper())
    private var signal: CancellationSignal? = null
    private var authenticated = false
    private var resumed = false
    private var finishedApproval = false
    private lateinit var status: TextView
    private val refresh = object : Runnable {
        override fun run() {
            val id = nonce ?: return
            val state = try { NativeSmsActions.uiState(id) } catch (_: RuntimeException) { "closed" }
            if (state !in setOf("prepared", "authenticating", "approved")) { finish(); return }
            if (authenticated && resumed && hasWindowFocus() && !isFinishing) {
                val granted = try { NativeSmsActions.authenticated(id) } catch (_: RuntimeException) { false }
                if (!granted) { finish(); return }
                authenticated = false
                finishedApproval = true
                status.text = "已完成本机认证。当前调用仍需保持 Nexum 授权才能执行一次操作。"
            }
            handler.postDelayed(this, 200)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        if (android.os.Build.VERSION.SDK_INT >= 31) window.setHideOverlayWindows(true)
        val id = intent.getStringExtra("nonce")
        if (id == null || savedInstanceState != null) { finish(); return }
        nonce = id
        val preview = try { NativeSmsActions.showPreview(id) } catch (_: RuntimeException) { null }
        if (preview == null) { finish(); return }
        val layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(24, 32, 24, 24)
            filterTouchesWhenObscured = true
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
            importantForContentCapture = View.IMPORTANT_FOR_CONTENT_CAPTURE_NO_EXCLUDE_DESCENDANTS
            isSaveEnabled = false
        }
        layout.addView(TextView(this).apply {
            text = "本机短信操作确认\n核对下方完整操作，再完成新的系统认证。拒绝或关闭不会执行。"
            textSize = 20f
        })
        val scroll = ScrollView(this).apply {
            addView(PrivatePreview(this@NativeSmsConsentActivity, preview))
            isSaveEnabled = false
        }
        layout.addView(scroll, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
        status = TextView(this).apply { text = "等待本机确认。" }
        layout.addView(status)
        layout.addView(Button(this).apply {
            text = "确认以上固定操作并验证"
            filterTouchesWhenObscured = true
            setOnTouchListener { _, event -> event.flags and (MotionEvent.FLAG_WINDOW_IS_OBSCURED or MotionEvent.FLAG_WINDOW_IS_PARTIALLY_OBSCURED) != 0 }
            setOnClickListener {
                if (signal != null || finishedApproval) return@setOnClickListener
                val cancellation = CancellationSignal()
                val allowed = try { NativeSmsActions.beginAuthentication(id, cancellation) } catch (_: RuntimeException) { false }
                if (!allowed) { finish(); return@setOnClickListener }
                signal = cancellation
                val prompt = BiometricPrompt.Builder(this@NativeSmsConsentActivity)
                    .setTitle("确认本次短信操作")
                    .setSubtitle("仅适用于刚刚预览的固定操作")
                    .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG or BiometricManager.Authenticators.DEVICE_CREDENTIAL)
                    .setConfirmationRequired(true).build()
                try {
                    prompt.authenticate(cancellation, mainExecutor, object : BiometricPrompt.AuthenticationCallback() {
                        override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                            if (result.authenticationType !in setOf(BiometricPrompt.AUTHENTICATION_RESULT_TYPE_BIOMETRIC,
                                    BiometricPrompt.AUTHENTICATION_RESULT_TYPE_DEVICE_CREDENTIAL)) { finish(); return }
                            authenticated = true
                            handler.removeCallbacks(refresh); handler.post(refresh)
                        }
                        override fun onAuthenticationError(errorCode: Int, errString: CharSequence) { finish() }
                    })
                } catch (_: RuntimeException) { finish() }
            }
        })
        layout.addView(Button(this).apply {
            text = "取消本次操作"
            setOnClickListener { finish() }
        })
        setContentView(layout)
        handler.post(refresh)
    }

    override fun onResume() { super.onResume(); resumed = true }
    override fun finish() {
        // Fence at the local close action, before asynchronous Activity teardown can race consume.
        nonce?.let { try { NativeSmsActions.localCancel(it) } catch (_: RuntimeException) { } }
        super.finish()
    }
    override fun onPause() {
        resumed = false
        // A device-credential system challenge can pause this Activity. Its real callback must return
        // to this same preview before approval is issued. A plain preview losing foreground is cancelled.
        if (signal == null) finish()
        super.onPause()
    }
    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        signal?.cancel()
        nonce?.let { try { NativeSmsActions.previewClosed(it) } catch (_: RuntimeException) { } }
        super.onDestroy()
    }

    private class PrivatePreview(context: android.content.Context, private val value: String) : View(context) {
        private val paint = TextPaint().apply { color = Color.BLACK; textSize = 18 * resources.displayMetrics.scaledDensity }
        private var drawing: StaticLayout? = null
        init {
            importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
            importantForAutofill = IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
            importantForContentCapture = IMPORTANT_FOR_CONTENT_CAPTURE_NO_EXCLUDE_DESCENDANTS
            isSaveEnabled = false
            contentDescription = null
        }
        override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
            val width = MeasureSpec.getSize(widthMeasureSpec).coerceAtLeast(1)
            drawing = StaticLayout.Builder.obtain(value, 0, value.length, paint, (width - 24).coerceAtLeast(1))
                .setAlignment(Layout.Alignment.ALIGN_NORMAL).setIncludePad(true).build()
            setMeasuredDimension(width, (drawing?.height ?: 1) + 24)
        }
        override fun onDraw(canvas: Canvas) {
            super.onDraw(canvas)
            canvas.save(); canvas.translate(12f, 12f); drawing?.draw(canvas); canvas.restore()
        }
        override fun onInitializeAccessibilityNodeInfo(info: android.view.accessibility.AccessibilityNodeInfo) {
            super.onInitializeAccessibilityNodeInfo(info)
            info.text = null; info.contentDescription = null; info.hintText = null
        }
    }
}
