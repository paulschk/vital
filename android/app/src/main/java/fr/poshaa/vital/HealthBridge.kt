package fr.poshaa.vital

import android.content.Intent
import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.health.connect.client.HealthConnectClient
import androidx.health.connect.client.permission.HealthPermission
import androidx.health.connect.client.records.ActiveCaloriesBurnedRecord
import androidx.health.connect.client.records.NutritionRecord
import androidx.health.connect.client.records.SleepSessionRecord
import androidx.health.connect.client.records.StepsRecord
import androidx.health.connect.client.records.WeightRecord
import androidx.health.connect.client.records.metadata.Metadata
import androidx.health.connect.client.request.AggregateRequest
import androidx.health.connect.client.time.TimeRangeFilter
import androidx.health.connect.client.units.Energy
import androidx.health.connect.client.units.Mass
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZoneOffset
import java.util.concurrent.Executors

/**
 * Pont Santé Connect.
 *
 * Santé Connect est un magasin de données **local à l'appareil** : le pont ne
 * fait aucun appel réseau et n'envoie rien nulle part. Il lit l'activité que
 * d'autres applications y ont déposée (Google Fit, Samsung Health, podomètre du
 * téléphone) et y écrit ce que Vital mesure lui-même — poids, nuits, repas.
 *
 * Les appels du SDK sont des fonctions suspendues : ils s'exécutent sur un fil
 * de fond, jamais sur le fil principal, et le résultat revient dans la page via
 * `window.VitalHealthCB(tag, json)`.
 */
class HealthBridge(private val act: MainActivity, private val web: WebView) {

    private val io = Executors.newSingleThreadExecutor()

    /** Ce que l'application lit. */
    private val readPerms = setOf(
        HealthPermission.getReadPermission(StepsRecord::class),
        HealthPermission.getReadPermission(ActiveCaloriesBurnedRecord::class),
    )

    /** Ce que l'application écrit. */
    private val writePerms = setOf(
        HealthPermission.getWritePermission(WeightRecord::class),
        HealthPermission.getWritePermission(SleepSessionRecord::class),
        HealthPermission.getWritePermission(NutritionRecord::class),
    )

    private var pendingPermTag: String? = null

    private fun client(): HealthConnectClient? =
        if (HealthConnectClient.getSdkStatus(act) == HealthConnectClient.SDK_AVAILABLE) {
            runCatching { HealthConnectClient.getOrCreate(act) }.getOrNull()
        } else null

    private fun post(tag: String, json: String) {
        Handler(Looper.getMainLooper()).post {
            // Le JSON voyage comme littéral : jamais concaténé tel quel dans du
            // code évalué.
            web.evaluateJavascript(
                "window.VitalHealthCB && window.VitalHealthCB(" +
                    JSONObject.quote(tag) + "," + JSONObject.quote(json) + ")",
                null,
            )
        }
    }

    private fun err(e: Throwable) = JSONObject()
        .put("ok", false)
        .put("error", e.javaClass.simpleName)
        .put("detail", e.message ?: "")
        .toString()

    private fun granted(c: HealthConnectClient): Set<String> =
        runCatching { runBlocking { c.permissionController.getGrantedPermissions() } }
            .getOrDefault(emptySet())

    private fun offset(t: Instant): ZoneOffset =
        ZoneId.systemDefault().rules.getOffset(t)

    /** Marge autour de la fenêtre lue : une montre peut dater un pas d'hier tard. */
    private fun windowStart(days: Int): Instant =
        LocalDate.now(ZoneId.systemDefault()).minusDays((days - 1).toLong())
            .atStartOfDay(ZoneId.systemDefault()).toInstant()

    // ─────────────────────────── état ───────────────────────────

    /**
     * Permissions `health.*` que le système reconnaît à ce paquet. Si la liste
     * est vide alors que le manifeste les déclare, Android les a retirées : sans
     * le composant de justification `VIEW_PERMISSION_USAGE`, c'est ce qu'il fait,
     * en silence.
     */
    private fun declaredHealthPermissions(): List<String> = try {
        val info = act.packageManager.getPackageInfo(
            act.packageName, PackageManager.GET_PERMISSIONS)
        (info.requestedPermissions ?: emptyArray())
            .filter { it.startsWith("android.permission.health.") }
    } catch (e: Exception) {
        emptyList()
    }

    /** Le composant de justification est-il résolvable ? */
    private fun hasRationaleComponent(): Boolean = try {
        val probe = Intent("android.intent.action.VIEW_PERMISSION_USAGE")
            .addCategory("android.intent.category.HEALTH_PERMISSIONS")
            .setPackage(act.packageName)
        act.packageManager.queryIntentActivities(probe, 0)
            .any { it.activityInfo.packageName == act.packageName }
    } catch (e: Exception) {
        false
    }

    @JavascriptInterface
    fun status(): String {
        val c = client()
        val g = if (c != null) granted(c) else emptySet()
        return JSONObject()
            .put("declared", JSONArray(declaredHealthPermissions()))
            .put("rationale", hasRationaleComponent())
            .put("sdk", HealthConnectClient.getSdkStatus(act))
            .put("available", c != null)
            .put("needed", JSONArray(allPermissions().toList()))
            .put("granted", JSONArray(g.toList()))
            .put("canRead", g.containsAll(readPerms))
            .put("canWrite", g.containsAll(writePerms))
            .put("provider", PROVIDER_PACKAGE)
            .toString()
    }

    @JavascriptInterface
    fun requestPermissions(tag: String) {
        pendingPermTag = tag
        try {
            act.requestHealthPermissions(allPermissions().toTypedArray())
        } catch (e: Throwable) {
            pendingPermTag = null
            post(tag, JSONObject()
                .put("ok", false)
                .put("error", e.javaClass.simpleName)
                .put("detail", e.message ?: "")
                .put("requested", JSONArray(allPermissions().toList()))
                .toString())
        }
    }

    /**
     * Appelé par l'activité quand l'écran d'autorisation revient. On rapporte
     * ce que le système a réellement rendu : sans cela, un refus et une panne
     * se ressemblent, et l'écran ne peut pas le dire.
     */
    fun deliverPermissions(grantedSet: Set<String>, reason: String) {
        val tag = pendingPermTag ?: return
        pendingPermTag = null
        io.execute {
            val c = client()
            var live = if (c != null) granted(c) else grantedSet
            // Le système peut rendre la main avant que le magasin ne publie les
            // autorisations : une seconde lecture, courte et unique.
            if (live.isEmpty() && c != null) {
                Thread.sleep(500)
                live = granted(c)
            }
            val effective = if (live.isNotEmpty()) live else grantedSet
            post(tag, JSONObject()
                .put("ok", effective.isNotEmpty())
                .put("reason", reason)
                .put("viaContract", grantedSet.size)
                .put("granted", JSONArray(effective.toList()))
                .put("requested", JSONArray(allPermissions().toList()))
                .put("canRead", effective.containsAll(readPerms))
                .put("canWrite", effective.containsAll(writePerms))
                .toString())
        }
    }

    @JavascriptInterface
    fun openSettings() {
        try {
            val intent = HealthConnectClient.getHealthConnectManageDataIntent(act)
            act.runOnUiThread { act.startActivity(intent) }
        } catch (e: Exception) {
            // L'écran système n'existe pas : rien à ouvrir, la page reste lisible.
        }
    }

    // ─────────────────────────── lecture ───────────────────────────

    /**
     * Activité lue à la source du téléphone. `days` vaut 1 pour aujourd'hui et 7
     * pour la semaine ; les deux totaux sont renvoyés pour éviter deux appels.
     */
    @JavascriptInterface
    fun readActivity(days: Int, tag: String) {
        io.execute {
            val c = client()
            if (c == null) {
                post(tag, JSONObject().put("ok", false).put("error", "unavailable").toString())
                return@execute
            }
            try {
                val now = Instant.now()
                val week = totals(c, windowStart(days.coerceIn(1, 90)), now)
                val today = totals(c, windowStart(1), now)
                post(tag, JSONObject()
                    .put("ok", true)
                    .put("days", days)
                    .put("week", week)
                    .put("today", today)
                    .put("at", now.toString())
                    .toString())
            } catch (e: Exception) {
                post(tag, err(e))
            }
        }
    }

    private fun totals(c: HealthConnectClient, from: Instant, to: Instant): JSONObject {
        val request = AggregateRequest(
            metrics = setOf(StepsRecord.COUNT_TOTAL, ActiveCaloriesBurnedRecord.ACTIVE_CALORIES_TOTAL),
            timeRangeFilter = TimeRangeFilter.between(from, to),
        )
        val result = runBlocking { c.aggregate(request) }
        val steps = result[StepsRecord.COUNT_TOTAL] ?: 0L
        val kcal = result[ActiveCaloriesBurnedRecord.ACTIVE_CALORIES_TOTAL]
            ?.inKilocalories ?: 0.0
        return JSONObject()
            .put("steps", steps)
            .put("kcal", Math.round(kcal))
            .put("from", from.toString())
            .put("to", to.toString())
    }

    // ─────────────────────────── écriture ───────────────────────────

    @JavascriptInterface
    fun writeWeight(kg: Double, isoTime: String, tag: String) {
        io.execute {
            val c = client()
            if (c == null) {
                post(tag, JSONObject().put("ok", false).put("error", "unavailable").toString())
                return@execute
            }
            try {
                val t = runCatching { Instant.parse(isoTime) }.getOrDefault(Instant.now())
                val record = WeightRecord(
                    time = t,
                    zoneOffset = offset(t),
                    weight = Mass.kilograms(kg),
                    metadata = Metadata.manualEntry(clientRecordId = "vital-weight-${t.epochSecond}"),
                )
                runBlocking { c.insertRecords(listOf(record)) }
                post(tag, JSONObject().put("ok", true).put("written", 1).toString())
            } catch (e: Exception) {
                post(tag, err(e))
            }
        }
    }

    /**
     * Nuits complètes avec leurs phases. `id` (la date de la nuit) sert
     * d'identifiant stable : réécrire la même nuit remplace l'enregistrement au
     * lieu d'en ajouter un second.
     */
    @JavascriptInterface
    fun writeSleep(json: String, tag: String) {
        io.execute {
            val c = client()
            if (c == null) {
                post(tag, JSONObject().put("ok", false).put("error", "unavailable").toString())
                return@execute
            }
            try {
                val nights = JSONObject(json).optJSONArray("nights") ?: JSONArray()
                val records = ArrayList<SleepSessionRecord>()
                for (i in 0 until nights.length()) {
                    val n = nights.getJSONObject(i)
                    val start = Instant.parse(n.getString("start"))
                    val end = Instant.parse(n.getString("end"))
                    val stages = ArrayList<SleepSessionRecord.Stage>()
                    val raw = n.optJSONArray("stages") ?: JSONArray()
                    for (j in 0 until raw.length()) {
                        val s = raw.getJSONObject(j)
                        val type = stageTypeOf(s.optString("stage")) ?: continue
                        stages.add(SleepSessionRecord.Stage(
                            startTime = Instant.parse(s.getString("start")),
                            endTime = Instant.parse(s.getString("end")),
                            stage = type,
                        ))
                    }
                    records.add(SleepSessionRecord(
                        startTime = start,
                        startZoneOffset = offset(start),
                        endTime = end,
                        endZoneOffset = offset(end),
                        title = n.optString("title", "Nuit"),
                        notes = n.optString("notes", ""),
                        stages = stages,
                        metadata = Metadata.manualEntry(
                            clientRecordId = "vital-sleep-" + n.optString("id", start.toString()),
                        ),
                    ))
                }
                if (records.isNotEmpty()) runBlocking { c.insertRecords(records) }
                post(tag, JSONObject().put("ok", true).put("written", records.size).toString())
            } catch (e: Exception) {
                post(tag, err(e))
            }
        }
    }

    /** Un enregistrement par repas, identifiant stable : la journée se réécrit. */
    @JavascriptInterface
    fun writeNutrition(json: String, tag: String) {
        io.execute {
            val c = client()
            if (c == null) {
                post(tag, JSONObject().put("ok", false).put("error", "unavailable").toString())
                return@execute
            }
            try {
                val meals = JSONObject(json).optJSONArray("meals") ?: JSONArray()
                val records = ArrayList<NutritionRecord>()
                for (i in 0 until meals.length()) {
                    val m = meals.getJSONObject(i)
                    val start = Instant.parse(m.getString("start"))
                    val end = Instant.parse(m.getString("end"))
                    records.add(NutritionRecord(
                        startTime = start,
                        startZoneOffset = offset(start),
                        endTime = end,
                        endZoneOffset = offset(end),
                        // Valeurs AOSP : 1 déjeuner-matin, 2 midi, 3 soir, 4 collation.
                        // Les constantes Kotlin du SDK sont internes, ces entiers
                        // sont la définition du format.
                        mealType = when (m.optString("meal")) {
                            "breakfast" -> 1
                            "lunch" -> 2
                            "dinner" -> 3
                            else -> 4
                        },
                        name = m.optString("name", "Repas"),
                        energy = Energy.kilocalories(m.optDouble("kcal", 0.0)),
                        protein = Mass.grams(m.optDouble("protein", 0.0)),
                        totalCarbohydrate = Mass.grams(m.optDouble("carbs", 0.0)),
                        totalFat = Mass.grams(m.optDouble("fat", 0.0)),
                        metadata = Metadata.manualEntry(
                            clientRecordId = "vital-meal-" + m.optString("id", start.toString()),
                        ),
                    ))
                }
                if (records.isNotEmpty()) runBlocking { c.insertRecords(records) }
                post(tag, JSONObject().put("ok", true).put("written", records.size).toString())
            } catch (e: Exception) {
                post(tag, err(e))
            }
        }
    }

    private fun allPermissions(): Set<String> = readPerms + writePerms

    companion object {
        const val PROVIDER_PACKAGE = "com.google.android.apps.healthdata"

        /** Type de phase Santé Connect, depuis le libellé que l'app stocke. */
        fun stageTypeOf(label: String): Int? = when (label.lowercase()) {
            "deep" -> SleepSessionRecord.STAGE_TYPE_DEEP
            "light" -> SleepSessionRecord.STAGE_TYPE_LIGHT
            "rem" -> SleepSessionRecord.STAGE_TYPE_REM
            "awake" -> SleepSessionRecord.STAGE_TYPE_AWAKE
            "out_of_bed" -> SleepSessionRecord.STAGE_TYPE_OUT_OF_BED
            "sleeping" -> SleepSessionRecord.STAGE_TYPE_SLEEPING
            else -> null
        }
    }
}
