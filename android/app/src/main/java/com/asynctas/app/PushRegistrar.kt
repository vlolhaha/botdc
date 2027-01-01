package com.asynctas.app

import android.content.Context
import android.content.SharedPreferences
import android.util.Log
import com.google.firebase.messaging.FirebaseMessaging
import java.net.HttpURLConnection
import java.net.URL

/**
 * Đồng bộ token FCM với backend (POST /api/push/register).
 * Đăng ký qua cookie session do WebView giữ — không dùng token thô.
 */
object PushRegistrar {
    private const val TAG = "PushRegistrar"
    private const val PREFS = "push"
    private const val LAST_TOKEN = "last_token"
    const val SITE_URL = "https://asynctas.cc.cd/"

    fun registerCurrentToken(context: Context) {
        val prefs = prefs(context)
        if (prefs.getString(LAST_TOKEN, null) != null && prefs.getString(LAST_TOKEN, null)?.isNotBlank() == true) {
            // Token cũ: chỉ làm mới khi cần (xem onNewToken).
            // Nhưng vẫn đăng ký lần đầu sau khi app bật lại (cookie có thể thiếu).
        }
        try {
            FirebaseMessaging.getInstance().token.addOnSuccessListener { token ->
                if (token.isNullOrBlank()) return@addOnSuccessListener
                // Nếu token giống lần đăng ký trước, không gọi lại API.
                if (prefs.getString(LAST_TOKEN, null) == token) return@addOnSuccessListener
                register(context, token)
            }.addOnFailureListener { Log.w(TAG, "lấy token lỗi: ${it.message}") }
        } catch (e: Exception) {
            Log.e(TAG, "getToken lỗi: ${e.message}")
        }
    }

    fun register(context: Context, token: String) {
        Thread {
            try {
                val cookie = readSessionCookie(context)
                if (cookie == null) {
                    Log.w(TAG, "chưa có cookie session — bỏ qua đăng ký push")
                    return@Thread
                }
                val url = URL("${SITE_URL}api/push/register")
                val conn = url.openConnection() as HttpURLConnection
                conn.requestMethod = "POST"
                conn.doOutput = true
                conn.connectTimeout = 10_000
                conn.readTimeout = 10_000
                conn.setRequestProperty("Content-Type", "application/json")
                conn.setRequestProperty("Cookie", "asynctas_session=$cookie")
                conn.outputStream.use { it.write("{\"token\":\"$token\",\"platform\":\"android\"}".toByteArray(Charsets.UTF_8)) }
                val code = conn.responseCode
                if (code < 200 || code >= 300) throw IllegalStateException("HTTP $code")
                prefs(context).edit().putString(LAST_TOKEN, token).apply()
                Log.d(TAG, "registered push token (HTTP $code)")
            } catch (e: Exception) {
                Log.e(TAG, "register lỗi: ${e.message}")
            }
        }.start()
    }

    private fun readSessionCookie(context: Context): String? {
        return try {
            val raw = android.webkit.CookieManager.getInstance().getCookie(SITE_URL) ?: return null
            for (part in raw.split(";")) {
                val kv = part.trim().split("=", limit = 2)
                if (kv.size == 2 && kv[0] == "asynctas_session") return kv[1]
            }
            null
        } catch (e: Exception) { null }
    }

    fun unregisterCurrentToken(context: Context, token: String) {
        if (token.isNullOrBlank()) return
        try {
            val cookie = readSessionCookie(context) ?: return
            val url = URL("${SITE_URL}api/push/unregister")
            val conn = url.openConnection() as HttpURLConnection
            conn.requestMethod = "POST"
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            conn.setRequestProperty("Cookie", "asynctas_session=$cookie")
            conn.outputStream.use { it.write("{\"token\":\"$token\"}".toByteArray(Charsets.UTF_8)) }
            val code = conn.responseCode
            prefs(context).edit().remove(LAST_TOKEN).apply()
        } catch (e: Exception) {
            Log.e(TAG, "unregister lỗi: ${e.message}")
        }
    }

    private fun prefs(context: Context): SharedPreferences =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
}
