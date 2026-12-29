# Work Order — LinMuse.ai Design Playbook Compliance Pass

## 1. Objective & Scope
Bring `venuspcs/linmuse` (Electron Linux desktop client) into full 14-point Design Playbook compliance while preserving every existing feature (onboarding wizard, permissions toggles, pairing, sudo prompt, audit log). Note: Muse/Doc was paused by Richard on Dec 26, 2026; this PR keeps the public repository aligned with the rest of the suite.

## 2. Design System Alignment
- Apple HIG, Material Design 3, Fluent 2, IBM Carbon, Atlassian Design System, and Ant Design.
- Unitless `line-height` tokens so 200% text scaling never overlaps.
- Standardized `#themeToggle` label (`"Dark Mode"` in Light, `"Light Mode"` in Dark).
- `overflow-x: clip` and `prefers-reduced-motion: reduce`.

## 3. Target Files
- `ui/styles.css`, `ui/index.html`, `ui/app.js`
- `docs/WORK-ORDER-DESIGN-PLAYBOOK.md`
- `docs/screenshots/design-playbook-gate/`

## 4. Verification Plan
- `node tests/smoke-daemon.js`
- 14-point Design Playbook visual gate via headless Chrome CDP (Light & Dark at 320px/400% zoom, 375px, 768px, 1280px, 1440px, 200% text scaling, keyboard focus).
- Secrets scan + README Sponsor CTA check.

## 5. Rollback & Release Policy
Branch `design-playbook-redesign`, PR only — no merge or release without Richard's approval.
