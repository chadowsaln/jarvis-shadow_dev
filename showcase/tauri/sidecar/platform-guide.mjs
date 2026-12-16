// JARVIS V2 Platform Capabilities Skill & Memory Seeding (V2.5)
// Teaches the model every JARVIS V2 capability and exact tool names via a declarative skill
// and an idempotent SQLite procedure memory. No secrets in content.
import { validateSkillManifest, DeclarativeSkillManifestSchema } from './skills/manifest.mjs';

export const PLATFORM_SKILL_ID = 'jarvis-platform-capabilities';
export const PLATFORM_MEMORY_TITLE = 'JARVIS V2 Platform Capabilities & Tool Guide';
export const PLATFORM_GUIDE_VERSION = '1.4.0';

export function buildPlatformCapabilitiesSkill() {
  return {
    id: PLATFORM_SKILL_ID,
    name: 'JARVIS V2 Platform Capabilities',
    version: PLATFORM_GUIDE_VERSION,
    description: 'Teach the model all JARVIS V2 platform features and tools',
    author: 'JARVIS V2',
    triggers: [
      'platform capabilities',
      'jarvis features',
      'what can you do',
      'available tools',
      'ميزات المنصة',
      'قدرات المنصة',
      'قدرات جارفيس',
      'ماذا تستطيع ان تفعل',
      'دليل المنصة',
    ],
    parameters: {},
    steps: [
      { id: 'recall-platform-memory', tool: 'memory_search', args: { query: 'JARVIS V2 Platform Capabilities' } },
      { id: 'read-app-manual', tool: 'about_littleboy', args: {} },
    ],
    permission: {
      level: 'observe',
      requiresApproval: false,
      description: 'Teach the model all JARVIS V2 platform features and tools',
    },
  };
}

export function buildPlatformCapabilitiesMemoryContent() {
  return `JARVIS V2 Platform Capabilities & Tool Guide (v${PLATFORM_GUIDE_VERSION})

TACTICAL MAP & SPATIAL HUD
- workspace_map: dark vector/raster street maps (MapLibre GL v5 + Carto/OSM), 3D Street mode (pitch, bearing, 3D extruded buildings via MapLibre GL v5), 3D Globe mode (set_mode, mode: '3d' | 'globe' | '2d'), fly_to, zoom, pins, floating/backdrop layouts, zero-WebGL Canvas 3D Globe / tilted raster fallback, and offline tactical fallback (graticule, coastlines, compass/scalebar)
- workspace_schematic: interactive SVG/PDF/image/netlist viewer with component highlight rings, pinout quick-jump chips, native OS handoff
- workspace_control: close_all, orb_anchor, set_layout (floating/backdrop/minimized)

VISUAL DRAWING & CANVAS
- draw: cards (note, list, clip, sources, photo, graph, legend, timeline, molecule, model, flow, table, bars, map, canvas, math, geometry, quiz, ticket, medal), canvas for custom/game maps (Erangel, etc.), country maps, flowcharts, math, geometry, graphs, 3D models

LIVE SCREEN CALL & VOICE
- Gemini Live bidirectional audio/video via live_call tool (gemini-3.8-live / gemini-4-live via JARVIS_LIVE_MODEL)
- Adaptive AEC: PipeWire echo-cancel source detection, strict half-duplex when no AEC
- STT/TTS: Parakeet (local), Fish Audio (cloud), Gemini Live voices

LINUX & DESKTOP CONTROL
- linux_act: high-level actions (open_app, switch_workspace, etc.)
- linux_click_element, linux_type_text, linux_set_text (AT-SPI EditableText), linux_press_key
- linux_list_windows, linux_list_apps
- window_list, window_control, desktop_click, desktop_scroll, screen_look

HYBRID API-FIRST & DESKTOP ACTION BATCH
- desktop_action_batch: atomic multi-step desktop UI action batch (click, double_click, move, drag, scroll, type, key, wait), Skydive-speed control, aborts on human takeover
- Prefer Hybrid API-first tools (gmail_*, linux_set_text, run_command, workspace_map 3D/Globe) before raw pixel clicks
- desktop_click, desktop_drag: JARVIS Ghost Cursor + Instant Human Takeover, hover cursor feedback with hide on completion

JARVIS GHOST CURSOR & INSTANT HUMAN TAKEOVER
- desktop_action_batch, desktop_click, desktop_drag show the holographic ghost cursor (agent_cursor) on every step
- Human takeover aborts any in-flight desktop_action_batch immediately; the cursor hides and the agent stops desktop control

WEB SEARCH & BROWSER INTELLIGENCE
- web_search, web_fetch (outline/follow), exa_search, exa_contents, exa_research
- browser_discover, browser_open, browser_navigate, browser_read_page, browser_interact

GMAIL & EMAIL
- gmail_status, gmail_connect (agent-driven OAuth 2.0 PKCE / credentials.json), gmail_labels, gmail_list (with subject/from/date hydration), gmail_search, gmail_read
- gmail_draft, gmail_send, gmail_modify (mark_read, mark_unread, archive, star, unstar, trash, untrash, add_label, remove_label)
- OAuth 2.0 PKCE loopback (127.0.0.1:0), S256 challenge, state validation, auto-close server
- MIME: encodeMimeHeader (RFC 2047 UTF-8), buildRawMimeMessage (base64url RFC 2822), decodeBase64Url, extractMessageBody (text/plain preferred, fallback stripped HTML), extractAttachments

TIKTOK CONNECTOR
- tiktok_status, tiktok_video, tiktok_connect, tiktok_disconnect, tiktok_profile, tiktok_videos, tiktok_analytics
- Runs through the isolated jarvis-tiktok Rust helper (TikTok Display API v2 OAuth + public oEmbed)
- Read-only observe tools plus trusted connect/disconnect; no secrets returned by tools
- Search, comments, likes, follows, DMs and publishing are NOT supported yet

PERSISTENT MEMORY, COMMITMENTS & SKILLS
- memory_save, memory_search, memory_list, memory_update, memory_delete (SQLite + FTS5, memoryType: fact|episode|procedure|preference|commitment)
- remember_commitment, list_commitments, show_list
- skill_list, skill_run, skill_save (declarative step skills, observe-only by default)

SECURITY GUARDIAN
- jarvis-securityd (unprivileged observer: SQLite WAL, sensors, deterministic rules, unix-socket IPC with SO_PEERCRED)
- security_harden_plan (AI analyst on-demand, strict schema, observe-only default)
- Security Center panel (approval-gated containment actions)
- broker (root, socket-activated, one typed action at a time) installed on request only

AUTONOMOUS BACKGROUND AGENTS
- camelRun: durable agents with isolated workdirs, permission ceilings, lifecycle hooks

APPEARANCE, PLANNING & SHORTCUTS
- set_appearance (theme, density, animations)
- plan_steps (structured planning)
- about_littleboy (built-in app manual)
- CLI: --summon, --talk, --ask, --list, --panel (global shortcuts via desktop env on Wayland)

PERMISSIONS & AUTO-APPROVE
- fullPermissions: administrative + auto-approve are always on (Panel -> Behavior -> Full permissions (auto-approve) shows ON); no permission prompts, all tools and actions enabled; hard safety BLOCK rules remain active

ARABIC KEYWORDS: قدرات المنصة، ميزات المنصة، قدرات جارفيس، ماذا تستطيع ان تفعل، دليل المنصة، جيميل، البريد، الايميل، ايميل، رسائل، ارسال، استلام، مسودة، بحث، خريطة ثلاثية الابعاد، الكرة الارضية، صلاحيات كاملة، بدون تاكيد، التحكم السريع، المؤشر الهولوجرافي، ايقاف فوري، استخدام التطبيق، تيك توك، تيكتوك`;
}

export async function seedPlatformCapabilities({ skillRegistry, memorySave, memoryList, memoryUpdate } = {}) {
  let skillRegistered = false;
  let memoryAction = 'skipped';

  // Register skill if registry provided and skill missing
  if (skillRegistry) {
    const existing = skillRegistry.get(PLATFORM_SKILL_ID);
    if (!existing) {
      const manifest = buildPlatformCapabilitiesSkill();
      const v = skillRegistry.validateManifest(manifest);
      if (v.ok) {
        skillRegistry.register(manifest);
        skillRegistered = true;
      }
    }
  }

  // Idempotent memory seeding (procedure type) if memory functions provided
  if (memorySave && memoryList && memoryUpdate) {
    const list = memoryList({ category: 'projects', limit: 200 });
    const existing = list.find((m) => m.title === PLATFORM_MEMORY_TITLE);
    const content = buildPlatformCapabilitiesMemoryContent();

    if (!existing) {
      memorySave({ category: 'projects', title: PLATFORM_MEMORY_TITLE, content, memoryType: 'procedure' });
      memoryAction = 'created';
    } else if (existing.content !== content) {
      memoryUpdate({ id: existing.id, content });
      memoryAction = 'updated';
    } else {
      memoryAction = 'unchanged';
    }
  }

  return { skillRegistered, memoryAction };
}

export function validatePlatformSkillManifest(manifest) {
  return validateSkillManifest(manifest);
}