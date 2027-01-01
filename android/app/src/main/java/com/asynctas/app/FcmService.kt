package com.asynctas.app

import android.util.Log
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

/**
 * Nhận thông báo FCM. Không dùng Foreground Service.
 *
 * Payload của backend là dạng "notification + data" và ưu tiên cao (priority: high),
 * nhờ đó hệ thống tự hiển thị ngay cả khi app đã bị kill — KHÔNG cần foreground service.
 * Khi app đang chạy foreground, hệ thống không tự hiện notification,
 * nên FcmService tự hiện (nếu để hệ thống hiện cũng được, app sẽ tin tưởng notification
 * đầy đủ hơn khi tự tạo).
 */
class FcmService : FirebaseMessagingService() {

    companion object { private const val TAG = "FcmService" }

    override fun onNewToken(token: String) {
        super.onNewToken(token)
        PushRegistrar.register(this, token)
    }

    override fun onMessageReceived(message: RemoteMessage) {
        super.onMessageReceived(message)
        Log.d(TAG, "onMessageReceived: ${message.data}")
        val hasNotification = message.notification != null
        val appInForeground = MainActivity.isForeground

        // Notification message + app chưa hiện (background): hệ thống đã tự hiển thị.
        if (hasNotification && !appInForeground) return

        val title = message.notification?.title ?: message.data["title"] ?: "ASYNCTAS"
        val body = message.notification?.body ?: message.data["body"] ?: ""
        val url = message.data["url"] ?: PushRegistrar.SITE_URL
        val peer = message.data["peer"] ?: ""
        val tag = message.data["type"] ?: "chat"
        NotificationHelper.show(this, title, body, url, peer, tag)
    }

    override fun onDeletedMessages() {
        super.onDeletedMessages()
    }
}
