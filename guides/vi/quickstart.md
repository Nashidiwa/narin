# Khởi động nhanh & Truy cập Loopback

> Narin `v1.0.0` chạy trên Node.js 24 LTS trong giới hạn VPS `< 1 GB RAM` (`MemoryHigh=200M`, `MemoryMax=256M`, `--max-old-space-size=128 --optimize-for-size`).

## 1. Trình hướng dẫn Cài đặt Ban đầu

Chạy trình hướng dẫn CLI để tạo `narin.yaml` (`0640`), `.env` (`0600`), `ipc.token` (`0600`) và các tệp cấu hình `systemd`:

```bash
node dist/app/cli.js setup --lang vi --out-dir /etc/narin
```

## 2. Khởi chạy Dịch vụ

Kích hoạt socket đặc quyền `narin-ops` trước, sau đó khởi chạy daemon chính:

```bash
sudo systemctl enable --now narin-ops.socket
sudo systemctl enable --now narin.service
```

## 3. Mở Bảng Theo Dõi An Toàn

Giao diện đồng hành chỉ lắng nghe trên `127.0.0.1` (hoặc IP Tailscale Serve được phép). Mọi cấu hình HTTP thuần trên `0.0.0.0` đều bị từ chối khi khởi động.

- **Đường hầm SSH:** `ssh -L 8443:127.0.0.1:8443 operator@your-vps`
- **Địa chỉ cục bộ:** [http://127.0.0.1:8443/dashboard](/dashboard)
- **Kiểm tra trạng thái:** [http://127.0.0.1:8443/health](/health)
