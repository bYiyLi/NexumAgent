package com.nexum.mobile.companion

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.widget.Button
import android.widget.LinearLayout
import android.widget.Switch
import android.widget.TextView

/** Local settings only. Must be declared android:exported="false". */
class SmsGatewayActivity : Activity() {
    private lateinit var status: TextView
    private lateinit var gateway: Switch
    private var refreshing = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(32, 48, 32, 32)
        }
        layout.addView(TextView(this).apply {
            text = "短信网关\n默认关闭。发送和短信内容读取需要核对本机预览并完成每次系统认证，同时保持 Nexum 当前授权。"
            textSize = 20f
        })
        status = TextView(this)
        layout.addView(status)
        gateway = Switch(this).apply {
            text = "本机允许短信网关"
            setOnCheckedChangeListener { _, checked ->
                if (!refreshing) {
                    try { NativeSmsGateway.setEnabledFromLocalUi(this@SmsGatewayActivity, checked) }
                    catch (_: Exception) { status.text = "本机网关设置未保存。" }
                    refresh()
                }
            }
        }
        layout.addView(gateway)
        layout.addView(Button(this).apply {
            text = "请求 Android 短信与订阅权限"
            setOnClickListener {
                requestPermissions(arrayOf(Manifest.permission.READ_PHONE_STATE, Manifest.permission.SEND_SMS, Manifest.permission.READ_SMS, Manifest.permission.RECEIVE_SMS), 5601)
            }
        })
        layout.addView(Button(this).apply {
            text = "刷新探测状态"
            setOnClickListener { refresh() }
        })
        layout.addView(Button(this).apply {
            text = "查看本次待确认操作"
            setOnClickListener {
                val nonce = NativeSmsActions.pendingNonce()
                if (nonce == null) status.text = "当前没有待确认操作。"
                else startActivity(Intent(this@SmsGatewayActivity, NativeSmsConsentActivity::class.java).putExtra("nonce", nonce))
            }
        })
        setContentView(layout)
    }

    override fun onResume() { super.onResume(); refresh() }

    private fun refresh() {
        val result = NativeSmsGateway.inspect(this)
        val hardware = result.getJSONObject("hardware")
        val permission = result.getJSONObject("permissions")
        refreshing = true
        try {
            gateway.isChecked = result.getBoolean("gatewayEnabled")
            gateway.isEnabled = hardware.opt("messaging") == true || gateway.isChecked
        } finally { refreshing = false }
        status.text = "短信硬件：${hardware.opt("messaging")}\n网关：${result.getBoolean("gatewayEnabled")}\n" +
            "发送权限：${permission.getBoolean("send")}；读取权限：${permission.getBoolean("read")}\n" +
            "接收权限：${permission.getBoolean("receive")}；订阅权限：${permission.getBoolean("phoneState")}\n" +
            "订阅探测：${result.getJSONObject("subscriptions").getString("status")}\n" +
            "Android 短信权限还受安装方限制；开关与权限不代表已获发送或内容读取批准。"
    }
}
