package com.nexum.mobile.companion

import android.Manifest
import android.app.Activity
import android.app.ActivityManager
import android.app.AlarmManager
import android.app.Application
import android.app.LocaleManager
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.pm.PackageManager
import android.content.res.Resources
import android.location.LocationManager
import android.net.ConnectivityManager
import android.net.InetAddresses
import android.net.ProxyInfo
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.telephony.TelephonyManager
import android.telephony.euicc.EuiccManager
import org.json.JSONArray
import org.json.JSONObject
import java.lang.ref.WeakReference
import java.util.Collections
import java.util.IdentityHashMap
import java.util.Locale
import java.util.TimeZone

/** Public Android API boundary. No subscription identity, coordinates, APN contents or PAC URL. */
internal object NativeSystemControls {
    private const val SET_TIME_ZONE = "android.permission.SET_TIME_ZONE"
    private const val WRITE_APN_SETTINGS = "android.permission.WRITE_APN_SETTINGS"
    private const val WRITE_EMBEDDED_SUBSCRIPTIONS = "android.permission.WRITE_EMBEDDED_SUBSCRIPTIONS"
    private val resumed = Collections.newSetFromMap(IdentityHashMap<Activity, Boolean>())
    private var trackingStarted = false
    private var kioskOwner: OwnedKiosk? = null

    private data class OwnedKiosk(
        val sessionId: String, val activity: WeakReference<Activity>, val taskId: Int, var startConfirmed: Boolean = false
    )
    private data class Management(
        val manager: DevicePolicyManager?, val deviceOwner: Boolean?, val profileOwner: Boolean?,
        val admins: List<ComponentName>?
    ) { val ownAdmin: Boolean? get() = admins?.isNotEmpty() }
    private data class Foreground(val visible: Boolean?, val activity: Activity?)
    private data class ProxyState(
        val kind: String, val host: String? = null, val port: Int? = null,
        val pacConfigured: Boolean? = null, val exclusions: List<String>? = null
    )
    private data class Snapshot(val json: JSONObject, val timezoneId: String?, val proxy: ProxyState, val kioskMode: String)

    fun start(application: Application) {
        check(Looper.myLooper() == CompanionRuntime.main.looper)
        if (trackingStarted) return
        application.registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
            override fun onActivityResumed(activity: Activity) { resumed.add(activity) }
            override fun onActivityPaused(activity: Activity) { resumed.remove(activity) }
            override fun onActivityDestroyed(activity: Activity) { resumed.remove(activity) }
            override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {}
            override fun onActivityStarted(activity: Activity) {}
            override fun onActivityStopped(activity: Activity) {}
            override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}
        })
        trackingStarted = true
    }

    fun status(session: DeviceSession, guard: RequestGuard): JSONObject =
        CompanionRuntime.onMain(guard.remainingMs(), "no_effect", guard) {
            CompanionRuntime.withActiveSession(session) {
                val state = snapshot(session.id).json
                guard.assertPending()
                CompanionRuntime.assertActive(session)
                state
            }
        }

    fun handle(route: String, session: DeviceSession, input: JSONObject, guard: RequestGuard): JSONObject? {
        if (route !in setOf("system/status", "system/timezone/set", "system/proxy/connect",
                "system/proxy/disconnect", "system/kiosk/enable", "system/kiosk/disable")) return null
        return CompanionRuntime.onMain(guard.remainingMs(), if (route == "system/status") "no_effect" else "unknown", guard) {
            CompanionRuntime.withActiveSession(session) {
                guard.assertPending()
                when (route) {
                    "system/status" -> {
                        keys(input, emptySet())
                        val state = snapshot(session.id).json
                        guard.assertPending()
                        CompanionRuntime.assertActive(session)
                        state
                    }
                    "system/timezone/set" -> setTimezone(session, input, guard)
                    "system/proxy/connect" -> connectProxy(session, input, guard)
                    "system/proxy/disconnect" -> disconnectProxy(session, input, guard)
                    "system/kiosk/enable" -> enableKiosk(session, input, guard)
                    else -> {
                        keys(input, emptySet())
                        stopOwnedKiosk(session.id, session, guard)
                    }
                }
            }
        }
    }

    private fun snapshot(owner: String, extraWarnings: List<String> = emptyList()): Snapshot {
        check(Looper.myLooper() == CompanionRuntime.main.looper)
        val warnings = linkedSetOf<String>().apply { addAll(extraWarnings) }
        val context = CompanionRuntime.context
        val management = management(warnings)
        val foreground = foreground(warnings)
        val mode = kioskMode(warnings)
        val allowed = probe(warnings, "lock_task_policy_unavailable") {
            requireNotNull(management.manager).isLockTaskPermitted(context.packageName)
        }
        val timezoneId = probe(warnings, "timezone_unavailable") {
            TimeZone.getDefault().id.takeIf { validTimezone(it) }
                ?: throw IllegalStateException()
        }
        val automatic = automaticTimezone(warnings)
        val proxy = proxy(warnings)
        val locationHardware = feature(PackageManager.FEATURE_LOCATION, warnings, "location_feature_unavailable")
        val locationEnabled = if (locationHardware == false) null else probe(warnings, "location_state_unavailable") {
            requireNotNull(context.getSystemService(LocationManager::class.java)).isLocationEnabled
        }
        val telephony = feature(PackageManager.FEATURE_TELEPHONY, warnings, "telephony_feature_unavailable")
        val carrier = if (telephony != true) null else probe(warnings, "carrier_privileges_unavailable") {
            requireNotNull(context.getSystemService(TelephonyManager::class.java)).hasCarrierPrivileges()
        }
        val esim = feature(PackageManager.FEATURE_TELEPHONY_EUICC, warnings, "esim_feature_unavailable")
        val esimEnabled = if (esim != true) null else probe(warnings, "esim_state_unavailable") {
            requireNotNull(context.getSystemService(EuiccManager::class.java)).isEnabled
        }
        val json = JSONObject().put("observedAt", System.currentTimeMillis())
            .put("language", language(warnings))
            .put("timezone", JSONObject().put("id", nullable(timezoneId)).put("automatic", nullable(automatic))
                .put("write", timezoneCapability(management, automatic)))
            .put("proxy", JSONObject().put("kind", proxy.kind).put("host", nullable(proxy.host))
                .put("port", nullable(proxy.port)).put("pacConfigured", nullable(proxy.pacConfigured))
                .put("exclusionCount", nullable(proxy.exclusions?.size)).put("write", proxyCapability(management)))
            .put("location", JSONObject().put("hardware", nullable(locationHardware)).put("enabled", nullable(locationEnabled))
                .put("coarseGranted", granted(Manifest.permission.ACCESS_COARSE_LOCATION))
                .put("fineGranted", granted(Manifest.permission.ACCESS_FINE_LOCATION))
                .put("write", capability("unsupported", "location_override_public_api_unavailable")))
            .put("telephony", JSONObject().put("hardware", nullable(telephony)).put("carrierPrivileges", nullable(carrier))
                .put("esimHardware", nullable(esim)).put("esimEnabled", nullable(esimEnabled))
                .put("writeEmbeddedSubscriptionsGranted", granted(WRITE_EMBEDDED_SUBSCRIPTIONS))
                .put("writeApnSettingsGranted", granted(WRITE_APN_SETTINGS)))
            .put("management", JSONObject().put("deviceOwner", nullable(management.deviceOwner))
                .put("profileOwner", nullable(management.profileOwner)).put("ownAdmin", nullable(management.ownAdmin)))
            .put("kiosk", JSONObject().put("mode", mode).put("allowlisted", nullable(allowed))
                .put("foreground", nullable(foreground.visible)).put("sessionOwned", kioskOwner?.sessionId == owner)
                .put("write", kioskCapability(owner, mode, allowed, foreground, warnings)))
            .put("controls", JSONObject()
                .put("overlayPermission", nullable(probe(warnings, "overlay_permission_unavailable") { Settings.canDrawOverlays(context) }))
                .put("interactive", nullable(probe(warnings, "interactive_state_unavailable") {
                    requireNotNull(context.getSystemService(PowerManager::class.java)).isInteractive
                })).put("keepAwakeMaximumMs", 600_000))
        json.put("coverage", JSONObject().put("complete", warnings.isEmpty()).put("warnings", JSONArray(warnings.toList())))
        return Snapshot(json, timezoneId, proxy, mode)
    }

    private fun language(warnings: MutableSet<String>): JSONObject {
        var source = "android-system-resources"
        var locales = if (Build.VERSION.SDK_INT >= 33) probe(warnings, "system_locale_manager_unavailable") {
            requireNotNull(CompanionRuntime.context.getSystemService(LocaleManager::class.java)).systemLocales
        } else null
        if (locales != null) source = "android-locale-manager"
        else locales = probe(warnings, "system_locales_unavailable") { Resources.getSystem().configuration.locales }
        val tags = mutableListOf<String>()
        if (locales != null) {
            if (locales.size() > 32) warnings.add("system_locales_truncated")
            for (index in 0 until locales.size().coerceAtMost(32)) {
                val tag = locales[index]?.toLanguageTag()
                if (tag != null && tag.length <= 128 && tag.matches(Regex("[A-Za-z0-9-]+"))) tags.add(tag)
                else warnings.add("system_locale_tag_unavailable")
            }
            if (tags.isEmpty()) warnings.add("system_locales_empty")
        }
        return JSONObject().put("tags", JSONArray(tags)).put("source", source)
            .put("write", capability("unsupported", "global_locale_write_public_api_unavailable"))
    }

    private fun management(warnings: MutableSet<String>): Management {
        val context = CompanionRuntime.context
        val manager = probe(warnings, "device_policy_service_unavailable") {
            requireNotNull(context.getSystemService(DevicePolicyManager::class.java))
        }
        if (manager == null) return Management(null, null, null, null)
        val deviceOwner = probe(warnings, "device_owner_state_unavailable") { manager.isDeviceOwnerApp(context.packageName) }
        val profileOwner = probe(warnings, "profile_owner_state_unavailable") { manager.isProfileOwnerApp(context.packageName) }
        val admins = probe(warnings, "own_admin_state_unavailable") {
            (manager.activeAdmins ?: emptyList()).filter { it.packageName == context.packageName && manager.isAdminActive(it) }
        }
        return Management(manager, deviceOwner, profileOwner, admins)
    }

    private fun foreground(warnings: MutableSet<String>): Foreground {
        if (!trackingStarted) {
            warnings.add("activity_tracker_not_started")
            return Foreground(null, null)
        }
        return try {
            val focused = resumed.filter { !it.isDestroyed && !it.isFinishing && it.hasWindowFocus() }
            when (focused.size) {
                0 -> Foreground(false, null)
                1 -> Foreground(true, focused.single())
                else -> { warnings.add("foreground_activity_ambiguous"); Foreground(null, null) }
            }
        } catch (_: Exception) { warnings.add("foreground_activity_unavailable"); Foreground(null, null) }
    }

    private fun kioskMode(warnings: MutableSet<String>): String = probe(warnings, "lock_task_state_unavailable") {
        when (requireNotNull(CompanionRuntime.context.getSystemService(ActivityManager::class.java)).lockTaskModeState) {
            ActivityManager.LOCK_TASK_MODE_NONE -> "none"
            ActivityManager.LOCK_TASK_MODE_LOCKED -> "locked"
            ActivityManager.LOCK_TASK_MODE_PINNED -> "pinned"
            else -> { warnings.add("lock_task_state_unrecognized"); "unknown" }
        }
    } ?: "unknown"

    private fun automaticTimezone(warnings: MutableSet<String>): Boolean? = probe(warnings, "automatic_timezone_unavailable") {
        when (Settings.Global.getInt(CompanionRuntime.context.contentResolver, Settings.Global.AUTO_TIME_ZONE)) {
            0 -> false
            1 -> true
            else -> throw IllegalStateException()
        }
    }

    private fun timezoneCapability(management: Management, automatic: Boolean?): JSONObject {
        val privileged = granted(SET_TIME_ZONE)
        // An ordinary APK cannot gain this operation merely by disabling automatic timezone.
        if (!privileged) {
            when {
                management.deviceOwner == null -> return capability("degraded", "device_owner_state_unavailable")
                management.deviceOwner != true -> return capability("permission_required", "set_time_zone_or_device_owner_required")
                    .put("requiredPermissions", JSONArray(listOf(SET_TIME_ZONE)))
                management.admins == null -> return capability("degraded", "own_admin_state_unavailable")
                management.admins.size != 1 -> return capability("configuration_required", "unique_own_admin_required")
            }
        }
        return when {
            automatic == null -> capability("degraded", "automatic_timezone_unavailable")
            automatic -> capability("configuration_required", "automatic_timezone_must_be_disabled")
            privileged -> capability("available", "set_time_zone_granted", "automatic_timezone_disabled")
            else -> capability("available", "existing_device_owner", "unique_own_admin", "automatic_timezone_disabled")
        }
    }

    private fun proxyCapability(management: Management): JSONObject = when {
        management.deviceOwner == null -> capability("degraded", "device_owner_state_unavailable")
        management.deviceOwner != true -> capability("permission_required", "existing_device_owner_required")
            .put("requiredPermissions", JSONArray(listOf("android.device_owner")))
        management.admins == null -> capability("degraded", "own_admin_state_unavailable")
        management.admins?.size != 1 -> capability("configuration_required", "unique_own_admin_required")
        else -> capability("available", "existing_device_owner", "unique_own_admin", "recommended_proxy_only")
    }

    private fun kioskCapability(
        owner: String, mode: String, allowed: Boolean?, foreground: Foreground, warnings: MutableSet<String>
    ): JSONObject {
        val owned = kioskOwner
        val identityUnavailable = mode == "locked" && owned != null && owned.sessionId == owner &&
            ownedFocusedActivity(owned, warnings) == null
        if (identityUnavailable) warnings.add("owned_lock_task_identity_unavailable")
        return when {
            owned != null && owned.sessionId != owner -> capability("configuration_required", "another_session_owns_lock_task")
            mode == "pinned" -> capability("configuration_required", "screen_pinning_active")
            mode == "unknown" -> capability("degraded", "lock_task_state_unavailable")
            mode == "locked" && owned == null -> capability("configuration_required", "foreign_lock_task_active")
            identityUnavailable -> capability("degraded", "owned_lock_task_identity_unavailable")
            owned != null && mode == "none" -> capability("configuration_required", "owned_lock_task_cleanup_required")
            allowed == null -> capability("degraded", "lock_task_policy_unavailable")
            !allowed -> capability("permission_required", "existing_lock_task_allowlist_required")
                .put("requiredPermissions", JSONArray(listOf("android.lock_task_allowlist")))
            foreground.visible == null -> capability("degraded", "foreground_activity_unavailable")
            !foreground.visible -> capability("configuration_required", "own_focused_activity_required")
            else -> capability("available", "own_focused_activity", "existing_lock_task_allowlist", "session_scoped_activity_ownership")
        }
    }

    private fun proxy(warnings: MutableSet<String>): ProxyState {
        return try {
            val manager = requireNotNull(CompanionRuntime.context.getSystemService(ConnectivityManager::class.java))
            val value = manager.defaultProxy ?: return ProxyState("none", pacConfigured = false, exclusions = emptyList())
            val pac = value.pacFileUrl
            if (pac != null && pac != Uri.EMPTY) return ProxyState("pac", pacConfigured = true)
            val host = value.host
            val port = value.port
            if (host == null || !validHost(host) || port !in 1..65535) {
                warnings.add("effective_proxy_shape_unavailable")
                return ProxyState("unknown", pacConfigured = false)
            }
            val exclusions = value.exclusionList?.toList() ?: emptyList()
            if (exclusions.size > 1024 || exclusions.any { it.length > 253 }) {
                warnings.add("effective_proxy_exclusions_unavailable")
                return ProxyState("direct", host, port, false)
            }
            ProxyState("direct", host, port, false, exclusions)
        } catch (_: Exception) { warnings.add("effective_proxy_unavailable"); ProxyState("unknown") }
    }

    private fun setTimezone(session: DeviceSession, input: JSONObject, guard: RequestGuard): JSONObject {
        keys(input, setOf("id"))
        val id = string(input, "id")
        if (!validTimezone(id)) invalid("Timezone must be an exact Android-supported Olson identifier.")
        val policy = management(linkedSetOf())
        requireAvailable(timezoneCapability(policy, automaticTimezone(linkedSetOf())))
        val privileged = granted(SET_TIME_ZONE)
        val alarm = if (privileged) CompanionRuntime.context.getSystemService(AlarmManager::class.java) else null
        if (privileged && alarm == null) unavailable("The Android alarm service is unavailable.")
        return perform(session, guard, preflight = {
            requireAvailable(timezoneCapability(management(linkedSetOf()), automaticTimezone(linkedSetOf())))
        }, action = {
            if (privileged) { requireNotNull(alarm).setTimeZone(id); true }
            else requireNotNull(policy.manager).setTimeZone(requireNotNull(policy.admins?.singleOrNull()), id)
        }, verified = { it.timezoneId == id })
    }

    private fun connectProxy(session: DeviceSession, input: JSONObject, guard: RequestGuard): JSONObject {
        keys(input, setOf("host", "port", "exclusions"))
        val host = string(input, "host")
        val portValue = input.opt("port")
        if (!validHost(host) || portValue !is Int || portValue !in 1..65535) invalid("Direct HTTP proxy host or port is invalid.")
        val values = input.opt("exclusions")
        if (values !is JSONArray || values.length() > 64) invalid("Proxy exclusions must be a bounded string array.")
        val exclusions = (0 until values.length()).map {
            val value = values.opt(it)
            if (value !is String || !validExclusion(value)) invalid("A proxy exclusion is invalid.")
            value.lowercase(Locale.ROOT)
        }
        if (exclusions.distinct().size != exclusions.size) invalid("Proxy exclusions must be unique.")
        val value = try { ProxyInfo.buildDirectProxy(host, portValue, exclusions).also {
            if (!it.isValid) invalid("The direct HTTP proxy configuration is invalid.")
        } }
        catch (_: Exception) { invalid("The direct HTTP proxy configuration is invalid.") }
        val policy = management(linkedSetOf())
        requireAvailable(proxyCapability(policy))
        return perform(session, guard, preflight = { requireAvailable(proxyCapability(management(linkedSetOf()))) }, action = {
            requireNotNull(policy.manager).setRecommendedGlobalProxy(requireNotNull(policy.admins?.singleOrNull()), value)
            true
        }, verified = {
            it.proxy.kind == "direct" && it.proxy.host.equals(host, ignoreCase = true) && it.proxy.port == portValue &&
                it.proxy.exclusions?.map { rule -> rule.lowercase(Locale.ROOT) }?.sorted() == exclusions.sorted()
        }, unverifiedWarning = "recommended_proxy_effective_state_unconfirmed")
    }

    private fun disconnectProxy(session: DeviceSession, input: JSONObject, guard: RequestGuard): JSONObject {
        keys(input, emptySet())
        val policy = management(linkedSetOf())
        requireAvailable(proxyCapability(policy))
        return perform(session, guard, preflight = { requireAvailable(proxyCapability(management(linkedSetOf()))) }, action = {
            requireNotNull(policy.manager).setRecommendedGlobalProxy(requireNotNull(policy.admins?.singleOrNull()), null)
            true
        }, verified = { it.proxy.kind == "none" }, unverifiedWarning = "proxy_recommendation_cleared_effective_state_unconfirmed")
    }

    private fun enableKiosk(session: DeviceSession, input: JSONObject, guard: RequestGuard): JSONObject {
        keys(input, emptySet())
        val warnings = linkedSetOf<String>()
        val mode = kioskMode(warnings)
        val existing = kioskOwner
        if (existing != null) {
            if (existing.sessionId != session.id) throw ProtocolFailure("MOBILE_DEVICE_BUSY", "Another session owns the Nexum lock task.", 409)
            if (mode == "locked" && ownedFocusedActivity(existing, warnings) != null) {
                return receipt(false, true, snapshot(session.id))
            }
            unavailable("The previous Nexum lock task must be explicitly cleaned up before another start.")
        }
        val policy = management(warnings)
        val currentForeground = foreground(warnings)
        val allowed = probe(warnings, "lock_task_policy_unavailable") {
            requireNotNull(policy.manager).isLockTaskPermitted(CompanionRuntime.context.packageName)
        }
        requireAvailable(kioskCapability(session.id, mode, allowed, currentForeground, warnings))
        val activity = currentForeground.activity ?: unavailable("The Nexum Activity is not currently focused.")
        val taskId = activity.taskId
        return perform(session, guard, preflight = {
            val currentWarnings = linkedSetOf<String>()
            if (kioskOwner != null || kioskMode(currentWarnings) != "none" ||
                foreground(currentWarnings).activity !== activity || activity.taskId != taskId ||
                policy.manager?.isLockTaskPermitted(CompanionRuntime.context.packageName) != true) {
                unavailable("The lock-task start conditions changed before dispatch.")
            }
        }, action = {
            // Retain identity before dispatch so cancellation or a partial start still has an owner.
            kioskOwner = OwnedKiosk(session.id, WeakReference(activity), taskId)
            activity.startLockTask()
            true
        }, verified = {
            val owned = kioskOwner
            val confirmed = it.kioskMode == "locked" && owned != null && owned.sessionId == session.id &&
                ownedFocusedActivity(owned, linkedSetOf()) === activity
            if (confirmed) owned?.startConfirmed = true
            confirmed
        }, unverifiedWarning = "lock_task_start_unconfirmed")
    }

    private fun ownedFocusedActivity(owned: OwnedKiosk, warnings: MutableSet<String>): Activity? {
        val activity = owned.activity.get() ?: return null
        if (activity.isDestroyed || activity.isFinishing || activity.taskId != owned.taskId) return null
        if (foreground(warnings).activity !== activity) return null
        // Only inspect this package's tasks. Never obtain or stop a foreign task.
        val ownTask = probe(warnings, "owned_lock_task_identity_unavailable") {
            requireNotNull(CompanionRuntime.context.getSystemService(ActivityManager::class.java))
                .appTasks.map { it.taskInfo }.singleOrNull { it.taskId == owned.taskId }
                ?.takeIf { it.topActivity == activity.componentName && it.baseActivity?.packageName == CompanionRuntime.context.packageName }
                ?: throw IllegalStateException()
        }
        return if (ownTask != null) activity else null
    }

    private fun stopOwnedKiosk(owner: String, session: DeviceSession?, guard: RequestGuard?): JSONObject {
        check(Looper.myLooper() == CompanionRuntime.main.looper)
        val owned = kioskOwner
        guard?.assertPending()
        if (session != null) CompanionRuntime.assertActive(session)
        if (owned == null || owned.sessionId != owner) {
            if (session == null) return receipt(false, true, snapshot(owner))
            if (owned != null) throw ProtocolFailure("MOBILE_DEVICE_BUSY", "Another session owns the Nexum lock task.", 409)
            val state = snapshot(owner)
            if (state.kioskMode != "none") unavailable("Nexum does not own the current Android lock task.")
            guard?.assertPending()
            CompanionRuntime.assertActive(session)
            return receipt(false, true, state)
        }
        val warnings = linkedSetOf<String>()
        val mode = kioskMode(warnings)
        if (mode == "none" && owned.startConfirmed) {
            // A previously observed lock has ended. Release bookkeeping without touching any Activity.
            guard?.assertPending()
            if (session != null) CompanionRuntime.assertActive(session)
            kioskOwner = null
            return receipt(false, true, snapshot(owner))
        }
        // A changed or ambiguous global mode cannot authorize stopping another lock task.
        if (mode == "pinned" || mode == "unknown") cleanupUnknown()
        val activity = ownedFocusedActivity(owned, warnings) ?: cleanupUnknown()
        guard?.assertPending()
        if (session != null) CompanionRuntime.assertActive(session)
        var dispatched = false
        try {
            if (kioskOwner !== owned || activity.taskId != owned.taskId || foreground(warnings).activity !== activity ||
                kioskMode(warnings) !in setOf("none", "locked")) cleanupUnknown()
            guard?.assertPending()
            if (session != null) CompanionRuntime.assertActive(session)
            dispatched = true
            activity.stopLockTask()
            guard?.assertPending()
            if (session != null) CompanionRuntime.assertActive(session)
            val state = snapshot(owner)
            if (state.kioskMode != "none") cleanupUnknown()
            kioskOwner = null
            return receipt(true, true, snapshot(owner))
        } catch (error: Exception) {
            if (!dispatched) throw error
            cleanupUnknown()
        }
    }

    /** Only the explicitly session-owned kiosk is reverted; global timezone/proxy changes persist. */
    fun closeSession(owner: String): JSONObject {
        val cleanup = { stopOwnedKiosk(owner, null, null) }
        return if (Looper.myLooper() == CompanionRuntime.main.looper) cleanup()
        else CompanionRuntime.onMain(5_000, "unknown") { cleanup() }
    }

    private fun perform(
        session: DeviceSession, guard: RequestGuard, preflight: () -> Unit,
        action: () -> Boolean, verified: (Snapshot) -> Boolean, unverifiedWarning: String = "system_write_effect_unconfirmed"
    ): JSONObject {
        preflight()
        guard.assertPending()
        CompanionRuntime.assertActive(session)
        var performed: Boolean? = null
        try {
            val didPerform = action()
            performed = didPerform
            guard.assertPending()
            CompanionRuntime.assertActive(session)
            var state = snapshot(session.id)
            val confirmed = verified(state)
            if (didPerform && !confirmed) state = snapshot(session.id, listOf(unverifiedWarning))
            return receipt(didPerform, confirmed, state)
        } catch (error: Exception) {
            // An explicitly refused Android API reports no side effect. Otherwise dispatch is uncertain.
            if (performed == false && error is ProtocolFailure) throw error
            throw ProtocolFailure("MOBILE_ACTION_EFFECT_UNKNOWN", "Android system state must be observed before another write.", 409, "unknown")
        }
    }

    private fun receipt(performed: Boolean, verified: Boolean, state: Snapshot): JSONObject = JSONObject()
        .put("performed", performed).put("verified", verified)
        .put("effect", if (!performed) "no_effect" else if (verified) "confirmed" else "unknown").put("state", state.json)

    private fun feature(name: String, warnings: MutableSet<String>, warning: String): Boolean? =
        probe(warnings, warning) { CompanionRuntime.context.packageManager.hasSystemFeature(name) }

    private fun granted(permission: String): Boolean =
        CompanionRuntime.context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    private fun <T> probe(warnings: MutableSet<String>, warning: String, read: () -> T): T? = try { read() }
        catch (_: Exception) { warnings.add(warning); null }

    private fun capability(status: String, vararg basis: String): JSONObject = JSONObject()
        .put("status", status).put("basis", JSONArray(basis.toList()))

    private fun requireAvailable(capability: JSONObject) {
        if (capability.getString("status") == "available") return
        val basis = capability.getJSONArray("basis")
        val reasons = (0 until basis.length()).map { basis.getString(it) }
            .filter { it.matches(Regex("[a-z][a-z0-9_]{0,95}")) }.take(16).joinToString(", ")
        if (capability.getString("status") == "permission_required") {
            throw ProtocolFailure("MOBILE_PERMISSION_REQUIRED", "Android system permission is required: $reasons.", 403)
        }
        unavailable("Android system control is unavailable: $reasons.")
    }

    private fun keys(input: JSONObject, expected: Set<String>) {
        if (input.keys().asSequence().toSet() != expected) invalid("The Android system request has missing or unsupported fields.")
    }

    private fun string(input: JSONObject, key: String): String = input.opt(key) as? String
        ?: invalid("The Android system request requires a string value.")

    private fun validTimezone(id: String): Boolean = id.length in 1..128 && TimeZone.getAvailableIDs().contains(id)

    private fun validHost(host: String): Boolean {
        if (host.length !in 1..253 || host.any { it.code <= 32 || it.code >= 127 || it in "@/?#\\,%" }) return false
        if (InetAddresses.isNumericAddress(host)) return true
        val labels = host.removeSuffix(".").split('.')
        return labels.all { it.length in 1..63 && it.matches(Regex("[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?")) }
    }

    private fun validExclusion(value: String): Boolean = value.length in 1..253 &&
        validHost(if (value.startsWith("*.")) value.substring(2) else value) && !value.contains(':')

    private fun nullable(value: Any?): Any = value ?: JSONObject.NULL
    private fun invalid(message: String): Nothing = throw ProtocolFailure("MOBILE_INVALID_INPUT", message)
    private fun unavailable(message: String): Nothing = throw ProtocolFailure("MOBILE_CAPABILITY_UNAVAILABLE", message, 409)
    private fun cleanupUnknown(): Nothing = throw ProtocolFailure("MOBILE_ACTION_EFFECT_UNKNOWN",
        "The session-owned Nexum lock-task cleanup could not be confirmed.", 409, "unknown")
}
