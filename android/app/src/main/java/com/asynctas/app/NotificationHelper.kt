package com.asynctas.app

import android.content.Context
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.net.Uri

/**
 * Channel thông báo dùng chung cho mọi loại notification (chat + announcement).
 * IMPORTANCE_HIGH để hệ thống tự show ngay cả khi app đang kill (task được kill:
 * notification vẫn hiển thị). Không dùng Foreground Service để tránh ảnh hưởng battery.
 */
object NotificationHelper {
    const val CHANNEL_ID = "chat_messages"
    private const val TAG = "NotificationHelper"

    fun ensureChannel(context: Context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (manager.getNotificationChannel(CHANNEL_ID) == null) {
                val channel = NotificationChannel(
                    CHANNEL_ID,
                    "Tin nhắn & thông báo",
                    NotificationManager.IMPORTANCE_HIGH
                )
                channel.enableVibration(true)
                channel.setVibrationPattern(longArrayOf(0, 250, 250, 250))
                channel.enableLights(true)
                channel.lightColor = 0x393FF58A.toInt()
                channel.setShowBadge(true)
                manager.createNotificationChannel(channel)
            }
        }
    }

    fun hasPermission(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        val packageName = context.packageName
        val check = context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)
        return check == android.content.pm.PackageManager.PERMISSION_GRANTED
    }

    fun show(context: Context, title: String, body: String, url: String, peer: String, tag: String) {
        if (!hasPermission(context)) return
        ensureChannel(context)
        try {
            val intent = Intent(context, MainActivity::class.java)
            intent.action = Intent.ACTION_MAIN
            intent.addCategory(Intent.CATEGORY_LAUNCHER)
            if (url.isNotEmpty()) intent.data = Uri.parse(url)
            intent.putExtra("url", url)
            intent.putExtra("peer", peer)
            intent.putExtra("title", title)
            intent.putExtra("body", body)
            intent.flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP

            val requestCode = (tag + peer).hashCode()
            val pending = PendingIntent.getActivity(
                context,
                requestCode,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )

            val builder = NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_small)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(body))
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setContentIntent(pending)

            NotificationManagerCompat.from(context).notify(requestCode, builder.build())
        } catch (e: Exception) {
            Log.e(TAG, "show lỗi: ${e.message}")
        }
    }

    fun clearAll(context: Context) {
        try {
            NotificationManagerCompat.from(context).cancelAll()
        } catch (e: Exception) { /* bỏ qua */ }
    }
}
