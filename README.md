# ASYNCTAS — Discord Bot + Web Dashboard

Bot Discord bán/đăng ký tài khoản cloud kèm **web dashboard** đầy đủ: tài khoản web riêng,
shop lưu kho trên GitHub Gist, nhiệm vụ vượt link, bảng xếp hạng và trang quản trị.

## Android app (ASYNCTAS)

App WebView chính thức cho điện thoại Android — mở ASYNCTAS nhanh, nhận thông báo đẩy (FCM) thật kể cả khi app bị kill, bấm vào là vào đúng đoạn chat.

- **Tải APK**: https://github.com/vlolhaha/botdc/releases/latest/download/asynctas-app-v1.0.1.apk (sideload; bật "Cài từ nguồn không rõ nguồn gốc")
- Package: `com.asynctas.app` · minSdk 26 · release-signed (SHA-1 `F8:E7:10:78:12:CA:6D:84:50:C2:AF:42:C3:46:40:CB:2A:A0:5C:24`)
- Build/ký: xem `android/README.md`
- Push (FCM) cần `FIREBASE_SERVICE_ACCOUNT` (Firebase Console → Project settings → Service accounts → Generate new private key) hoặc nhập qua Admin Dashboard; không có thì push tắt.
- Đăng nhập Google (GIS ID token, không cần client secret): nút Google dạng nút chính thức của Google. Cần thêm **Authorized JavaScript origins** `https://asynctas.cc.cd` vào OAuth client (Web) trên Google Cloud Console; ghi đè client id bằng env `GOOGLE_CLIENT_ID` nếu cần. Đăng nhập Discord cần `DISCORD_CLIENT_SECRET` (thiếu → nút Discord bị ẩn).

## Tính năng

### Bot Discord
- `/reg` — panel chọn dịch vụ: VMOS (60 xu), **UGPhone (490 xu)** và **UmoCloud (150 xu)**; máy VSPhone mua ở `/buycloud` (150 xu). Giá chỉnh được trong Admin Hub → Kinh tế. Các dịch vụ mua nhanh dùng chung luồng với `/asynctas` (`/meows` là lệnh cũ, vẫn hoạt động).
- `/buycloud` — mua máy cloud: **VMOS** claim trial qua CTVM (`POST /claim-trial`), **UGPhone** qua Hanami, **VSPhone 100 xu** qua Hanami (`cloud_id: VS`, nhập `tài khoản|mật khẩu`).
- `/getlink` — nhận link nhiệm vụ: **Link4M +409 xu**, **LayMa +450 xu** (2 lượt/ngày), **bbmkts +259 xu** (1 lần/ngày). Thưởng và tên lựa chọn được đọc từ `economy.js`/`link-providers.js` lúc bot đăng ký lệnh, nên đổi trong Admin Hub → Kinh tế là Discord cập nhật theo (redeploy/re-register lệnh).
- `/tasks` — xem tiến độ từng dịch vụ hôm nay (cùng dữ liệu `GET /api/tasks`).
- `/publisher` — **link rút gọn Publisher** (đồng bộ tab Publisher trên web): `tao` (link gốc + tên gợi nhớ) tạo link `/p/<code>`, `danhsach`, `kiemtra`, `xoa`, `thongke`. Người khác mở link `/p/<code>`, bấm **Vượt link** rồi được chuyển hướng về đúng link gốc của publisher. API: `POST/GET /api/publisher/links`, `DELETE /api/publisher/links/:id`, `POST /api/publisher/check`, `POST /api/publisher/visit`.
- `/vmosfree` — lấy 1 tài khoản VMOS free mỗi ngày (cần đã vượt ≥ 1 link).
- `/cloudstatus` / `/cloudphone_status` — xem trạng thái VMOS Cloud / VSPhone / UGPhone (cùng nguồn với web). `/cloudphone_status lam_moi:true` bỏ cache như nút Làm mới trên web.
- `/theme`, `/username`, `/history`, `/buy`, `/leaderboard` — đồng bộ các chức năng web (giao diện, tên tài khoản, lịch sử mua/chuyển/**nạp coin**/**Gmail**, mua shop, BXH) lên Discord. `/history loai:topup` và `/history loai:gmail` đọc cùng dữ liệu với web.
- `/topup` — nạp coin bằng thẻ/ngân hàng và xem lịch sử: `cauhinh`, `the` (`code`, `serial`, `telco`, `sotien`), `nganhang` (`sotien`), `kiemtra`, `lichsu`. Gọi trực tiếp handler `web.js`, xu chỉ cộng qua webhook xác nhận.
- `/gmail` — gửi Gmail duyệt thưởng **2000 xu** (`gui taikhoan:email|mat_khau`) hoặc xem lịch sử (`lichsu`), dùng chung `gmail-tasks.js` với web. Mật khẩu Gmail bắt buộc: `Domixi3667khoga@`. Cuối tuần, Top 1 BXH Gmail tuần (đủ >= 3 link và >= 2 mail đã duyệt trong tuần) nhận thêm **2000 coin**, mỗi kỳ 1 lần.
- `/thongbao` — xem thông báo hệ thống đang hoạt động trên web (`admin_notification`).
- `/hub` — **(Admin)** Admin Hub trên Discord: `tongquan`, `kinhte`, `gmail`, `thongbao`, `shop`, `plugin`, `napcoin`, `tuan`, `nen`, `mangxa`, `cookie`, `proxy`. Mọi thao tác đi qua đúng handler API của `web.js` (không gọi HTTP nội bộ, không nhân bản logic); luôn kiểm tra `isAdmin` từ server trước khi thực hiện.
- `/wallpaper`, `/proxy`, `/cookie` — (Admin) đổi ảnh nền, proxy trạng thái và cookie dịch vụ mua nhanh ngay trong Discord.
- `/ban`, `/tban`, `/uban` — (Admin) ban, ban tạm thời (`10m`, `2h`, `3d`… tối đa 30 ngày, tự bỏ ban khi hết hạn) và bỏ ban kèm lý do; `/ban` có thể xoá tin nhắn 0-7 ngày gần nhất.
- `/shop` — xem danh sách sản phẩm, giá, logo và tồn kho.
- `/connect <token>` — liên kết tài khoản web với Discord để **cộng dồn coin** (coin web + coin Discord).
- `/token` — lấy **token có hạn 30 ngày** của tài khoản (bằng `web_users.link_token`); dùng để đăng nhập web hoặc `/connect`. Hết hạn tự cấp token mới khi gõ lại lệnh.
- `/2fa` — đồng bộ mục **Hồ sơ → Bảo mật 2FA** trên Discord: `code` (mặc định, mã 6 chữ số, reply riêng), `status`, `setup`, `secret`, `enable`, `disable`. `setup` tạo secret, `enable`/`disable` cần `xacnhan:<mã 6 số>`; dùng chung API `/api/2fa/*` với web.
- `/asynctas` — mua nhanh **UGPhone (490 xu)** hoặc **UmoCloud (150 xu)** (alias cũ: `/meows`).
- `/plugin ten:lenh` — gọi lệnh do plugin đăng ký.
- `/vi`, `/daily`, `/code`, `/pay`, `/star`, `/sdone`, `/adcoin`, `/gen`, `/op`, `/unop`, `/clear`.
- `/seller` — gửi yêu cầu làm seller (`request`); admin duyệt (`trust`, chỉ định `user` hoặc `id`) và xem danh sách (`list`).
- `/exchange` — đổi `coin -> ACOIN` hoặc `ACOIN -> coin` theo tỷ giá hiện hành (mặc định **1000 coin = 1 ACOIN**). `soluong` là số coin khi đổi sang ACOIN (`floor(soluong / rate)`) hoặc số ACOIN khi đổi sang coin (`soluong * rate`).
- `/acoin` — xem số dư ACOIN và tỷ giá quy đổi.
- `/shops` — tìm kiếm shop trên marketplace (lọc theo `recommended` / `newest` / `oldest` / `cheapest` / `priciest` / `topRated` / `bestSelling`).
- `/appeal` — (Admin) chấp nhận hoặc từ chối review/khiếu nại theo `id`, kèm ghi chú.
- Sau khi tạo tài khoản, bot gửi kèm nút **📋 Copy acc|pass** (bấm để nhận lại đúng định dạng `tài khoản|mật_khẩu`).

### Web dashboard
- Đăng ký / đăng nhập tài khoản web riêng (mật khẩu hash bằng scrypt) hoặc đăng nhập bằng **token Discord có hạn 30 ngày**.
- **Đăng nhập bằng Discord (OAuth)**: bật khi có `DISCORD_CLIENT_ID` + `DISCORD_CLIENT_SECRET` (+ `DISCORD_OAUTH_REDIRECT` nếu khác mặc định). Redirect URI mặc định là `https://asynctas.cc.cd/api/auth/discord/callback` và phải **trùng từng ký tự** với Redirects trong Discord Developer Portal → OAuth2; khi dev localhost, thêm `http://localhost:<port>/api/auth/discord/callback` vào Portal hoặc đặt `DISCORD_OAUTH_REDIRECT`. Lệch URI lúc authorize → Discord báo "Invalid OAuth2 redirect_uri" và user không quay lại web; authorize đúng nhưng đổi token gửi URI khác → Discord trả 400 `invalid_grant`, web quay về `/?discord=error` (có banner + nút thử lại). Không bao giờ log code/token/secret.
- **2FA (tuỳ chọn)**: nút bật/tắt trong Hồ sơ → "Bảo mật 2FA". Khi bật, cả đăng nhập bằng mật khẩu **lẫn bằng token** đều cần thêm mã 6 chữ số (đổi mỗi **15 giây**). Web mục **Hồ sơ → Bảo mật 2FA** hiện cả secret lẫn **mã hiện tại tự làm mới** (`GET /api/2fa/code`), hoặc lấy mã bằng `/2fa` trên Discord. Sai mã quá 3 lần → khoá tài khoản **15 phút** (lưu trong DB, qua cả restart). Secret chỉ trả cho chính user đã đăng nhập qua `/api/2fa/secret`, không bao giờ đưa trong `/api/me`.
- Tên đăng nhập phải có **ít nhất 1 chữ cái**; tài khoản cũ chỉ toàn số bị ép đổi tên khi login (kèm mã 2FA nếu đã bật).
- Số dư coin hiển thị ở góc trên; nút bấm trực quan cho mọi chức năng.
- **Shop**: mua hàng, xem đồ đã mua, copy tài khoản.
- **Giftcode**: nhập mã quà để nhận coin (mã tạo từ lệnh `/gen`).
- **Buy Device**: mua cloud (**VMOS** claim trial qua CTVM `POST /claim-trial`; **UGPhone** qua Hanami), reg tài khoản và mua nhanh (UGPhone 490 xu / UmoCloud 150 xu). API CTVM tự retry tối đa 3 lần khi lỗi. Riêng cụm **"Đã có lỗi xảy ra khi thực hiện câu lệnh."** của Hanami thì tự gọi lại sau **1 giây** khi user bấm mua cloud (web/bot/plugin); không retry khi đã thành công/hết máy/lỗi khác.
- **Cloud Manager** (`#cloud-manager`): dán Local Storage UGPhone là lưới máy hiện ngay, snapshot tự làm mới, stream trong card, fullscreen bằng token, auto trial UGPhone qua Meows `POST /api/ugphone/buy-trial` (`{region, cookie}` của tài khoản đã lưu; cookie Meows nằm ở server, chọn khu vực SG/HK/JP/DE/US trong modal). Response Meows chỉ xác nhận đơn (`step: payment`), nên chỉ báo thành công khi máy đã xuất hiện trong danh sách thiết bị; nếu chưa thấy máy thì giữ trạng thái **Chờ máy** và không mua lại trong 30 phút. Nút cloud trên thanh công cụ cho phép **thêm link VSPhone** (link chia sẻ dạng `cloud.vsphone.com/screen/share/...`) và stream VSPhone bằng **iframe** ngay trong lưới; link lưu ở localStorage, card có nút mở tab mới nếu VSPhone chặn nhúng. Icon toàn bộ là SVG, theme bubble, mở từ sidebar (tab mới).
- **Cloud Status** (hiển thị cho mọi người, không cần đăng nhập): **VMOS** ưu tiên tồn trial/free từ API chính chủ `GET https://api.vmoscloud.com/vcpcloud/api/padApi/realMachineTrialAvailability` (ký V2 `X-Sign`), đọc `data[].available`; có ít nhất 1 model `available: true` → `online`, tất cả `false` → thử fallback. Khi trial báo `0` model, nếu admin đã dán cookie tại **Admin → Dịch vụ nhanh → Cookies**, bot gọi đúng endpoint mà web dùng: `GET https://www.hanaminikata.com/api/devices/check_status_cloud?service=vmoscloud` (tự tách `session_token` từ chuỗi cookie dán; ưu tiên KV `hanami_web_cookie`, fallback env `HANAMI_WEB_COOKIE`). `data.All: true` hoặc ít nhất 1 region `true` → `online`, `source: "hanami-web"`, `stockType: "trial"`; web báo hết thì `offline` dù cloud paid còn. Chỉ khi **chưa có cookie / web lỗi** mới fallback sang `GET /vcpcloud/api/padApi/getCloudGoodList`: báo `online` với `stockType: "cloud"` kèm `trial X/Y` + cloud `A/B`, không gọi nhầm tồn cloud trả phí là tồn trial. **VSPhone** giữ nguyên nguồn `GET https://meows.vn/api/cloud-status`: API chính chủ VSPhone chỉ có `getCloudGoodList` (paid) và không có endpoint tồn trial, nên `VSPHONE_ACCESS_KEY` / `VSPHONE_SECRET_KEY` **không còn dùng cho status**; VSPhone chỉ còn bán bản VIP qua Meows. **UGPhone** cũng đọc field `ugphone` từ chính API Meows này: `status: "Online"` → có máy, `status: "Offline"` → hết máy. VMOS được fetch **mỗi 5 giây** (job nền + cache 5s); `GET /api/status/cloud` hoặc `/cloudstatus` tự fetch lại khi quá 5s, `?force=1` fetch ngay. Gist secret `asynctas-cloud-status.json` vẫn ghi **mỗi 5 phút** để fallback khi API VMOS lỗi; `stockType: "trial"` hoặc `"cloud"`, `source: "vmoscloud"` hoặc `"hanami-web"`, và fallback giữ nguyên `stockType`. Web tự làm mới mỗi **5s**. `retryable: true` = API lỗi tạm thời, đang giữ trạng thái trước (🟡); `offline` = trial lẫn cloud đều hết (🔴). Gist cũ có tồn paid (không có `stockType`) sẽ **không** được báo "có máy".
- **Nạp coin**: gồm 2 tab trong cùng view — **Nạp thẻ cào** (nhập `mã thẻ | seri | nhà cung cấp`) và **Nạp ngân hàng** (tối thiểu 10.000đ/lần, lấy mã nạp + VietQR, tự kiểm tra 15s). Cả hai dùng API REST v3 (`CARD2K_API_KEY` chỉ nằm ở server) và webhook là nguồn cộng xu chính: thẻ chỉ cộng khi `status=success`, ngân hàng chỉ cộng khi `status=completed` + `paid_amount>0`; `pending`/`wrong_value`/lỗi khác để admin duyệt. Mỗi thẻ chỉ gửi 1 lần; mỗi kết nối chỉ có 1 mã nạp hiệu lực trong 30 phút. Xu cập nhật tại chỗ, không reload trang.
- **Nhiệm vụ**: lấy link vượt link theo từng provider, theo dõi lượt trong ngày & trong tuần. 4 dịch vụ dùng chung cấu hình `economy.js` (Admin Hub → Kinh tế): Link4M 409 xu, LayMa 450 xu (2 lượt/ngày), **bbmkts +259 xu (1 lần/ngày)**. 2ktraffic đã bị ẩn. Token bbmkts lấy từ `BBMKTS_API_TOKEN` (alias `VUOTNHANH_API_TOKEN`). Web và bot cùng đọc một cấu hình nên reward luôn đồng nhất.
- **Thông báo toàn server**: trong Admin Hub, nút **chuông** ở góc phải cho admin nhập nội dung rồi gửi 1 lần. Mọi user web đang đăng nhập polling `/api/notification` mỗi **5 giây** và thấy **toast tạm thời** (6 giây, mỗi thông báo chỉ hiện 1 lần trên mỗi thiết bị). Cùng lúc thông báo được đăng sang Discord: ưu tiên `ANNOUNCEMENT_CHANNEL_ID` qua bot (bỏ trống = kênh mặc định `1583870901051596870`), nếu kênh không gửi được thì dùng `ANNOUNCEMENT_WEBHOOK_URL`. Thiếu cả hai thì vẫn gửi được lên web và admin được báo Discord chưa nhận. Admin có thể xóa bằng `DELETE /api/admin/notification`.
- **Điểm danh mỗi ngày**: nút claim nhận random **10–100 xu** (cùng bucket với `/daily` Discord và plugin). Nếu đã vượt **≥ 1 link** thì mỗi ngày lấy được **1 tài khoản VMOS free** — không trừ xu. VSPhone thường/free đã bị loại bỏ; VSPhone chỉ còn bản VIP mua qua Meows.
- **Xếp hạng**: coin · vượt link **7 ngày** (có thưởng, reset sau mỗi kỳ) · vượt link **tổng** (không thưởng). Tên hiển thị là username, không phải ID số.
- **Chuyển tiền**: chuyển coin cho người khác (phí 5%).
- **Hồ sơ**: đổi mật khẩu, xem/copy token liên kết Discord (vẫn hiển thị kể cả sau khi liên kết), bấm **Reset token** để cấp token mới — token cũ vô hiệu ngay; bật/tắt 2FA.
- **Hub Admin** (chỉ mở được từ mục "Quản trị" trong avatar, tài khoản đã liên kết Discord admin), 8 tab kiểu Seller, mỗi tab chỉ tải dữ liệu của tab đó. Quyền được kiểm tra từ cờ `isAdmin` do server trả về trong `/api/me` **trước khi** vào `#admin` hoặc gọi `/api/admin/*`; user thường sửa hash/URL cũng bị đẩy về dashboard:
  - **User**: danh sách người dùng, đơn hàng, lịch sử trả thưởng.
  - **Shop**: tạo sản phẩm, upload kho lên GitHub Gist, đặt giá (nhập `$` để dùng ACOIN), thêm kho, sửa/xoá.
  - **Plugin**: dán link raw script → tự lưu Gist → lưu gist_id vào DB → load chạy ngay (không deploy lại). Plugin viết bằng **JavaScript/CommonJS**, có API nội bộ bot/web, event bus và gọi API chéo plugin. Xem [docs/PLUGINS.md](docs/PLUGINS.md).
  - **Cookie**: nhập/lưu cookie dùng cho 2 dịch vụ mua nhanh; tự chuẩn hoá `.COOKIESECURITY=<cookie>`, đổi không cần deploy. Cùng chỗ này lưu **API key CTVM** (claim máy VMOS) và API key 2ktraffic.
  - **Kinh tế**: sửa thưởng vượt link, giá tạo tài khoản, bảng xu nạp thẻ và tỷ giá ACOIN (lưu vào KV `economy_config`); kho test Hanami; đơn thẻ chờ duyệt; nút **migration x10** cho tài khoản cũ (bấm thủ công, chỉ chạy 1 lần, không tự chạy lúc deploy). Kho test VMOS chỉ còn dùng cho luồng **claim** máy VMOS qua CTVM, không dùng cho Cloud Status.
  - **Terminal**: chạy lệnh của bot/web (chỉ admin) thay vì bấm qua giao diện: `status`, `restart`, `op`/`unop`, `coins`, `gen`, `seller`, `ban`/`tban`/`uban`; gõ `help` để xem. **Discord**: xem trạng thái bot (ping, uptime, servers, commands), chẩn đoán disconnect/login, xem **raw server log** (copy/xoá) và khởi động lại Discord client thủ công. **Cookie status**: kiểm tra cookie Meows / Hanami Web còn hạn và API key CTVM còn gọi được. Tab **Google** có nút copy toàn bộ Gmail chờ duyệt.
  - Các tab còn lại: Market, Seller, Thưởng tuần, Gmail. Mỗi tài khoản Google/Gmail hợp lệ được duyệt cộng **2000 coin** (mức thưởng lấy từ `gmail-tasks.js`/`economy.js`, admin chỉnh được, áp dụng cả task pending cũ). Thưởng tuần lưu KV `weekly_rewards`, có hiệu lực kỳ sau. BXH Gmail tuần có thưởng top 1 riêng, lưu trạng thái KV `gmail_weekly_payout:<kỳ>`.

### Thưởng bảng xếp hạng vượt link (tự động mỗi Chủ nhật)
| Hạng | Thưởng |
|------|--------|
| Top 1 | 300 coin |
| Top 2 | 150 coin |
| Top 3 | 75 coin |
| Top 4-10 | 40 coin |

Sau khi trả thưởng, bộ đếm vượt link bắt đầu kỳ mới. Có thể chạy thủ công trong trang Quản trị.

## Marketplace, ACOIN và Seller

- **ACOIN** là đơn vị thanh toán của marketplace. Tỷ giá mặc định do KV `exchange_coin_per_acoin` quyết định: **1000 coin = 1 ACOIN**. Admin đổi trong Admin Hub → Kinh tế. Dùng `/exchange` để đổi hai chiều; số dư không bao giờ xuống dưới 0 và mỗi lần đổi đều ghi event `bot:exchange`.
- Khi tạo sản phẩm trong Shop, nhập giá dạng `$100` để dùng ACOIN (thay vì coin). Lệnh `/acoin` hiển thị số dư kèm tỷ giá hiện tại.
- Seller gửi yêu cầu bằng `/seller request`, admin duyệt bằng `/seller trust`. Có thể trust trực tiếp user chưa từng gửi yêu cầu; hệ thống sẽ tạo luôn seller ở trạng thái `active`.
- Duyệt maintenance tự động lúc bot sẵn sàng và sau mỗi 24 giờ: seller **không hoạt động 30 ngày bị giáng quyền**, **180 ngày bị xoá**.
- `/shops` hiển thị tối đa 10 shop (tên, tỷ lệ đánh giá, số lượt bán). `/appeal` cho phép admin override quyết định review/khiếu nại.

## Cài đặt

```bash
npm install
cp .env.example .env   # điền các biến cần thiết
npm start
```

- Mở `http://localhost:3000` để vào dashboard.
- Nếu **không** cấu hình `SUPABASE_URL`/`SUPABASE_KEY`, hệ thống tự dùng file JSON cục bộ
  `./data/local-db.json` (tiện dev/demo). Khi deploy thật hãy dùng Supabase.
- Đặt `DISABLE_BOT=1` nếu chỉ muốn chạy web khi dev.

### Supabase
Chạy `supabase_setup.sql` **hoặc** `supabase_new_tables.sql` trong **SQL Editor**: cả hai là cùng một file full schema, tạo đầy đủ mọi bảng (kể cả bảng cũ của bot, bảng nạp thẻ `card2k_orders`, nạp ngân hàng `card2k_deposits` và Gmail). Dùng `create table if not exists` / `add column if not exists` / `create index if not exists` nên chạy lại nhiều lần không lỗi, không xoá dữ liệu cũ; cuối file có `notify pgrst, 'reload schema';` để API thấy ngay bảng/cột mới. Nếu DB đã có bảng từ bản trước, file tự bổ sung cột còn thiếu rồi bật RLS.

### GitHub Gist (kho shop)
Tạo token GitHub có quyền `gist` và điền `GITHUB_TOKEN`. Khi admin tạo sản phẩm:
1. Server tạo 1 **secret gist** chứa danh sách tài khoản (mỗi dòng 1 tài khoản).
2. Khi có người mua N tài khoản, server lấy N dòng đầu và **ghi lại gist** với phần còn lại
   (tự động xoá tài khoản đã bán), đồng thời cập nhật tồn kho.

Nếu chưa có `GITHUB_TOKEN`, kho được lưu tạm trong DB (chế độ local) để test.

### Shop API Meows (Gmail)
Shop có sẵn mặt hàng hệ thống **Gmail Domain live 1h-2h (có hộp thư/box)** — logo Gmail, giá **300 xu/cái** (giá shop do admin đặt). Mặt hàng này không dùng Gist:

1. Danh sách loại Gmail (subType) đọc trực tiếp từ `GET https://meows.vn/api/accounts`, lọc `group_id = 24` (Gmail): `service_name`, `count` (tồn kho) và `price` (giá coin của Meows). Cache 15 giây.
2. Khi mua, server gọi `POST https://meows.vn/api/buy/24` với body `{ quantity, subType }` bằng **cookie Meows đã lưu ở Quản trị → Cookie** (giống luồng mua UGPhone/VSPhone). Thiếu cookie, 401/403 hoặc `success:false` sẽ báo lỗi và hoàn coin vì chưa có đơn.
3. Server lưu `orderId` + tên mặt hàng + user vào KV, tạo đơn tạm rồi gọi `GET https://meows.vn/api/history-order-accounts/<orderId>` đến khi có `account_info` mới lưu các tài khoản (mỗi tài khoản 1 dòng) vào đơn.
4. Web poll `GET /api/shop/order/:orderId` tới khi xong; nếu user đóng tab, lần sau mở **Đồ đã mua** server tự đồng bộ lại các đơn API còn treo.
5. Đơn API lưu thêm cột `purchases.api_order_id` (= `orderId` của Meows; có sẵn trong `supabase_setup.sql`; DB cũ chạy `alter table purchases add column if not exists api_order_id text;`).

**Chọn subType:** người mua chọn loại Gmail trên web (kèm tồn kho/giá Meows); lệnh Discord `/buy` có thêm option `loai`. Nếu không truyền, server chọn theo thứ tự: biến môi trường `MEOWS_SHOP_SUBTYPE` → loại khớp tên mặt hàng cũ → loại rẻ nhất còn hàng.

Có thể đổi domain API bằng biến môi trường `MEOWS_SHOP_API_BASE` (mặc định `https://meows.vn`).

### Plugin (thêm logic/API không cần deploy)
Vào **Quản trị → Plugin**, nhập tên và link raw script (http/https). Server sẽ tải script (tối đa 200KB), lưu vào secret gist, rồi load trong sandbox `vm` và mount route `/plugin/<plugin-id>/...`. Reload luôn đọc từ gist.

**Ngôn ngữ plugin: JavaScript / CommonJS** — không cần build, không dependency.

Script mẫu:
```js
module.exports = function (api) {
  api.get('/hello', (req, res) => res.json({ ok: true }));
  api.command('ping', async ({ interaction }) => {
    await interaction.editReply('pong'); // /plugin <ten>:ping (đã deferReply)
  });
  api.events.on('web:daily:claim', ({ userKey, reward }) => api.log(userKey, reward));
  api.plugins.expose('greet', ({ name }) => `Xin chào ${name}!`);
};
```

Có sẵn nhiều namespace: `core`, `plugin`, routes/commands, `events`, `plugins` (expose/call), `bot`, `web`, `coins`, `users`, `shop`, `services`, `link`, `gift`, `daily`, `format`, `http`, `kv`, `onUnload`.

📖 **Tài liệu đầy đủ (API + toàn bộ event `web:*` / `bot:*` + bảo mật):** [docs/PLUGINS.md](docs/PLUGINS.md).

Chỉ admin mới được cài/sửa plugin; sandbox chỉ để hạn chế, không phải hàng rào bảo mật tuyệt đối — hãy dùng nguồn script tin cậy.

### Liên kết admin
1. Đăng nhập web, vào **Hồ sơ**, copy token (token vẫn hiển thị sau khi liên kết; nếu hết hạn bấm **Reset token** và dùng token mới).
2. Trong Discord (tài khoản admin) gõ `/connect <token>`.
3. Mục **Quản trị** sẽ hiện trên dashboard; nếu đã bật 2FA, khi đăng nhập lại nhập thêm mã từ web hoặc `/2fa`.

Admin được xác định bởi `ADMIN_DISCORD_ID` (owner) hoặc bảng `admins` (cấp qua `/op`).

### Cookie dịch vụ nhanh
Vào **Quản trị → Cookie**, dán cookie lấy từ trang cung cấp dịch vụ (có thể dán cả chuỗi `.COOKIESECURITY=...` hoặc cả header `Cookie: ...`).
Server tự lưu vào bảng `kv` (key `meows_cookie`) dạng `.COOKIESECURITY=<cookie>`; **không cần tạo bảng mới**.
Cookie hết hạn chỉ cần cập nhật ở đây, không deploy lại. Dùng cho `/asynctas` và mục **Buy Device → Mua nhanh**.

### Proxy API (Render / WARP / Worker) — dùng chung
IP Render bị nhà cung cấp/Cloudflare chặn (`403 - Just a moment...`), nhưng **IP Cloudflare (WARP / Worker)** thì dùng được. Proxy này áp dụng cho:

- **Cloud Status**
- **Mua nhanh** ASYNCTAS (UGPhone 490 xu / UmoCloud 150 xu)
- **Mua UGPhone** qua Meows (`Buy Device` nút mua nhanh / Cloud Manager trial)

**Render không cài được `warp-cli`** (cần `NET_ADMIN` + `/dev/net/tun`), nhưng **chạy được WARP userspace bằng `wireproxy` ngay trong Render** — xem mục **C** bên dưới (không cần VPS). Cloudflare Worker vẫn là phương án dự phòng.

**A. Cloudflare Worker (khuyến nghị trên Render)**

Copy nội dung file [`cloudflare-proxy-worker.js`](./cloudflare-proxy-worker.js) → Cloudflare Dashboard → **Workers & Pages → Create Worker** → dán → Deploy. Worker chỉ forward tới `meows.vn` và `hanaminikata.com`, nên không thành open proxy.

Rồi dán URL Worker vào **Quản trị → Cookie → Proxy API**, hoặc set env:

```text
MEOWS_API_PROXY=https://xxx.your-subdomain.workers.dev
```

Nếu đặt secret `PROXY_KEY` trên Worker, set thêm `MEOWS_PROXY_KEY` trên Render để bot gửi header `x-proxy-key`.

**B. WARP userspace bằng `wgcf` + `wireproxy` (không cần TUN/NET_ADMIN)**

Cách này chạy được trên VPS thường, không cần `warp-cli`, không cần `/dev/net/tun`. Có sẵn script trong repo: [`scripts/warp-wireproxy.sh`](./scripts/warp-wireproxy.sh).

```bash
# Cài 2 binary (xem trang release):
#   https://github.com/ViRb3/wgcf/releases
#   https://github.com/pufferffish/wireproxy/releases
wgcf register --accept-tos
wgcf generate                       # ra wgcf-profile.conf ([Interface] + [Peer])

# Tạo wireproxy.conf = nội dung file trên + đoạn [Socks5], rồi chạy:
./scripts/warp-wireproxy.sh

# Kiểm tra:
curl -x socks5h://127.0.0.1:1080 https://meows.vn/api/cloud-status
```

Nếu expose ra ngoài cho Render kết nối:

```bash
WARP_SOCKS_BIND=0.0.0.0 \
WARP_SOCKS_USER=proxyuser \
WARP_SOCKS_PASS='pass-khong-co-dau-cach' \
./scripts/warp-wireproxy.sh
```

Rồi set trên Render:

```text
MEOWS_API_PROXY=socks5h://proxyuser:pass-khong-co-dau-cach@IP_VPS:1080
```

VPS/script này **phải chạy 24/7** (dùng `systemd` hoặc Docker `restart: always`). WARP profile (`wgcf-profile.conf`) chứa private key → đã nằm trong `.gitignore`, không commit.

Nếu vẫn dùng `warp-cli` (cần TUN) thì proxy mode mặc định là `127.0.0.1:40000`.

**C. Chạy WARP thẳng trong Render (không VPS, không TUN)**

Script: [`scripts/render-start.sh`](./scripts/render-start.sh). Nó tự tải `wireproxy`, dựng cấu hình từ profile, mở SOCKS5 `127.0.0.1:1080`, rồi mới chạy bot.

1. Tạo profile **1 lần ở máy bạn**: `wgcf register --accept-tos && wgcf generate` → ra `wgcf-profile.conf`.
2. Encode: `base64 -w0 wgcf-profile.conf` → dán làm secret Render `WGCF_PROFILE_B64`.
3. Render → Service → Settings:
   - **Build Command**: `npm install`
   - **Start Command**: `bash scripts/render-start.sh`
   - Env: `RENDER_WARP=1`, `WGCF_PROFILE_B64=<chuỗi base64>`

Script sẽ **health check qua chính SOCKS5** trước khi bật proxy:

- Tunnel OK → tự set `MEOWS_API_PROXY=socks5h://127.0.0.1:1080`, chain Meows (mua nhanh + fallback VSPhone khi chưa có key chính chủ) hiện `· warp`; VMOS/VSPhone Cloud Status đi thẳng API chính chủ.
- Không handshake được (Render chặn UDP ra cổng WireGuard) → tự bỏ proxy, bot chạy bình thường với chain cũ (Worker → direct → reader). **App không bao giờ treo vì WARP.**

Muốn tự đăng ký WARP ngay trên Render (không cần secret) thì thêm `WGCF_AUTO_REGISTER=1` — nhưng mỗi deploy sẽ ra identity mới, không khuyến khích.

**Cách ly**: `wireproxy` là userspace, **không sửa routing table**. Nên chỉ request nào dùng `SocksProxyAgent` mới đi WARP — ở đây là luồng mua nhanh + fallback Meows. Discord gateway, Supabase, web UI, gift code... vẫn đi IP Render bình thường. VMOS/VSPhone Cloud Status gọi `https://api.vmoscloud.com` / `https://api.vsphone.com` trực tiếp, không qua WARP. Hanami mặc định **không** đi WARP; bật nếu cần: `HANAMI_USE_PROXY=1`.

Ưu tiên env: `MEOWS_API_PROXY` → `MEOWS_STATUS_PROXY` → ô trong DB → gọi trực tiếp.

**Mua máy dùng chung chain với status**: `worker`/`warp` → `direct` (**không dùng `www`**, vì API mua chỉ có trên domain chính và `www` dễ trả 404). Chỉ retry khi bị Cloudflare chặn (403/Just a moment), Worker trả 404 (bản cũ/sai route) hoặc lỗi mạng; **không retry sau khi API đã trả response hợp lệ** để tránh mua trùng/trừ coin trùng. Reader proxy chỉ dùng cho GET (status), không dùng cho POST mua hàng. Thông báo lỗi sẽ kèm `[nguồn: ...]` và danh sách các nguồn đã thử.

Ô thời gian chung của Cloud Status hiện `worker` / `warp` / `www` / `proxy` tương ứng nguồn Meows đang dùng (chỉ còn ý nghĩa với mua nhanh/fallback); phần VMOS/VSPhone có đồng hồ `checkedAt` và nguồn API riêng trong dữ liệu trạng thái.

## Biến môi trường
Xem `.env.example`. Các biến quan trọng: `DISCORD_TOKEN`, `ADMIN_DISCORD_ID`,
`SUPABASE_URL`, `SUPABASE_KEY`, `RENDER_DOMAIN`, `GITHUB_TOKEN`, `CTVM_API_KEY` (x-api-key của API claim VMOS; có thể lưu trong Admin → Cookie, `CTVM_URL` tuỳ chọn), `HANAMI_TOKEN`, `LINK4M_API_KEY`, `LAYMA_TOKEN`, `BBMKTS_API_TOKEN` (hoặc alias `VUOTNHANH_API_TOKEN`), `MEOWS_API_PROXY` / `MEOWS_STATUS_PROXY` (tuỳ chọn, Worker hoặc SOCKS5/WARP, chỉ ảnh hưởng VSPhone/mua nhanh), `MEOWS_PROXY_KEY` (tuỳ chọn, secret của Worker), `VMOS_ACCESS_KEY` / `VMOS_SECRET_KEY` (bắt buộc để Cloud Status đọc tồn trial VMOS Cloud), `ANNOUNCEMENT_CHANNEL_ID` / `ANNOUNCEMENT_WEBHOOK_URL` (thông báo toàn server; ưu tiên channel ID, mặc định `1583870901051596870` khi bỏ trống, fallback webhook). VSPhone Cloud Status dùng Meows, không cần key riêng.

## Bảo mật
- Token GitHub/Hanami/CTVM chỉ nằm ở server, không bao giờ gửi xuống trình duyệt.
- Mật khẩu web hash bằng `scrypt`; session lưu dạng hash SHA-256 trong DB, cookie `HttpOnly`.
- Mọi thao tác coin/shop/admin đều kiểm tra quyền phía server.
- **Không commit file `.env`** (đã có trong `.gitignore`). Nếu token từng bị lộ, hãy thu hồi và tạo token mới.
