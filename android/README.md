# ASYNCTAS — Android App (WebView + FCM)

App Android mỏng (WebView + Firebase Cloud Messaging) để mở ASYNCTAS trên điện thoại và nhận **thông báo đẩy thực sự khi app bị kill** (không dùng Foreground Service).

## 1. Package name (bắt buộc tạo Firebase đúng tên này)

```
com.asynctas.app
```

## 2. Tạo Firebase project (làm 1 lần)

1. Vào **Firebase Console** → Add project → đặt tên (vd `ASYNCTAS`).
2. Tạo app Android với **Package name** đúng `com.asynctas.app`.
3. Tải **`google-services.json`** và đặt vào `app/google-services.json` (file này KHÔNG commit lên git — đã nằm trong `.gitignore` và repo chỉ có `google-services.json.example` để tham khảo).
4. Bật **Cloud Messaging** (mặc định bật khi tạo app Android) — không cần cấu hình gì thêm.
5. Nếu chưa publish app lên Play Console, có thể test ngay bằng cách cài APK debug/release lên máy mình (cần tài khoản Play nếu build lên AAB, nhưng test bằng APK không cần).

## 3. Backend dùng gì để gửi push

Backend (`botdc`, Railway) cần **service account** của Firebase project để ký JWT RS256 và gọi FCM v1 API.

1. Firebase Console → Project settings (bánh răng) → **Service accounts** → Generate new private key.
2. File JSON tải về có 3 trường quan trọng: `project_id`, `client_email`, `private_key`.
3. Admin Dashboard (web) → **Báo lỗi / Admin / Push** → nhập vào trường "Service account" → Lưu. (Service account lưu KV, không trả về client, không có trong log.)
   
   **Hoặc** đặt biến môi trường `FIREBASE_SERVICE_ACCOUNT` trên Railway (giá trị = toàn file JSON service account) — khi đó không cần nhập qua dashboard.

Khi đã có service account:
- App đăng ký token qua `POST /api/push/register` (cookie session WebView).
- Backend tự gửi FCM khi có tin nhắn mới (chat) hoặc khi admin publish thông báo hệ thống.
- Token xấu/hết hạn tự được xoá khi FCM trả về lỗi, không cần dọn thủ công.

## 4. Backend endpoints liên quan

| Route | Auth | Mô tả |
|---|---|---|
| `POST /api/push/register` | web session | Đăng ký/làm mới token (`{token, platform}`) |
| `POST /api/push/unregister` | web session | Xoá token (`{token}`) |
| `GET /api/admin/push` | admin | Trạng thái cấu hình + số token |
| `POST /api/admin/push/service-account` | admin | Lưu service account (`{json}`) |
| `DELETE /api/admin/push/service-account` | admin | Xoá service account đã lưu |
| `POST /api/admin/push/test` | admin | Gửi test tới 1 token (`{token,title,body,url}`) |

## 5. Notification flow (không Foreground Service)

```
Admin publish / có tin nhắn mới
  -> botdc gọi push.js (FCM v1, service account)
  -> FCM gửi notification + data (priority: high, channel: chat_messages)
  -> Hệ thống tự hiện thông báo ngay cả khi app đã kill
  -> App đang foreground: FcmService tự hiện (hệ thống không hiện)
  -> Bấm thông báo -> Intent mở MainActivity -> WebView loadUrl(url)
     -> app.js đọc hash #messages?peer=<id> -> mở đoạn chat đúng user
```

## 6. Build APK

Yêu cầu: Android Studio / SDK với `platforms;android-35` và build-tools 34+, JDK 17.

```bash
cd android
cp app/google-services.json.example app/google-services.json   # nếu chưa có, sửa để có file thật
./gradlew assembleDebug      # ra app/build/outputs/apk/debug/app-debug.apk
```

> Build sẽ thất bại nếu thiếu `app/google-services.json` — đó là cố ý. Đặt file thật (bước 2) là đủ.

CI/CD: nếu muốn deploy APK, đặt `google-services.json` như secret (ví dụ `GOOGLE_SERVICES_JSON`) và copy vào `app/` trước khi build. Không commit file này.

## 7. Cấu hình WebView hiện tại

- JavaScript + DOM storage + media playback enabled
- Không mixed content (https-only)
- Deep link: bấm thông báo mở đúng đoạn chat (`#messages?peer=<id>`)
- External links mở trong trình duyệt mặc định
- Tải file bằng `DownloadManager` (tải blob chưa hỗ trợ — cần dùng trình duyệt web)
- File upload dùng Storage Access Framework (`ACTION_OPEN_DOCUMENT`)

## 8. SHA-1 / keystore

- **Debug keystore** (máy phát triển/`~/.android/debug.keystore`):
  SHA-1: `06:86:49:8D:8B:07:6C:88:41:0E:78:65:B2:C1:09:E1:1D:66:A5:52` (từ ./gradlew signingReport)
- Khi build release, keystore khác — cần tạo keystore release riêng và dùng SHA-1 của keystore release đó làm dấu vân tay cho **Firebase Android app (package com.asynctas.app)** và **Google OAuth client** (Android). Ví dụ:
  ```bash
  keytool -genkeypair -v -keystore release.jks -alias asynctas -keyalg RSA -keysize 2048 -validity 10000
  ./gradlew signingReport   # lấy SHA-1 của keystore release trong app/build.gradle (xem mục signingConfigs)
  ```

- **Chú ý**: SHA-1 này chỉ dùng để tạo OAuth client/Firebase Android app ở chế độ dev. Production phải dùng SHA-1 của release keystore.

### Release build (đã làm — keystore ngoài repo)

- Keystore: `android/app/release.jks` (**gitignored** — KHÔNG commit), alias `asynctas`, CN=ASYNCTAS, validity 10000 ngày.
- Credentials lưu ở file **ngoài repo** `/root/asynctas-release-keystore.txt` (chmod 600) — backup keystore này là bắt buộc; mất keystore = không thể phát hành bản cập nhật cùng package.
- `android/local.properties` (gitignored) chứa `RELEASE_STORE_FILE`/`RELEASE_STORE_PASSWORD`/`RELEASE_KEY_ALIAS`/`RELEASE_KEY_PASSWORD` — build.gradle tự đọc để ký bản release. Máy không có các biến này sẽ ký tạm bằng debug keystore và cảnh báo trong log (không phải release thật).
- **SHA-1 release**: `F8:E7:10:78:12:CA:6D:84:50:C2:AF:42:C3:46:40:CB:2A:A0:5C:24` — đăng ký SHA-1 này vào Firebase (Android app) và Google OAuth client để bản release dùng push/login được.
- `./gradlew assembleRelease` → `app/build/outputs/apk/release/app-release.apk`. Lint vital tắt (`lint { checkReleaseBuilds = false }`) vì tốn RAM trên máy nhỏ; app compile/signature vẫn được kiểm tra.
- GitHub release: `android-v1.0.1` tại https://github.com/vlolhaha/botdc/releases/tag/android-v1.0.1 (asset `asynctas-app-v1.0.1.apk`, release-signed). Bản v1.0.0 có bug màn hình trắng khi mở từ icon — đã fix trong v1.0.1.
- Link tải vĩnh viễn: https://github.com/vlolhaha/botdc/releases/download/android-v1.0.1/asynctas-app-v1.0.1.apk
