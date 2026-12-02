package com.nexum.mobile.companion

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.BatteryManager
import android.os.Build
import org.json.JSONObject

internal class DeviceSystemEvents(private val context: Context) {
    private var previousBattery = -1
    private val receiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val type = when (intent.action) {
                Intent.ACTION_BATTERY_LOW -> "battery.low"
                Intent.ACTION_BATTERY_OKAY -> "battery.okay"
                Intent.ACTION_POWER_CONNECTED -> "power.connected"
                Intent.ACTION_POWER_DISCONNECTED -> "power.disconnected"
                Intent.ACTION_USER_PRESENT -> "user.present"
                Intent.ACTION_BATTERY_CHANGED -> "battery.levelChanged"
                else -> return
            }
            val payload = JSONObject()
            if (intent.action == Intent.ACTION_BATTERY_CHANGED) {
                val level = intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
                val scale = intent.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
                val percentage = if (level >= 0 && scale > 0) level * 100 / scale else -1
                if (percentage == previousBattery) return
                previousBattery = percentage
                payload.put("level", percentage).put("plugged", intent.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0))
            }
            CompanionRuntime.event(type, payload)
        }
    }

    fun start() {
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_BATTERY_CHANGED)
            addAction(Intent.ACTION_BATTERY_LOW)
            addAction(Intent.ACTION_BATTERY_OKAY)
            addAction(Intent.ACTION_POWER_CONNECTED)
            addAction(Intent.ACTION_POWER_DISCONNECTED)
            addAction(Intent.ACTION_USER_PRESENT)
        }
        if (Build.VERSION.SDK_INT >= 33) context.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
        else context.registerReceiver(receiver, filter)
        val connectivity = context.getSystemService(ConnectivityManager::class.java)
        connectivity.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                CompanionRuntime.event("network.connected", JSONObject())
            }
            override fun onLost(network: Network) {
                CompanionRuntime.event("network.disconnected", JSONObject())
            }
            override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
                val type = when {
                    capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
                    capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
                    capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
                    else -> "other"
                }
                CompanionRuntime.event("network.typeChanged", JSONObject().put("transport", type))
            }
        })
    }
}
