# 📷 Quét Đáp Án Màn Hình PC (Standalone PWA cho iPhone / Android)

Ứng dụng web di động **độc lập 100% (không cần bật máy tính, không cần máy chủ backend)**, host miễn phí trên **GitHub Pages** với **HTTPS chuẩn** cho Safari iPhone.

## ✨ Tính năng nổi bật
- **Chạy độc lập hoàn toàn trên iPhone (Wi-Fi hoặc 4G/5G)**:
  - Lưu trữ kho câu hỏi & đáp án Excel/CSV bền vững ngay trên bộ nhớ máy iPhone (**IndexedDB**).
  - Bố cục **Camera Toàn Màn Hình + Thẻ Đáp Án Nổi HUD ở đáy**, tối ưu thao tác 1 tay.
  - Hỗ trợ **Chụp nhanh 1 chạm (⚡)** và **Quét liên tục thông minh (🔄 Auto)** tự phát hiện khi đổi câu hỏi mới trên màn hình PC.
- **Xóa sọc màn hình PC (De-Moiré) ngay trên trình duyệt**:
  - Tách không gian màu YCbCr khử sọc cầu vồng RGB + triệt tiêu sọc quét ngang tuần hoàn + lọc Bilateral bảo toàn cạnh chữ + cân bằng sáng chống chói + tăng nét chữ.
  - Có nút xem so sánh **Trước / Sau** khi xóa sọc.
- **Khớp câu hỏi ≥ 90% & Chống đảo đáp án**:
  - Tự loại bỏ số thứ tự câu, tính độ khớp chặt chẽ ≥ 90%.
  - So sánh nội dung đáp án đúng trong kho gốc với các phương án A/B/C/D đọc được trên PC → hiển thị ngay **`PC: CHỌN C`** kèm cảnh báo **`🔀 Đã đảo (gốc A)`** và phần đầu câu hỏi/đáp án rút gọn.
- **Tra cứu Ảnh & File PDF trực tiếp trên iPhone**:
  - Đọc **toàn bộ các sheet** trong file Excel (`.xlsx`, `.xls`), CSV (`.csv`), JSON bằng **SheetJS** tích hợp sẵn; tự động **lọc và gộp các câu trùng nhau cả câu hỏi lẫn đáp án** giữa các sheet và giữa nhiều file tải lên.
  - Tra cứu hàng loạt file `.pdf` bằng **PDF.js** (PDF văn bản chạy tức thì offline không tốn API; PDF ảnh scan tự động gửi AI Vision).

## 🚀 Đưa lên GitHub Pages và cài lên iPhone (3 bước)
1. Tạo repository trống trên GitHub (ví dụ: `pc-answer-scanner`) và push toàn bộ thư mục này lên nhánh `main`.
2. Vào **Settings → Pages → Build and deployment**:
   - **Source**: `Deploy from a branch`
   - **Branch**: `main` / `/ (root)` → bấm **Save**.
3. Sau ~1 phút, mở link `https://<username>.github.io/<ten-repo>/` trên **Safari iPhone**:
   - Bấm **Chia sẻ (Share) → Thêm vào Màn hình chính (Add to Home Screen)** để cài như app iOS thật.
   - Mở **📚 Nguồn** để nạp file Excel/CSV đáp án (hoặc bấm **⚡ Nạp bộ mẫu**).
   - Mở **⚙️ Cài đặt** để dán **Gemini API Key** (lấy miễn phí tại `aistudio.google.com/apikey`) và bắt đầu quét!
