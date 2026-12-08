const ALLOWLIST_BASE = [
  'read_file', 'list_files', 'search_files', 'write_file', 'run_diagnostic',
  'web_search', 'web_fetch', 'memory_save', 'memory_list',
  'list_apps', 'find_app', 'window_list',
];
const DESKTOP = [
  'desktop_click', 'desktop_drag', 'desktop_scroll', 'desktop_type', 'desktop_key',
  'linux_click', 'linux_click_element', 'linux_find_element', 'linux_locate',
  'linux_type_text', 'linux_set_text', 'linux_press_key', 'linux_move_mouse',
  'linux_focus_window', 'linux_act',
  'window_control', 'launch_app', 'clipboard_read', 'clipboard_write', 'run_command',
];

export const LIVE_CALL_TOOL_ALLOWLIST = (allowDesktopControl = false) =>
  allowDesktopControl ? [...ALLOWLIST_BASE, ...DESKTOP] : [...ALLOWLIST_BASE];

function toUpperType(t) {
  const m = { object: 'OBJECT', string: 'STRING', number: 'NUMBER', integer: 'INTEGER', boolean: 'BOOLEAN', array: 'ARRAY' };
  return m[String(t).toLowerCase()] || String(t).toUpperCase();
}

function convertSchema(s) {
  if (!s || typeof s !== 'object') return s;
  const out = {};
  if (s.type) out.type = toUpperType(s.type);
  if (s.description) out.description = s.description;
  if (s.properties) {
    out.properties = {};
    for (const k of Object.keys(s.properties)) out.properties[k] = convertSchema(s.properties[k]);
  }
  if (s.required) out.required = s.required;
  if (s.items) out.items = convertSchema(s.items);
  if (s.enum) out.enum = s.enum;
  return out;
}

export function toGeminiLiveDeclarations(tools = [], allowDesktopControl = false) {
  const allowed = new Set(LIVE_CALL_TOOL_ALLOWLIST(allowDesktopControl));
  return (tools || [])
    .filter((t) => allowed.has(t?.name))
    .map((t) => ({
      name: t.name,
      description: t.description || '',
      behavior: 'NON_BLOCKING',
      parameters: convertSchema(t.parameters || { type: 'object', properties: {} }),
    }));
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
  const allowed = new Set(LIVE_CALL_TOOL_ALLOWLIST(allowDesktopControl));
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
      liveSession?.sendToolResponse?.([{ id: call.id, name: call.name, response: { ok: false, error: 'Tool not enabled in Live Call.' } }]);
      onToolEvent({ id: call.id, name: call.name, status: 'error', error: 'not_allowed' });
      return;
    }
    const ctrl = new AbortController();
    inFlight.set(call.id, ctrl);
    onToolEvent({ id: call.id, name: call.name, status: 'running', detail: call.args });
    try {
      const res = await agentCore?.execute?.(call.name, call.args, { signal: ctrl.signal });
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
