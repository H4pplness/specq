# specq

[English](README.md) · **Tiếng Việt**

Skill cho Claude Code để phát triển tính năng theo quy trình **spec → queue → e2e khóa → dev → QA**. Agent brainstorm với bạn, viết spec chuẩn, rồi tự chạy từng task trong hàng đợi. Test e2e được viết **trước** khi có code, sau đó bị **khóa**, nên agent không thể sửa test cho dễ pass. Mỗi task chỉ được đóng khi một subagent QA độc lập đã kiểm tra lại bằng thao tác tay.

```
Bạn: "làm tính năng X"
  │
  ▼ Phase 1: tương tác với bạn
Brainstorm → spec.md (EARS + Gherkin + API/UI contract) → bạn duyệt → vào queue
  │
  ▼ Phase 2: tự động, lặp đến khi queue rỗng
┌─ Subagent E2E Writer viết Playwright test (50% API / 50% UI)
│    test phải FAIL đúng lý do → khóa (sha256 + hook)
│  Agent chính code → e2e của task green → toàn bộ e2e green
│  Subagent QA mới thao tác tay trên browser/API thật + review diff
│    PASS → đóng task │ FAIL → sửa tiếp (tối đa 3 vòng) → blocked
└─ task tiếp theo
```

## Tính năng chính
- **Chuẩn spec để test viết được trước code.** Requirement viết theo EARS (`WHEN … THE SYSTEM SHALL …`), tiêu chí chấp nhận viết theo Gherkin, mỗi tiêu chí gắn tag `@api` hoặc `@ui`. Spec có thêm *API contract* (endpoint, payload, status code, lỗi) và *UI contract* (role và tên hiển thị của từng phần tử, câu thông báo chính xác).
- **Test bị khóa thật.** Hook `PreToolUse` chặn mọi lệnh sửa file test đã khóa, kể cả qua shell (`sed -i`, `>`, `Set-Content`, `git checkout`…). Ngoài ra, mỗi lần chạy test đều kiểm lại sha256, nên file bị sửa, thêm hay xóa đều bị phát hiện. Nếu test sai thì phải đi qua quy trình *TEST_DISPUTE*: agent dev không bao giờ tự sửa test.
- **Tỉ lệ 50/50 API/UI** và liên kết test ↔ tiêu chí chấp nhận được CLI kiểm tra tự động. Test bị cấm dùng `skip`/`only`, `waitForTimeout` và assertion có điều kiện.
- **Không có "xong" nếu thiếu bằng chứng.** Chỉ được chuyển sang QA khi toàn bộ e2e green trên *đúng* phiên bản code hiện tại (fingerprint git). Chỉ được đóng task khi QA báo PASS và code không đổi kể từ lúc QA bắt đầu.
- **Tiếp tục được khi bị gián đoạn.** `specq resume` cho biết task đang dở ở bước nào và việc cần làm tiếp. Nhật ký brainstorm và các mốc từng bước được lưu ra file. Lease theo phiên ngăn hai phiên Claude cùng chạy một queue.
- **Tiết kiệm token.** Log test ghi ra file, CLI chỉ in tóm tắt. Subagent nhận đường dẫn thay vì nội dung file và trả báo cáo cố định tối đa 15 dòng.

## Cài đặt

**Cách 1: Plugin Claude Code (khuyên dùng, hook khóa test tự bật)**
```
/plugin marketplace add H4pplness/specq
/plugin install specq@specq
```

**Cách 2: npx skills**
```bash
npx skills add H4pplness/specq -a claude-code -g
```
Với cách này, bạn tự bật hook bằng cách gộp nội dung [`skills/specq/hooks/settings.example.json`](skills/specq/hooks/settings.example.json) vào `.claude/settings.json` của project.

**Cách 3: Copy thủ công**
```bash
git clone https://github.com/H4pplness/specq
cp -r specq/skills/specq ~/.claude/skills/specq
```
Hook bật giống cách 2.

**Yêu cầu:** Node ≥ 18, git, và Playwright trong project đích. Agent sẽ hỏi trước khi cài Playwright.

## Sử dụng
Trong project của bạn, chỉ cần nói với Claude:
```
Làm tính năng cho phép user tạo todo
```
hoặc gọi `/specq`. Agent sẽ:
1. Khởi tạo `.specq/` và cấu hình lệnh test, URL của app (chỉ ở lần đầu).
2. Đọc code, hỏi tối đa 5 câu (mỗi câu có sẵn phương án mặc định), rồi viết spec và đưa bạn duyệt.
3. Sau khi bạn duyệt, tự chạy hết queue và chỉ dừng hỏi khi gặp spec mơ hồ hoặc thao tác rủi ro (xóa dữ liệu, push, deploy…).

Bị ngắt giữa chừng? Mở lại và nói *"tiếp tục queue"*. Agent sẽ chạy `specq resume` để làm tiếp đúng chỗ.

## Cấu trúc trong project đích
```
.specq/
  config.json            test_cmd, start_cmd, base_url, api_base_url, ratio_tolerance, max_qa_rounds…
  queue.json             thứ tự và trạng thái task
  locks.json             sha256 của các file đã khóa
  tasks/<id>/
    spec.md              spec đã duyệt
    brainstorm.md        nhật ký brainstorm
    log.md               transition, checkpoint, quyết định, tranh chấp
    qa-report.r<N>.md    báo cáo QA từng vòng
e2e/
  _support/              fixture, helper dùng chung (bị khóa)
  <id>/api/*.spec.ts
  <id>/ui/*.spec.ts
```

## CLI
Agent gọi CLI này; bạn cũng có thể dùng trực tiếp: `node <skill>/scripts/specq.mjs <cmd>`

| Lệnh | Tác dụng |
|---|---|
| `init` | Tạo `.specq/` |
| `resume` | Tóm tắt trạng thái và việc cần làm tiếp |
| `new <id> "<title>"` | Tạo khung spec.md và brainstorm.md |
| `lint <id>` | Kiểm tra spec (EARS, Gherkin, 50/50, contract) |
| `add <id>` | Đưa vào queue (cần lint sạch và `status: approved`) |
| `next` / `list` | Task tiếp theo / toàn bộ task |
| `set <id> <status>` | Chuyển trạng thái (có kiểm tra điều kiện) |
| `step <id> <checkpoint>` | Ghi mốc dispatch/report của subagent |
| `check <id>` | Kiểm tra liên kết test ↔ AC, tỉ lệ, pattern bị cấm |
| `lock` / `unlock` / `verify-lock` | Khóa, mở khóa (kèm lý do), xác minh test |
| `run <id\|all> [--expect-red]` | Chạy test, in tóm tắt, ghi log đầy đủ ra file |
| `claim` / `release` | Lease của queue |

## Cấu trúc repo
```
.claude-plugin/          plugin.json, marketplace.json
hooks/hooks.json         hook khóa test (tự bật khi cài dạng plugin)
skills/specq/
  SKILL.md               orchestrator: luật cứng, các phase, state machine
  agents/                prompt cho subagent E2E Writer và QA Verifier
  references/            brainstorm, chuẩn spec, chuẩn e2e, kỷ luật output
  templates/             spec.md, brainstorm.md
  scripts/specq.mjs      CLI (không có dependency)
  hooks/                 guard-locked-tests.mjs, settings.example.json
```

## Tham khảo
Thiết kế tổng hợp ý tưởng từ:
- [obra/superpowers](https://github.com/obra/superpowers): hard gate ở bước brainstorm, mỗi task một subagent mới, ledger, verification-before-completion.
- [garrytan/gstack](https://github.com/garrytan/gstack): chia vai, QA trên browser thật, không làm yếu test.
- [JuliusBrussee/caveman](https://github.com/JuliusBrussee/caveman): kỷ luật output ngắn gọn.
- [Kiro specs (EARS)](https://kiro.dev/docs/specs/), [Gherkin](https://cucumber.io/docs/gherkin/reference/), [Playwright best practices](https://playwright.dev/docs/best-practices).
