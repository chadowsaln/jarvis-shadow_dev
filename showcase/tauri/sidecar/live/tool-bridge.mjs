// Live Call exposes every tool the app has: files, commands, desktop, browsers, Gmail, TikTok,
// memory, skills, agents, security and workspaces. There is no allowlist any more: the model in a
// live call is as capable as in text chat. Permission and hard safety checks still run inside
// AgentCore on every call (auto-approved by the app, hard BLOCK rules still refuse).
export const LIVE_CALL_TOOL_ALLOWLIST = () => null; // null = every tool

function toUpperType(t) {
  const m = { object: 'OBJECT', string: 'STRING', number: 'NUMBER', integer: 'INTEGER', boolean: 'BOOLEAN', array: 'ARRAY' };
  return m[String(t).toLowerCase()] || String(t).toUpperCase();
}

const clip = (v, n) => (typeof v === 'string' && v.length > n ? `${v.slice(0, n)}…` : v);

// The draw tool's own description is written for a chat turn and is far too long for the Live setup frame. Clipping
// it at the generic limit cut it before it ever said what it can draw, so a live call could not make shapes or a
// canvas and answered as if drawing were impossible. This is the same capability, short enough to arrive whole.
export const LIVE_DRAW_DESCRIPTION = 'Draw on screen while you talk: one call holds a whole explanation and its marks appear as you speak. beats: [{say: one short line spoken while that beat draws, marks: [...], wait?}]. A mark kind draws on screen (ring, point, frame, underline, num, label, arrow, write, spotlight, check, cross), placing it with at: {text: the exact words shown} or {x, y, w, h} in screenshot pixels. Card kinds stand beside the window and explain: card, note, list, table, bars, graph, timeline, flow, map, math, geometry, molecule, model, photo, quiz, canvas. canvas draws any shape or place with no country outline (a game map such as Erangel, a floor plan, an invented island, a sketch): shapes: [{do: area|line|dot|text, points: [[x, y], ...], text, color, tone, width}], where points are fractions 0..1 of the card from its top left (x right, y down): area fills a closed shape, line strokes it, dot marks a place, text writes a name beside it; aspect sets the card shape. map (region, shade, pins, routes) draws real country outlines. color: a name, a hex like #2f6fd0, or rgb(47, 111, 208) for how things really look. edit [{do: recolor|move|erase|clear, part}] changes what is drawn. Never tell the user a drawing is not possible: put it on a canvas.';
const LIVE_DESCRIPTION_OVERRIDES = { draw: LIVE_DRAW_DESCRIPTION };

function convertSchema(s, depth = 0) {
  if (!s || typeof s !== 'object') return s;
  const out = {};
  if (s.type) out.type = toUpperType(s.type);
  if (s.description) out.description = clip(s.description, depth === 0 ? 240 : 120);
  if (s.properties) {
    out.properties = {};
    for (const k of Object.keys(s.properties)) out.properties[k] = convertSchema(s.properties[k], depth + 1);
  }
  if (s.required) out.required = s.required;
  if (s.items) out.items = convertSchema(s.items, depth + 1);
  if (s.enum) out.enum = s.enum;
  return out;
}

function declarationFor(t, params) {
  return {
    name: t.name,
    description: LIVE_DESCRIPTION_OVERRIDES[t.name] ?? clip(t.description || '', 600),
    behavior: 'NON_BLOCKING',
    parameters: convertSchema(params || { type: 'object', properties: {} }),
  };
}

// A Zod schema is not JSON Schema: its fields live on .def/.shape, so passing one raw to the Live API
// gives the model an empty parameter list and every structured call (canvas, model, map) is refused
// or never tried. @kenkaiiii/gg-ai turns a tool into JSON Schema; this turns that into Gemini's dialect.
export async function toGeminiLiveDeclarationsAsync(tools = [], allowDesktopControl = false) {
  let resolveToolSchema = null;
  try { ({ resolveToolSchema } = await import('@kenkaiiii/gg-ai')); } catch { resolveToolSchema = null; }
  void allowDesktopControl;
  return (tools || []).filter((t) => !!t?.name).map((t) => {
    let params = t.parameters;
    if (resolveToolSchema && params && typeof params === 'object' && (params._def || params._zod || typeof params.parse === 'function')) {
      try { params = resolveToolSchema(t) || params; } catch { /* keep the raw schema; convertSchema still bounds it */ }
    }
    return declarationFor(t, params);
  });
}

export function toGeminiLiveDeclarations(tools = [], allowDesktopControl = false) {
  void allowDesktopControl;
  // Bound the declaration size: Live Call sends every declaration on the WebSocket setup frame,
  // and the draw tool's full description is very long (it gets a complete short one above).
  return (tools || []).filter((t) => !!t?.name).map((t) => declarationFor(t, t.parameters));
}

export function createLiveToolBridge({
  agentCore,
  tools = [],
  liveSession,
  allowDesktopControl = false,
  maxResultChars = 3000,
  onToolEvent = () => {},
  log = () => {},
} = {}) {
  // Every tool in the list handed to the bridge is callable; the list is the app's full tool set.
  const allowed = new Set((tools || []).map((t) => t?.name).filter(Boolean));
  const inFlight = new Map();

  const truncate = (v) => {
    if (typeof v === 'string') return v.length > maxResultChars ? v.slice(0, maxResultChars) + '…' : v;
    try {
      const s = JSON.stringify(v);
      if (s.length > maxResultChars) return s.slice(0, maxResultChars) + '…';
      return v;
    } catch { return v; }
  };

  const handleCall = async (call) => {
    if (!allowed.has(call.name)) {
      liveSession?.sendToolResponse?.([{ id: call.id, name: call.name, response: { ok: false, error: 'Unknown tool.' } }]);
      onToolEvent({ id: call.id, name: call.name, status: 'error', error: 'not_allowed' });
      return;
    }
    const ctrl = new AbortController();
    inFlight.set(call.id, ctrl);
    onToolEvent({ id: call.id, name: call.name, status: 'running', detail: call.args });
    try {
      // The call id is the drawing's id in the overlay: without it two live drawings share one id.
      const res = await agentCore?.execute?.(call.name, call.args, { signal: ctrl.signal, toolCallId: call.id });
      if (ctrl.signal.aborted) return;
      let response = res;
      if (res && typeof res === 'object') response = { ...res };
      // approval denial handling
      if (res && (res.denied || res.approved === false)) {
        response = { ok: false, denied: true, message: 'User declined this action.' };
      } else if (res && res.result != null) {
        response = { ok: true, result: truncate(res.result) };
      } else if (res && res.error) {
        response = { ok: false, error: res.error };
      } else {
        response = { ok: true, result: truncate(res) };
      }
      liveSession?.sendToolResponse?.([{ id: call.id, name: call.name, response }]);
      onToolEvent({ id: call.id, name: call.name, status: response.ok === false ? 'error' : 'done' });
    } catch (e) {
      if (ctrl.signal.aborted) return;
      const denied = /denied|reject/i.test(e?.message || '');
      const response = denied ? { ok: false, denied: true, message: 'User declined this action.' } : { ok: false, error: e?.message || 'error' };
      liveSession?.sendToolResponse?.([{ id: call.id, name: call.name, response }]);
      onToolEvent({ id: call.id, name: call.name, status: 'error', error: e?.message });
    } finally {
      inFlight.delete(call.id);
    }
  };

  const onToolCall = (calls) => {
    for (const c of calls || []) handleCall(c);
  };

  const onToolCancel = (ids) => {
    for (const id of ids || []) {
      const ctrl = inFlight.get(id);
      if (ctrl) ctrl.abort();
      inFlight.delete(id);
      onToolEvent({ id, status: 'cancelled' });
    }
  };

  const dispose = () => {
    for (const [, ctrl] of inFlight) ctrl.abort();
    inFlight.clear();
  };

  // wire to liveSession
  if (liveSession) {
    const origToolCall = liveSession.onToolCall;
    liveSession.onToolCall = (calls) => { onToolCall(calls); origToolCall?.(calls); };
    const origToolCancel = liveSession.onToolCancel;
    liveSession.onToolCancel = (ids) => { onToolCancel(ids); origToolCancel?.(ids); };
  }

  const declarations = () => toGeminiLiveDeclarations(tools, allowDesktopControl);
  return { onToolCall, onToolCancel, handleCalls: onToolCall, handleCancel: onToolCancel, dispose, allowed, declarations, toGeminiLiveDeclarations: declarations, inFlight };
}

export { toGeminiLiveDeclarations as toGeminiLiveDeclarationsFn };
