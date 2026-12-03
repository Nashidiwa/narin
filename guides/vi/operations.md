# Lệnh Vận hành & Triển khai

> Ở phiên bản `v1.0.0`, bảng theo dõi hoàn toàn **chỉ đọc**. Mọi thao tác thay đổi trạng thái được thực hiện qua lệnh xác định trên CLI, Discord hoặc `POST /api/commands`.

## 1. Lệnh Slash Xác định (0 Token LLM)

- `/status [task_id|project_id]` — Tổng hợp 9 trạng thái tác vụ chuẩn.
- `/quota` — Kiểm tra trạng thái sẵn sàng tài khoản máy trạm, thời gian chờ và hạn mức theo giờ.
- `/resume <task_id>` — Đưa tác vụ bị dừng trở lại hàng đợi và đặt lại bộ đếm vòng lặp.
- `/cancel <task_id>` — Hủy tác vụ đang hoạt động một cách an toàn.
- `/approve deploy <outbox_id>` — Phê duyệt triển khai production `narin_ops_action` (`AWAITING_APPROVAL -> PENDING`).
- `/approve github_external_pr <outbox_id> <sha_prefix> [--ack-tainted]` — Phê duyệt PR ra kho mã nguồn ngoài (`R2-9`).
- `/approve precedent <proposal_id>` — Phê duyệt tiền lệ mới vào `principles.md`.

## 2. Cổng Chuyển Tiếp Staging lên Prod (`FORK-6` Phương án A)

1. Lượt xử lý sạch (không bị taint) chạy `staging_smoke` và `ops_stage_deploy` tại `/opt/apps/<app_id>/releases/<sha>`.
2. `verify_release` kiểm tra phần đầu bằng chứng 512 byte tại offset 0 (`exit_code: 0`).
3. Lệnh chuyển production chờ ở trạng thái `AWAITING_APPROVAL` đến khi có `/approve deploy <outbox_id>` (trừ trường hợp bản vá thuộc `autoPromotePatchApps` trên lượt sạch).
4. `narin-ops promote-prod` kiểm tra sức khỏe trong `30s` và tự động hoàn nguyên `current -> previous` nếu kiểm tra sau chuyển đổi thất bại.
