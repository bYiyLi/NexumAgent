package com.nexum.mobile.companion

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.provider.Telephony
import android.telephony.SubscriptionManager
import android.telephony.TelephonyManager
import org.json.JSONArray
import org.json.JSONObject

/** Default-off gateway; each send/read operation requires a fresh device-local confirmation. */
internal object NativeSmsGateway {
    private const val PREFERENCES = "nexum-sms-gateway"
    private const val ENABLED = "enabled"

    fun enabled(context: Context): Boolean =
        context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).getBoolean(ENABLED, false)

    /** Called only by the non-exported, device-local settings Activity. */
    fun setEnabledFromLocalUi(context: Context, enabled: Boolean) {
        if (enabled && messaging(context) != true) {
            throw ProtocolFailure("MOBILE_CAPABILITY_UNAVAILABLE", "This Android device has no confirmed SMS messaging capability.", 409)
        }
        NativeSmsActions.gatewayChanged {
            if (!context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE).edit().putBoolean(ENABLED, enabled).commit()) {
                throw ProtocolFailure("MOBILE_COMPANION_FAILURE", "The local SMS gateway preference could not be saved.", 500)
            }
        }
    }

    private fun granted(context: Context, permission: String) =
        context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    @Suppress("DEPRECATION")
    private fun messaging(context: Context): Boolean? {
        val manager = context.packageManager
        if (Build.VERSION.SDK_INT >= 33) return manager.hasSystemFeature(PackageManager.FEATURE_TELEPHONY_MESSAGING)
        if (!manager.hasSystemFeature(PackageManager.FEATURE_TELEPHONY)) return false
        return try { context.getSystemService(TelephonyManager::class.java)?.isSmsCapable }
        catch (_: UnsupportedOperationException) { null }
        catch (_: SecurityException) { null }
    }

    private fun subscriptionFeature(context: Context): Boolean =
        context.packageManager.hasSystemFeature(if (Build.VERSION.SDK_INT >= 33)
            PackageManager.FEATURE_TELEPHONY_SUBSCRIPTION else PackageManager.FEATURE_TELEPHONY)

    /** Caller remains bound to the authenticated session through the real read commit. */
    fun handle(route: String, session: DeviceSession, input: JSONObject, guard: RequestGuard, operationId: String? = null): JSONObject? {
        if (route != "sms/capabilities") return NativeSmsActions.handle(route, session, input, guard, operationId)
        if (input.length() != 0) throw ProtocolFailure("MOBILE_INVALID_INPUT", "SMS capabilities accept an empty input object.")
        return CompanionRuntime.withActiveSession(session) {
            guard.assertPending()
            val result = inspect(CompanionRuntime.context)
            guard.assertPending()
            result
        }
    }

    fun inspect(context: Context): JSONObject {
        val supportsSubscriptions = subscriptionFeature(context)
        val phoneState = granted(context, Manifest.permission.READ_PHONE_STATE)
        val subscriptions = JSONObject().put("items", JSONArray()).put("defaultSmsSubscriptionId", JSONObject.NULL)
        when {
            !supportsSubscriptions -> subscriptions.put("status", "unsupported").put("reason", "subscription_feature_absent")
            !phoneState -> subscriptions.put("status", "permission_required").put("reason", "read_phone_state_permission_required")
            else -> {
                try {
                    val manager = context.getSystemService(SubscriptionManager::class.java)
                    if (manager == null) {
                        subscriptions.put("status", "unavailable").put("reason", "subscription_service_unavailable")
                    } else {
                        val list = manager.activeSubscriptionInfoList ?: emptyList()
                        // Do not read number, ICCID, IMSI, display name or carrier name.
                        if (list.size > 16 || list.any { it.subscriptionId < 0 || it.simSlotIndex < SubscriptionManager.INVALID_SIM_SLOT_INDEX } ||
                            list.map { it.subscriptionId }.distinct().size != list.size) {
                            subscriptions.put("status", "unavailable").put("reason", "subscription_service_unavailable")
                        } else {
                            val items = JSONArray()
                            list.forEach { items.put(JSONObject().put("id", it.subscriptionId).put("simSlot", if (it.simSlotIndex == SubscriptionManager.INVALID_SIM_SLOT_INDEX) JSONObject.NULL else it.simSlotIndex)) }
                            val defaultId = SubscriptionManager.getDefaultSmsSubscriptionId()
                            subscriptions.put("status", "available").put("items", items)
                                .put("defaultSmsSubscriptionId", if (list.any { it.subscriptionId == defaultId }) defaultId else JSONObject.NULL)
                        }
                    }
                } catch (_: SecurityException) {
                    subscriptions.put("status", "unavailable").put("reason", "subscription_permission_changed")
                } catch (_: UnsupportedOperationException) {
                    subscriptions.put("status", "unavailable").put("reason", "subscription_service_unavailable")
                } catch (_: RuntimeException) {
                    subscriptions.put("status", "unavailable").put("reason", "subscription_service_unavailable")
                }
            }
        }
        return JSONObject().put("schemaVersion", 1).put("source", "android-native")
            .put("observedAt", System.currentTimeMillis()).put("gatewayEnabled", enabled(context))
            .put("hardware", JSONObject().put("messaging", messaging(context) ?: JSONObject.NULL)
                .put("subscriptions", supportsSubscriptions)
                .put("detection", if (Build.VERSION.SDK_INT >= 33) "android-feature" else "legacy-telephony-manager"))
            .put("permissions", JSONObject().put("send", granted(context, Manifest.permission.SEND_SMS))
                .put("read", granted(context, Manifest.permission.READ_SMS)).put("receive", granted(context, Manifest.permission.RECEIVE_SMS))
                .put("phoneState", phoneState))
            .put("subscriptions", subscriptions).put("confirmation", NativeSmsActions.confirmationCapabilities(context))
    }

    fun closeSession(sessionId: String) = NativeSmsActions.closeSession(sessionId)
    fun automationProtectionState() = NativeSmsActions.protectionState()
    fun assertAutomationAllowed() = NativeSmsActions.assertAutomationAllowed()
    fun installAutomationProtection() = NativeSmsActions.installAutomationProtection()

    /** Count only the system-delivered parts. Never decode, retain or log any PDU content. */
    fun recordReceivedMetadata(context: Context, intent: Intent) {
        if (intent.action != Telephony.Sms.Intents.SMS_RECEIVED_ACTION || !enabled(context) ||
            !granted(context, Manifest.permission.RECEIVE_SMS) || messaging(context) != true) return
        @Suppress("DEPRECATION")
        val parts = intent.extras?.get("pdus") as? Array<*> ?: return
        if (parts.isEmpty()) return
        CompanionRuntime.event("sms.received", JSONObject().put("partCount", parts.size))
    }
}

/** Root declares the protected system action and requires sender BROADCAST_SMS permission. */
class NativeSmsReceivedReceiver : android.content.BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        try { NativeSmsGateway.recordReceivedMetadata(context, intent) }
        catch (_: RuntimeException) { /* Permission changes or journal failure never expose message content. */ }
    }
}
