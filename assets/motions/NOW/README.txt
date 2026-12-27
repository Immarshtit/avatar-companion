Place optional per-state looping motion files in this folder (assets/motions/NOW/).
The avatar-companion side panel automatically detects and plays them.

여기에 상태별 반복 모션 파일을 넣어두면 아바타 컴패니언(avatar-companion) 사이드 패널이 자동으로 인식해 재생합니다.

Supported filenames / 지원 파일명 (priority: .mp4 > .webm > .webp > .gif > .png > .jpg > .jpeg):
- idle.*      : Default resting motion / 대기(아이들) 모션 (recommended)
- working.*   : Active thinking or tool execution / 작업·생각 중 모션 (recommended)
- waiting.*   : Waiting for user answer or background task / 답변·백그라운드 대기 모션 (optional)
- celebrate.* : Turn completed successfully / 작업 완료 축하 모션 (recommended)
- waking.*    : Returning after idle timeout / 장시간 대기 후 깨어남 모션 (optional)

Recommended specs / 권장 사양:
- Aspect ratio / 비율: 1:1 square (cropped inside a circular frame)
- Total size / 합계 용량: keep combined active motions under ~5.6 MiB so the embedded MCP App HTML stays within the 9 MiB panel cap (10 MiB host limit).
- Optional base portrait: place `assets/avatar-base.png` to override the default `assets/logo.png` fallback.
- Apply changes / 적용: reload motions from the panel ("모션 다시 읽기" / "지금 다시 불러오기") or reopen the side panel.
