# JARVIS V2 — Missing Features Implementation Plan

**Current State**: V2.1 (Linux Computer Control) partially working; V2.2–V2.6 not implemented. Based on spec at `JARVIS_V2_SPEC.md` and actual code inspection.

---

## Summary of Implementation Status

| Module | Spec Status | Actual Status | Gap |
|--------|-------------|---------------|-----|
| **V2.1 Linux Computer Control** | Critical, 3-4 weeks | **Partial** - AT-SPI2, D-Bus, input (libei/ydotool/xdotool), OCR, verification, tools registered | Missing: end-to-end click/type acceptance (Batch 9), `linux_act`, `linux_locate`, `linux_windows` tools |
| **V2.2 Browser Intelligence** | Critical, 3-4 weeks | **Partial** - Basic DOM extraction, CDP automation (no Playwright) | Missing: Playwright integration, authenticated sessions, form handling, browser tool replacements |
| **V2.3 Verification & Recovery** | Critical, 2-3 weeks | **Partial** - Only in `computer-control/verification.mjs` | Missing: General `sidecar/verification/` module, Agent Core integration, audit logger, recovery strategies |
| **V2.4 Skills & Workflow Learning** | High, 3-4 weeks | **Partial** - Registry only | Missing: Recording engine, replay engine, template args, versioning, built-in skills |
| **V2.5 Semantic Memory** | High, 2-3 weeks | **Not started** - File-based `store.mjs` only | Missing: SQLite + FTS5 schema, MemoryService, consolidation, vector search, migration |
| **V2.6 Proactive Assistance** | Later | **Scaffolding only** - TaskScheduler | Missing: Background monitoring, scheduled skills, pattern learning, notifications |

---

## Detailed Missing Work by Phase

### Phase 1: Complete V2.1 Linux Computer Control (Critical)

**Missing Tools** (spec §5.1, §12):
- [ ] `linux_act` — Click/type/send keys via AT-SPI2 element + input sim
- [ ] `linux_locate` — Find element by criteria (role, name, states, ancestor)
- [ ] `linux_windows` — List windows with bounds, app, states (via AT-SPI2)
- [ ] `linux_list_windows` / `linux_list_apps` / `linux_find_element` — Already referenced in prompt but not registered

**Integration**:
- [ ] Wire `linux_*` tools into `tools.mjs` with proper permission metadata (`desktop_control` level)
- [ ] Ensure `desktop_click`/`desktop_type`/`desktop_key` work via Linux backend
- [ ] End-to-end acceptance test: click/type in real app on Wayland (Batch 9)

**Dependencies**: `ydotool`, `libei` (via `roamies-input` helper), `tesseract`, `@dbus/atspi` (dbus-next)

---

### Phase 2: V2.2 Browser Intelligence with Playwright (Critical)

**Current**: CDP-only automation in `browser-intelligence/automation.mjs`  
**Spec Requirement**: Playwright (Chromium) with persistent profiles (§5.2, ADR-004)

**Missing Modules** (`sidecar/browser-intelligence/`):
- [ ] `playwright-adapter.ts` — Browser lifecycle, contexts, user data dir
- [ ] `browser-session.ts` — Session management, authenticated origins
- [ ] `form-handler.ts` — Fill, submit, validate forms
- [ ] `verification.ts` — Browser-specific verification conditions
- [ ] `browser-use-planner.ts` — Optional planning layer

**Tool Replacements** (spec §12):
- [ ] `browser_open` → Playwright navigation + verification
- [ ] `browser_read_page` → Playwright DOM/AX inspection
- [ ] `browser_navigate` → Playwright goto/wait
- [ ] `browser_read_respan_authenticated` → Persistent profile cookies

**Acceptance**: Persistent profile survives restart; fill login form → submit → verify success

**Dependencies**: `playwright`, `zod` (add to package.json)

---

### Phase 3: V2.3 Verification & Recovery Loop (Critical)

**Current**: Only `computer-control/verification.mjs` (desktop-only)  
**Spec Requirement**: General `sidecar/verification/` module (§5.3)

**Missing Modules** (`sidecar/verification/`):
- [ ] `verification-service.ts` — `executeWithVerification`, `verify`, `recover`
- [ ] `recovery-engine.ts` — Retry, alternate tool, alternate approach, escalate, abort
- [ ] `audit-logger.ts` — JSONL to `~/.local/share/littleboy/audit/<sessionId>.jsonl`

**Condition Types** (all 7):
- [ ] `file_exists`, `file_contains` — fs.stat + read
- [ ] `element_visible`, `text_present` — Playwright/AT-SPI2
- [ ] `url_matches` — Playwright `page.url()`
- [ ] `command_succeeds` — Exit code 0
- [ ] `custom` — User-provided async function

**Integration**:
- [ ] Wrap `executor.executeStep` → `executeWithVerification` (opt-in per tool, default on for `sensitive`+`administrative`)
- [ ] Idempotency keys + deduplication in tool metadata
- [ ] Cancellation + partial results preservation
- [ ] Audit log export: `jarvis audit export --format json|csv|sarif`

**Dependencies**: `pino`, `better-sqlite3` (for audit)

---

### Phase 4: V2.4 Skills & Workflow Learning (High)

**Current**: `skills/registry.mjs` (basic register/execute/persist)  
**Spec Requirement**: Full skill lifecycle (§5.4)

**Missing Modules** (`sidecar/skills/`):
- [ ] `skill-manifest.ts` — Zod schema validation (spec §5.4.1)
- [ ] `recording-engine.ts` — Capture user actions + tool calls (overlay `inkEvents.userClick` + sidecar tool calls)
- [ ] `replay-engine.ts` — Replay with verification (uses VerificationService)
- [ ] `verification.ts` — Skill-specific verification conditions

**Features**:
- [ ] Template args: `{{input.x}}` substitution (partially in registry)
- [ ] Versioning + active version switching
- [ ] Recording flow: Start → capture → stop → generate manifest → save to `~/.local/share/littleboy/skills/<name>/manifest.json`
- [ ] Built-in skills: `web_research`, `file_organize`, `code_review` (spec §5.4.4)

**Skill as Tool**:
- [ ] Each registered skill → `skill_<name>` tool
- [ ] Permission level = max of required permissions
- [ ] Verification = skill's `verificationConditions`
- [ ] Recovery = skill's `recoveryStrategy`

**Dependencies**: V2.1, V2.2, V2.3, `zod`

---

### Phase 5: V2.5 Semantic Memory with SQLite (High)

**Current**: File-based `store.mjs` (`~/.gg/sidekick.json`, `~/.gg/sessions/`)  
**Spec Requirement**: SQLite + FTS5, optional vectors (§5.5, ADR-003)

**Missing Modules** (`sidecar/memory/sqlite/`):
- [ ] `schema.sql` — Tables: `memories`, `memories_fts`, `memory_links`, `consolidation_runs` (spec §5.5.1)
- [ ] `memory-service.ts` — CRUD, search (FTS5), vector search (opt-in), consolidation
- [ ] `consolidation.ts` — Daily pipeline: episodes→facts, dedup facts, version procedures
- [ ] `vector-search.ts` — `sqlite-vec` + remote embeddings (OpenRouter `text-embedding-3-small`)

**Memory Types & Consolidation** (spec §5.5.3):
- [ ] `fact` — Deduplicate by content hash; merge conflicts with LLM
- [ ] `episode` — Keep raw; summarize into facts
- [ ] `procedure` — Version; deprecate old
- [ ] `preference` — Latest wins; history kept
- [ ] `commitment` — Track fulfillment; auto-expire

**Migration**:
- [ ] Migration script: file-based store → SQLite (spec §10.2 step 5)
- [ ] Config `memory.backend: "sqlite" | "file"` with default to SQLite for new installs

**Context Adapter** (spec §6.3):
- [ ] `MemoryContextAdapter` for `prepareContext` in `agentcore/context.mjs`

**Dependencies**: `better-sqlite3`, `sqlite-vec` (optional)

---

### Phase 6: V2.6 Proactive Assistance (Later)

**Current**: `proactive/scheduler.mjs` (basic in-process timer)  
**Spec Requirement**: Background monitoring, scheduled skills, pattern learning, notifications

**Missing**:
- [ ] Background monitoring → suggestions
- [ ] Scheduled skills (cron-like, via `node-cron`)
- [ ] Cross-session pattern learning
- [ ] Notification integration (desktop notifications)
- [ ] In-process consolidation scheduler (spec §5.5.2: `scheduleConsolidation(cron: string)`)

**Dependencies**: V2.5

---

## Cross-Cutting Concerns

### Rebranding Completion (Ongoing)
- [ ] Replace all `Roamies`/`Little Boy`/`ROAMIES_*`/`roamies-*` identifiers with `JARVIS V2`/`jarvis_v2`/`JARVIS_*`
- [ ] Update UI strings, env vars, paths, data locations
- [ ] `tauri.conf.json`: Already `productName: "JARVIS V2"`, `identifier: "ai.jarvis.v2"`
- [ ] Sidecar package: Already `jarvis-v2-sidekick`

### Security & Safety
- [ ] Extend `safety.mjs` for browser/desktop boundaries (spec §5.6.2)
- [ ] App allowlist for AT-SPI2, input simulation rate limits
- [ ] Skill manifest declares required tools/permissions → validated against Agent Core router
- [ ] Audit trail: every tool call, approval, verification, recovery logged

### Performance Budgets (spec §9.4)
- [ ] Sidecar startup < 2s
- [ ] Tool routing < 50ms
- [ ] Verification (observe) < 500ms
- [ ] Browser launch (cold) < 3s, (warm) < 500ms
- [ ] AT-SPI2 tree walk < 200ms
- [ ] Memory search (FTS5) < 50ms, (vector) < 100ms
- [ ] RAM (idle) < 300 MB, (active browser) < 800 MB

### Testing (spec §9)
- [ ] Unit tests per module (target coverage in spec §9.1)
- [ ] Integration tests for web research, file organization, code review, skill recording, verification, memory consolidation
- [ ] E2E tests: smoke, voice, desktop, browser, skill commands

---

## Dependency Graph (New Dependencies to Add)

| Package | Purpose | Phase |
|---------|---------|-------|
| `playwright` | Browser automation (Chromium) | V2.2 |
| `better-sqlite3` | SQLite embedded DB | V2.3, V2.5 |
| `sqlite-vec` | Vector search extension (optional) | V2.5 |
| `pino` | Structured logging (audit) | V2.3 |
| `node-cron` | In-process scheduler | V2.5, V2.6 |
| `zod` | Schema validation (already in deps) | V2.4 |

**System Dependencies** (Linux):
- `ydotool` + `ydotoold` (input fallback)
- `tesseract` + `tesseract-langpack-eng` + `tesseract-langpack-ara` (OCR)
- `at-spi2-core` (accessibility)
- `libei` (via `roamies-input` helper, built from `src-tauri/input-linux`)

---

## Implementation Order (Recommended)

1. **V2.1 Completion** — Finish `linux_*` tools, end-to-end acceptance
2. **V2.2 Playwright** — Replace CDP with Playwright, implement browser tool replacements
3. **V2.3 Verification** — General module + Agent Core integration + audit logger
4. **V2.4 Skills** — Registry enhancement, recording, replay, built-in skills
5. **V2.5 Memory** — SQLite schema, service, consolidation, migration
6. **V2.6 Proactive** — Background monitoring, scheduled skills, notifications

**Parallelization**: V2.2 can start after V2.1.1 (AT-SPI2 adapter). V2.3 can parallelize with V2.1/V2.2. V2.4 requires V2.1-V2.3 stable. V2.5 can parallelize with V2.4.

---

## Open Questions (from Spec §11)

| # | Question | Status |
|---|----------|--------|
| 1 | Input simulation: libei vs ydotool | **Decided** — libei via portal first, ydotool fallback (§5.1.3) |
| 2 | Browser profile isolation: per-task vs persistent | **Hybrid** — Persistent default + ephemeral per-task |
| 3 | Vector embeddings: local vs remote | **Remote only** — OpenRouter `text-embedding-3-small`, opt-in |
| 4 | Skill recording: overlay vs sidecar | **Both** — Overlay for user actions, sidecar for tool calls |
| 5 | Audit log format: JSONL vs SQLite | **JSONL for audit**, SQLite for memory |
| 6 | Consolidation schedule: cron vs systemd vs in-process | **In-process** — `node-cron`, configurable |
| 7 | Verification default: all tools vs opt-in | **Opt-in per tool**, default on for `sensitive`+`administrative` |

---

## Validation Checklist (Spec §13)

Before implementation begins, confirm:
- [ ] Architecture direction: Preserve Agent Core, evolve not replace
- [ ] Linux Computer Control: AT-SPI2 + ydotool/libei approach
- [ ] Browser Intelligence: Playwright with persistent profiles
- [ ] Verification Loop: Execute→Observe→Verify→Recover as standard
- [ ] Skills: Internal registry, recording, replay with verification
- [ ] Memory: SQLite + FTS5, optional vectors via remote API
- [ ] Security: Extended permission model, audit logging
- [ ] Roadmap: V2.1–V2.5 sequence and parallelization
- [ ] Dependencies: Playwright, @dbus/atspi, ydotool, tesseract, better-sqlite3, sqlite-vec (opt-in), zod, pino
- [ ] Performance budgets: Acceptable for i7-7500U, 8-16GB RAM
- [ ] Migration: Feature flags, rollback plan, config compatibility

---

## Files to Create/Modify (High-Level)

### New Directories
```
sidecar/browser-intelligence/
  playwright-adapter.ts
  browser-session.ts
  form-handler.ts
  verification.ts
  browser-use-planner.ts
  index.ts (update)

sidecar/verification/
  verification-service.ts
  recovery-engine.ts
  audit-logger.ts
  index.ts

sidecar/skills/
  skill-manifest.ts
  recording-engine.ts
  replay-engine.ts
  verification.ts
  index.ts (update)

sidecar/memory/sqlite/
  schema.sql
  memory-service.ts
  consolidation.ts
  vector-search.ts
  index.ts

sidecar/proactive/
  (enhance scheduler.mjs)
  monitor.ts
  notifications.ts
```

### Key Existing Files to Modify
- `sidecar/tools.mjs` — Register new tools, replace browser tools
- `sidecar/sidekick.mjs` — Wire new modules, feature flags
- `sidecar/agentcore/executor.mjs` — Integrate verification
- `sidecar/safety.mjs` — Extend for browser/desktop boundaries
- `sidecar/store.mjs` — Deprecate, proxy to SQLite
- `package.json` — Add new dependencies
- `bundle.sh` — Handle new externals (playwright, better-sqlite3)

---

## Acceptance Criteria (Spec §9.2)

| Scenario | Success Criteria |
|----------|------------------|
| **Web Research** | "Search for best Python image libs, compare, save to Documents" → File created with comparison table |
| **File Organization** | "Organize ~/Downloads by type" → Files moved to correct subdirs |
| **Code Review** | "Review PR #123, post comments" → Comments posted on GitHub |
| **Skill Recording** | User records "daily standup notes" skill → Manifest generated, replays correctly |
| **Verification** | Tool fails → retry → alternate → success → Audit log shows full chain |
| **Memory Consolidation** | 100 episodes → 20 facts → Facts extracted, linked, searchable |

---

*This plan is derived from JARVIS_V2_SPEC.md and current codebase inspection. Implementation should follow the phased approach with feature flags for rollback (spec §10.3).*