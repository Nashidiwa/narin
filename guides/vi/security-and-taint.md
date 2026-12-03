# Bảo mật, Taint & AGPL-3.0

> Narin áp dụng bảo vệ đa lớp trên SQLite, lọc SSRF khi kết nối ra ngoài, cách ly `tainted_context` và phân tách đặc quyền `narin-ops`.

## 1. Cách ly Đơn điệu `tainted_context`

- Khi đọc trang web (`web_fetch`), kết quả tìm kiếm (`web_search`), issue/PR trên GitHub (`github_read_thread`) hoặc nhật ký ứng dụng (`ops_logs`), hệ thống chốt `tasks.tainted_context = 1` và bọc nội dung trong `<untrusted_external_content>`.
- Khi đã bị đánh dấu taint, mọi công cụ có `allowedWhenTainted: false` (`ops_stage_deploy`, `ops_promote_prod`, `github_create_pr`, `github_merge_pr`) đều bị chặn bằng `SecurityError`.
- `verify_release` chỉ xác minh tính toàn vẹn bằng chứng và **không bao giờ** xóa trạng thái `tainted_context`.

## 2. Phân tách Đặc quyền & Bảo vệ Tiến trình Chính

- `narin.service` chạy không có quyền `sudo`. Chỉ 6 lệnh con được phép (`status`, `logs`, `restart`, `stage-deploy`, `promote-prod`, `rollback-prod`) đi qua `/run/narin-ops/ops.sock`.
- Mọi thao tác thay đổi nhắm vào `narin*` hoặc `narin-ops*` đều bị phủ quyết tuyệt đối.

## 3. GNU AGPL-3.0 Điều 5(d) & Điều 13

- Mọi phản hồi `/api/*`, `/mcp` và `/dashboard/*` đều đính kèm tiêu đề `Link: <<sourceUrl>>; rel="source"`.
- Toàn văn giấy phép được phục vụ tại [`/license`](/license) và thông tin mã nguồn tương ứng tại [`/source`](/source).
