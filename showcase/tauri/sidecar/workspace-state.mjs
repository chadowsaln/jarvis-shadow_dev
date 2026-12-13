// Stateful Spatial Workspace Manager for JARVIS V2:
// Tracks open HUD widgets (Tactical Map, Schematic/Document Viewer), their live coordinates/zoom/pins/annotations,
// instant offline bilingual city geocoding (+ optional online Nominatim fallback), and interactive vector hardware schematics.

import fs from 'node:fs/promises';
import path from 'node:path';
import { BLOCK, checkFetch, checkWorkspaceAsset, sanitizeSvgMarkup } from './safety.mjs';

// Instant offline bilingual atlas (English + Arabic aliases) -> { name, nameAr, country, lat, lon, zoom }
export const CITY_ATLAS = Object.freeze([
  { name: 'London', nameAr: 'لندن', aliases: ['london', 'لندن'], country: 'United Kingdom', lat: 51.5074, lon: -0.1278, zoom: 11.4 },
  { name: 'Paris', nameAr: 'باريس', aliases: ['paris', 'باريس'], country: 'France', lat: 48.8566, lon: 2.3522, zoom: 11.8 },
  { name: 'Edinburgh', nameAr: 'إدنبرة', aliases: ['edinburgh', 'إدنبرة', 'ادنبرة', 'ادنبره', 'إدنبره'], country: 'United Kingdom', lat: 55.9533, lon: -3.1883, zoom: 12.0 },
  { name: 'Manchester', nameAr: 'مانشستر', aliases: ['manchester', 'مانشستر'], country: 'United Kingdom', lat: 53.4808, lon: -2.2426, zoom: 11.8 },
  { name: 'Dublin', nameAr: 'دبلن', aliases: ['dublin', 'دبلن'], country: 'Ireland', lat: 53.3498, lon: -6.2603, zoom: 11.8 },
  { name: 'Berlin', nameAr: 'برلين', aliases: ['berlin', 'برلين'], country: 'Germany', lat: 52.5200, lon: 13.4050, zoom: 11.4 },
  { name: 'Munich', nameAr: 'ميونخ', aliases: ['munich', 'münchen', 'ميونخ', 'ميونيخ'], country: 'Germany', lat: 48.1351, lon: 11.5820, zoom: 11.8 },
  { name: 'Amsterdam', nameAr: 'أمستردام', aliases: ['amsterdam', 'أمستردام', 'امستردام'], country: 'Netherlands', lat: 52.3676, lon: 4.9041, zoom: 12.0 },
  { name: 'Rome', nameAr: 'روما', aliases: ['rome', 'roma', 'روما'], country: 'Italy', lat: 41.9028, lon: 12.4964, zoom: 11.7 },
  { name: 'Madrid', nameAr: 'مدريد', aliases: ['madrid', 'مدريد'], country: 'Spain', lat: 40.4168, lon: -3.7038, zoom: 11.6 },
  { name: 'Barcelona', nameAr: 'برشلونة', aliases: ['barcelona', 'برشلونة', 'برشلونه'], country: 'Spain', lat: 41.3874, lon: 2.1686, zoom: 12.0 },
  { name: 'Zurich', nameAr: 'زيورخ', aliases: ['zurich', 'zürich', 'زيورخ'], country: 'Switzerland', lat: 47.3769, lon: 8.5417, zoom: 12.2 },
  { name: 'Vienna', nameAr: 'فيينا', aliases: ['vienna', 'wien', 'فيينا'], country: 'Austria', lat: 48.2082, lon: 16.3738, zoom: 11.8 },
  { name: 'Stockholm', nameAr: 'ستوكهولم', aliases: ['stockholm', 'ستوكهولم'], country: 'Sweden', lat: 59.3293, lon: 18.0686, zoom: 11.6 },
  { name: 'Istanbul', nameAr: 'إسطنبول', aliases: ['istanbul', 'إسطنبول', 'اسطنبول'], country: 'Turkey', lat: 41.0082, lon: 28.9784, zoom: 11.2 },
  { name: 'Cairo', nameAr: 'القاهرة', aliases: ['cairo', 'القاهرة', 'القاهره'], country: 'Egypt', lat: 30.0444, lon: 31.2357, zoom: 11.4 },
  { name: 'Alexandria', nameAr: 'الإسكندرية', aliases: ['alexandria', 'الإسكندرية', 'الاسكندرية', 'اسكندرية'], country: 'Egypt', lat: 31.2001, lon: 29.9187, zoom: 11.8 },
  { name: 'Riyadh', nameAr: 'الرياض', aliases: ['riyadh', 'الرياض', 'رياض'], country: 'Saudi Arabia', lat: 24.7136, lon: 46.6753, zoom: 11.2 },
  { name: 'Jeddah', nameAr: 'جدة', aliases: ['jeddah', 'جدة', 'جده'], country: 'Saudi Arabia', lat: 21.5433, lon: 39.1728, zoom: 11.5 },
  { name: 'Mecca', nameAr: 'مكة المكرمة', aliases: ['mecca', 'makkah', 'مكة', 'مكه', 'مكة المكرمة'], country: 'Saudi Arabia', lat: 21.4225, lon: 39.8262, zoom: 12.4 },
  { name: 'Medina', nameAr: 'المدينة المنورة', aliases: ['medina', 'madinah', 'المدينة', 'المدينه', 'المدينة المنورة'], country: 'Saudi Arabia', lat: 24.4672, lon: 39.6024, zoom: 12.2 },
  { name: 'Dubai', nameAr: 'دبي', aliases: ['dubai', 'دبي'], country: 'United Arab Emirates', lat: 25.2048, lon: 55.2708, zoom: 11.4 },
  { name: 'Abu Dhabi', nameAr: 'أبوظبي', aliases: ['abu dhabi', 'أبوظبي', 'ابوظبي', 'أبو ظبي'], country: 'United Arab Emirates', lat: 24.4539, lon: 54.3773, zoom: 11.6 },
  { name: 'Doha', nameAr: 'الدوحة', aliases: ['doha', 'الدوحة', 'الدوحه'], country: 'Qatar', lat: 25.2854, lon: 51.5310, zoom: 11.8 },
  { name: 'Kuwait City', nameAr: 'الكويت', aliases: ['kuwait', 'kuwait city', 'الكويت', 'مدينة الكويت'], country: 'Kuwait', lat: 29.3759, lon: 47.9774, zoom: 11.8 },
  { name: 'Manama', nameAr: 'المنامة', aliases: ['manama', 'المنامة', 'المنامه'], country: 'Bahrain', lat: 26.2285, lon: 50.5860, zoom: 12.2 },
  { name: 'Muscat', nameAr: 'مسقط', aliases: ['muscat', 'مسقط'], country: 'Oman', lat: 23.5880, lon: 58.3829, zoom: 11.6 },
  { name: 'Amman', nameAr: 'عمّان', aliases: ['amman', 'عمان', 'عمّان'], country: 'Jordan', lat: 31.9539, lon: 35.9106, zoom: 11.8 },
  { name: 'Beirut', nameAr: 'بيروت', aliases: ['beirut', 'بيروت'], country: 'Lebanon', lat: 33.8938, lon: 35.5018, zoom: 12.2 },
  { name: 'Damascus', nameAr: 'دمشق', aliases: ['damascus', 'دمشق'], country: 'Syria', lat: 33.5138, lon: 36.2765, zoom: 12.0 },
  { name: 'Baghdad', nameAr: 'بغداد', aliases: ['baghdad', 'بغداد'], country: 'Iraq', lat: 33.3152, lon: 44.3661, zoom: 11.5 },
  { name: 'Jerusalem', nameAr: 'القدس', aliases: ['jerusalem', 'القدس'], country: 'Palestine', lat: 31.7683, lon: 35.2137, zoom: 12.4 },
  { name: 'Algiers', nameAr: 'الجزائر', aliases: ['algiers', 'الجزائر', 'الجزائر العاصمة'], country: 'Algeria', lat: 36.7538, lon: 3.0588, zoom: 11.8 },
  { name: 'Tunis', nameAr: 'تونس', aliases: ['tunis', 'تونس'], country: 'Tunisia', lat: 36.8065, lon: 10.1815, zoom: 11.8 },
  { name: 'Casablanca', nameAr: 'الدار البيضاء', aliases: ['casablanca', 'الدار البيضاء', 'كازابلانكا'], country: 'Morocco', lat: 33.5731, lon: -7.5898, zoom: 11.8 },
  { name: 'Rabat', nameAr: 'الرباط', aliases: ['rabat', 'الرباط'], country: 'Morocco', lat: 34.0209, lon: -6.8416, zoom: 12.0 },
  { name: 'Tripoli', nameAr: 'طرابلس', aliases: ['tripoli', 'طرابلس'], country: 'Libya', lat: 32.8872, lon: 13.1913, zoom: 11.8 },
  { name: 'Khartoum', nameAr: 'الخرطوم', aliases: ['khartoum', 'الخرطوم'], country: 'Sudan', lat: 15.5007, lon: 32.5599, zoom: 11.6 },
  { name: 'New York', nameAr: 'نيويورك', aliases: ['new york', 'nyc', 'manhattan', 'نيويورك'], country: 'United States', lat: 40.7128, lon: -74.0060, zoom: 11.4 },
  { name: 'San Francisco', nameAr: 'سان فرانسيسكو', aliases: ['san francisco', 'sf', 'سان فرانسيسكو'], country: 'United States', lat: 37.7749, lon: -122.4194, zoom: 12.0 },
  { name: 'Los Angeles', nameAr: 'لوس أنجلوس', aliases: ['los angeles', 'la', 'لوس أنجلوس', 'لوس انجلوس'], country: 'United States', lat: 34.0522, lon: -118.2437, zoom: 11.0 },
  { name: 'Tokyo', nameAr: 'طوكيو', aliases: ['tokyo', 'طوكيو'], country: 'Japan', lat: 35.6762, lon: 139.6503, zoom: 11.2 },
  { name: 'Seoul', nameAr: 'سيول', aliases: ['seoul', 'سيول', 'سول'], country: 'South Korea', lat: 37.5665, lon: 126.9780, zoom: 11.4 },
  { name: 'Singapore', nameAr: 'سنغافورة', aliases: ['singapore', 'سنغافورة', 'سنغافوره'], country: 'Singapore', lat: 1.3521, lon: 103.8198, zoom: 11.8 },
  { name: 'Sydney', nameAr: 'سيدني', aliases: ['sydney', 'سيدني'], country: 'Australia', lat: -33.8688, lon: 151.2093, zoom: 11.5 },
  { name: 'Toronto', nameAr: 'تورونتو', aliases: ['toronto', 'تورونتو', 'تورنتو'], country: 'Canada', lat: 43.6532, lon: -79.3832, zoom: 11.6 },
]);

function normalizePlaceKey(q) {
  return String(q ?? '')
    .trim()
    .toLowerCase()
    .replace(/^(?:مدينة|مدينه|خريطة|خريطه|city of|map of)\s+/iu, '')
    .replace(/[.!,،؛؟?]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Synchronous lookup in the built-in city atlas (0 ms, works offline). */
export function lookupCityOffline(query) {
  const key = normalizePlaceKey(query);
  if (!key) return null;
  for (const entry of CITY_ATLAS) {
    if (entry.aliases.includes(key) || entry.name.toLowerCase() === key || entry.nameAr === key) {
      return { ...entry, source: 'atlas' };
    }
  }
  // Substring match when query contains country or extra words ("Edinburgh, Scotland", "لندن بريطانيا")
  for (const entry of CITY_ATLAS) {
    if (entry.aliases.some((a) => a.length >= 3 && (key.startsWith(a + ' ') || key.startsWith(a + ',') || key.endsWith(' ' + a)))) {
      return { ...entry, source: 'atlas' };
    }
  }
  return null;
}

/**
 * Resolve any place query to coordinates: checks offline atlas first, then optional Nominatim HTTPS geocoder
 * guarded by `checkFetch` (so private hosts / SSRF can never occur).
 */
export async function resolveLocation(query, { fetchImpl = globalThis.fetch, allowOnline = true, lookup } = {}) {
  const offline = lookupCityOffline(query);
  if (offline) return offline;
  const cleaned = normalizePlaceKey(query);
  if (!cleaned) return null;

  // Explicit "lat, lon" coordinate string
  const coordMatch = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/.exec(cleaned);
  if (coordMatch) {
    const lat = Number(coordMatch[1]);
    const lon = Number(coordMatch[2]);
    if (lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) {
      return { name: `${lat.toFixed(4)}, ${lon.toFixed(4)}`, nameAr: `${lat.toFixed(4)}, ${lon.toFixed(4)}`, country: '', lat, lon, zoom: 12, source: 'coords' };
    }
  }

  if (!allowOnline || typeof fetchImpl !== 'function') return null;
  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=${encodeURIComponent(cleaned)}`;
  const safety = await checkFetch(url, lookup ? { lookup } : undefined);
  if (safety.level === BLOCK) return null;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3500);
    const res = await fetchImpl(url, {
      headers: { 'User-Agent': 'JARVIS-V2-SpatialHUD/0.1', 'Accept': 'application/json' },
      signal: ctrl.signal,
    }).finally(() => clearTimeout(timer));
    if (!res?.ok) return null;
    const items = await res.json();
    const hit = Array.isArray(items) ? items[0] : null;
    if (!hit || hit.lat == null || hit.lon == null) return null;
    const lat = Number(hit.lat);
    const lon = Number(hit.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    const shortName = String(hit.name || hit.display_name || cleaned).split(',')[0].trim();
    return {
      name: shortName || cleaned,
      nameAr: shortName || cleaned,
      country: String(hit.display_name || '').split(',').pop()?.trim() || '',
      lat,
      lon,
      zoom: hit.type === 'country' ? 5.5 : 11.8,
      source: 'nominatim',
    };
  } catch {
    return null;
  }
}

// ---------- Built-in interactive vector hardware schematics ----------

function buildSchematicSvg({ title, subtitle, chipLabel, blocks = [], pinsLeft = [], pinsRight = [] }) {
  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const rows = Math.max(pinsLeft.length, pinsRight.length, 8);
  const chipY = 120;
  const rowH = 26;
  const chipH = rows * rowH + 34;
  const svgH = Math.max(520, chipY + chipH + 130);
  const svgW = 900;
  const chipX = 300;
  const chipW = 300;

  const pinRowsLeft = pinsLeft.map((p, i) => {
    const y = chipY + 28 + i * rowH;
    const color = p.kind === 'pwr' ? '#ff6b6b' : p.kind === 'gnd' ? '#94a3b8' : p.kind === 'bus' ? '#38bdf8' : '#78ffe2';
    return `
      <g data-pin="${esc(p.pin)}" data-x="235" data-y="${y}">
        <line x1="170" y1="${y}" x2="${chipX}" y2="${y}" stroke="${color}" stroke-width="1.8"/>
        <circle cx="170" cy="${y}" r="3.5" fill="${color}"/>
        <text x="160" y="${y + 4}" text-anchor="end" fill="#e2fff9" font-family="monospace" font-size="11.5">${esc(p.pin)} · ${esc(p.fn)}</text>
        <text x="${chipX + 10}" y="${y + 4}" text-anchor="start" fill="#9bd6cc" font-family="monospace" font-size="10.5">${esc(p.num || String(i + 1))}</text>
      </g>`;
  }).join('');

  const pinRowsRight = pinsRight.map((p, i) => {
    const y = chipY + 28 + i * rowH;
    const color = p.kind === 'pwr' ? '#ff6b6b' : p.kind === 'gnd' ? '#94a3b8' : p.kind === 'bus' ? '#f59e0b' : '#78ffe2';
    return `
      <g data-pin="${esc(p.pin)}" data-x="665" data-y="${y}">
        <line x1="${chipX + chipW}" y1="${y}" x2="730" y2="${y}" stroke="${color}" stroke-width="1.8"/>
        <circle cx="730" cy="${y}" r="3.5" fill="${color}"/>
        <text x="740" y="${y + 4}" text-anchor="start" fill="#e2fff9" font-family="monospace" font-size="11.5">${esc(p.pin)} · ${esc(p.fn)}</text>
        <text x="${chipX + chipW - 10}" y="${y + 4}" text-anchor="end" fill="#9bd6cc" font-family="monospace" font-size="10.5">${esc(p.num || String(pinsLeft.length + i + 1))}</text>
      </g>`;
  }).join('');

  const auxBlocks = blocks.map((b) => `
    <g data-block="${esc(b.id)}">
      <rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="4" fill="rgba(12,38,44,0.72)" stroke="${esc(b.color || '#38bdf8')}" stroke-width="1.4" stroke-dasharray="${b.dashed ? '4 3' : 'none'}"/>
      <text x="${b.x + 10}" y="${b.y + 18}" fill="${esc(b.color || '#78ffe2')}" font-family="monospace" font-weight="700" font-size="11.5">${esc(b.title)}</text>
      <text x="${b.x + 10}" y="${b.y + 35}" fill="#b8e4dc" font-family="monospace" font-size="10.2">${esc(b.detail)}</text>
    </g>`).join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${svgW} ${svgH}" width="${svgW}" height="${svgH}">
    <defs>
      <pattern id="grid" width="24" height="24" patternUnits="userSpaceOnUse">
        <path d="M 24 0 L 0 0 0 24" fill="none" stroke="rgba(120,255,226,0.08)" stroke-width="0.8"/>
      </pattern>
    </defs>
    <rect width="100%" height="100%" fill="#061317"/>
    <rect width="100%" height="100%" fill="url(#grid)"/>
    <rect x="14" y="14" width="${svgW - 28}" height="${svgH - 28}" fill="none" stroke="rgba(120,255,226,0.34)" stroke-width="1.5"/>
    <text x="32" y="44" fill="#78ffe2" font-family="monospace" font-weight="700" font-size="17">${esc(title)}</text>
    <text x="32" y="64" fill="#8ab8b0" font-family="monospace" font-size="11.5">${esc(subtitle)}</text>
    <text x="${svgW - 32}" y="44" text-anchor="end" fill="#38bdf8" font-family="monospace" font-size="11">REV 2.4 · SHEET 1/1</text>
    ${auxBlocks}
    <rect x="${chipX}" y="${chipY}" width="${chipW}" height="${chipH}" rx="6" fill="#092228" stroke="#78ffe2" stroke-width="2.2"/>
    <path d="M ${chipX + chipW / 2 - 16} ${chipY} A 16 16 0 0 0 ${chipX + chipW / 2 + 16} ${chipY}" fill="none" stroke="#78ffe2" stroke-width="1.6"/>
    <text x="${chipX + chipW / 2}" y="${chipY + chipH / 2 - 6}" text-anchor="middle" fill="#e6fffa" font-family="monospace" font-weight="700" font-size="18">${esc(chipLabel)}</text>
    <text x="${chipX + chipW / 2}" y="${chipY + chipH / 2 + 16}" text-anchor="middle" fill="#78ffe2" font-family="monospace" font-size="11">REFERENCE SCHEMATIC</text>
    ${pinRowsLeft}
    ${pinRowsRight}
  </svg>`;
}

export const BUILTIN_SCHEMATICS = Object.freeze([
  {
    id: 'esp32-thing',
    aliases: ['esp32', 'esp32 thing', 'esp32 schematic', 'esp-wroom-32', 'esp32-wroom', 'esp32 devkit', 'مخطط esp32'],
    title: 'ESP32 Thing Schematic',
    subtitle: 'Espressif ESP32-WROOM-32 · 3.3V LDO Regulator (AP2112K) · LiPo Charger & USB-UART Bridge',
    chipLabel: 'ESP32-WROOM-32',
    blocks: [
      { id: 'vreg', title: '3.3V LDO POWER STAGE', detail: 'VBUS 5V -> AP2112K-3.3 (600mA) + 10uF decoupling', x: 32, y: 80, w: 235, h: 46, color: '#ff6b6b' },
      { id: 'usb', title: 'USB-UART & AUTO-RESET', detail: 'CP2102N / FT231X -> DTR/RTS -> EN & GPIO0 boot', x: 633, y: 80, w: 235, h: 46, color: '#38bdf8' },
      { id: 'rf', title: '2.4 GHz RF & FLASH', detail: '4MB QSPI Flash · Wi-Fi 802.11b/g/n + BLE 4.2 PCB Ant', x: 290, y: 446, w: 320, h: 48, color: '#f59e0b', dashed: true },
    ],
    pinsLeft: [
      { num: '1', pin: 'GND', fn: 'Ground Reference', kind: 'gnd' },
      { num: '2', pin: '3V3', fn: 'VDD 3.3V Rail (600mA)', kind: 'pwr' },
      { num: '3', pin: 'EN', fn: 'Chip Enable (10k Pull-up)', kind: 'pwr' },
      { num: '4', pin: 'GPIO36', fn: 'ADC1_CH0 / SVP Input', kind: 'io' },
      { num: '5', pin: 'GPIO39', fn: 'ADC1_CH3 / SVN Input', kind: 'io' },
      { num: '6', pin: 'GPIO34', fn: 'ADC1_CH6 (Input Only)', kind: 'io' },
      { num: '7', pin: 'GPIO32', fn: 'XTAL_32K_P / ADC1_CH4', kind: 'io' },
      { num: '8', pin: 'GPIO33', fn: 'XTAL_32K_N / ADC1_CH5', kind: 'io' },
      { num: '9', pin: 'GPIO25', fn: 'DAC_1 / ADC2_CH8', kind: 'bus' },
      { num: '10', pin: 'GPIO26', fn: 'DAC_2 / ADC2_CH9', kind: 'bus' },
    ],
    pinsRight: [
      { num: '38', pin: 'GND', fn: 'Power/RF Ground', kind: 'gnd' },
      { num: '37', pin: 'GPIO23', fn: 'VSPI MOSI', kind: 'bus' },
      { num: '36', pin: 'GPIO22', fn: 'I2C SCL (Clock)', kind: 'bus' },
      { num: '35', pin: 'GPIO1', fn: 'UART0 TXD (Debug)', kind: 'bus' },
      { num: '34', pin: 'GPIO3', fn: 'UART0 RXD (Debug)', kind: 'bus' },
      { num: '33', pin: 'GPIO21', fn: 'I2C SDA (Data)', kind: 'bus' },
      { num: '31', pin: 'GPIO19', fn: 'VSPI MISO', kind: 'bus' },
      { num: '30', pin: 'GPIO18', fn: 'VSPI SCK', kind: 'bus' },
      { num: '25', pin: 'GPIO0', fn: 'BOOT Strap / LED', kind: 'pwr' },
      { num: '24', pin: 'GPIO2', fn: 'Onboard Status LED', kind: 'io' },
    ],
    components: {
      vreg: { label: '3.3V LDO Regulator', normX: 0.16, normY: 0.19, zoom: 1.9 },
      power: { label: '3.3V Power Stage', normX: 0.16, normY: 0.19, zoom: 1.9 },
      usb: { label: 'USB-UART Auto-Reset', normX: 0.83, normY: 0.19, zoom: 1.9 },
      i2c: { label: 'I2C Bus (GPIO21/GPIO22)', normX: 0.80, normY: 0.43, zoom: 2.0 },
      gpio21: { label: 'GPIO21 (I2C SDA)', normX: 0.80, normY: 0.49, zoom: 2.2 },
      gpio22: { label: 'GPIO22 (I2C SCL)', normX: 0.80, normY: 0.35, zoom: 2.2 },
      spi: { label: 'VSPI Bus (GPIO18/19/23)', normX: 0.80, normY: 0.56, zoom: 1.9 },
      en: { label: 'EN Reset Pin', normX: 0.20, normY: 0.36, zoom: 2.1 },
    },
  },
  {
    id: 'raspberry-pi-header',
    aliases: ['raspberry pi', 'rpi', 'raspberry pi 5', 'raspberry pi 4', 'pi gpio', 'مخطط راسبيري باي'],
    title: 'Raspberry Pi 40-Pin GPIO & Power Schematic',
    subtitle: 'BCM2712 / BCM2711 · 5V USB-C PD Input · PMIC DA9091 · 40-Pin Expansion Header',
    chipLabel: 'RPi 40-PIN HEADER',
    blocks: [
      { id: 'pmic', title: 'USB-C 5V PD & PMIC', detail: '5V/5A VBUS -> DA9091 Buck Rails (3.3V, 1.8V, VDD_CORE)', x: 32, y: 80, w: 245, h: 46, color: '#ff6b6b' },
      { id: 'pcie', title: 'PCIe / MIPI / RP1 I/O', detail: 'RP1 Southbridge -> Gigabit MAC, USB3, 2x MIPI CSI/DSI', x: 623, y: 80, w: 245, h: 46, color: '#38bdf8' },
    ],
    pinsLeft: [
      { num: '1', pin: '3V3', fn: '3.3V DC Power', kind: 'pwr' },
      { num: '3', pin: 'GPIO2', fn: 'I2C1 SDA (1.8k Pull-up)', kind: 'bus' },
      { num: '5', pin: 'GPIO3', fn: 'I2C1 SCL (1.8k Pull-up)', kind: 'bus' },
      { num: '7', pin: 'GPIO4', fn: 'GPCLK0 / 1-Wire', kind: 'io' },
      { num: '9', pin: 'GND', fn: 'Ground', kind: 'gnd' },
      { num: '11', pin: 'GPIO17', fn: 'GEN0 / SPI1 CE1', kind: 'io' },
      { num: '19', pin: 'GPIO10', fn: 'SPI0 MOSI', kind: 'bus' },
      { num: '21', pin: 'GPIO9', fn: 'SPI0 MISO', kind: 'bus' },
    ],
    pinsRight: [
      { num: '2', pin: '5V', fn: '5V VBUS Rail', kind: 'pwr' },
      { num: '6', pin: 'GND', fn: 'Ground', kind: 'gnd' },
      { num: '8', pin: 'GPIO14', fn: 'UART0 TXD', kind: 'bus' },
      { num: '10', pin: 'GPIO15', fn: 'UART0 RXD', kind: 'bus' },
      { num: '12', pin: 'GPIO18', fn: 'PCM_CLK / PWM0', kind: 'bus' },
      { num: '23', pin: 'GPIO11', fn: 'SPI0 SCLK', kind: 'bus' },
      { num: '24', pin: 'GPIO8', fn: 'SPI0 CE0_N', kind: 'bus' },
      { num: '39', pin: 'GND', fn: 'Ground', kind: 'gnd' },
    ],
    components: {
      power: { label: 'USB-C 5V & PMIC', normX: 0.18, normY: 0.20, zoom: 1.9 },
      i2c: { label: 'I2C1 (GPIO2/GPIO3)', normX: 0.20, normY: 0.36, zoom: 2.0 },
      uart: { label: 'UART0 (GPIO14/GPIO15)', normX: 0.80, normY: 0.42, zoom: 2.0 },
      spi: { label: 'SPI0 Bus', normX: 0.50, normY: 0.62, zoom: 1.8 },
    },
  },
  {
    id: 'arduino-uno-atmega328p',
    aliases: ['arduino', 'arduino uno', 'atmega328p', 'atmega328', 'مخطط أردوينو', 'مخطط اردوينو'],
    title: 'Arduino Uno R3 (ATmega328P) Schematic',
    subtitle: 'ATmega328P-PU 16MHz · NCP1117 5V Regulator · ATmega16U2 USB-Serial · Auto-Power Selector',
    chipLabel: 'ATMEGA328P-PU',
    blocks: [
      { id: 'vin', title: 'VIN / USB POWER MUX', detail: '7-12V Barrel -> NCP1117ST50 + FDN340P USB MOSFET switch', x: 32, y: 80, w: 245, h: 46, color: '#ff6b6b' },
      { id: 'clock', title: '16 MHz CERAMIC RESONATOR', detail: 'CSTCE16M0V53-R0 on PB6/PB7 + 1M feedback resistor', x: 623, y: 80, w: 245, h: 46, color: '#f59e0b' },
    ],
    pinsLeft: [
      { num: '1', pin: 'PC6/RESET', fn: 'Active-Low Reset (10k->5V)', kind: 'pwr' },
      { num: '7', pin: 'VCC', fn: '+5V Digital Supply', kind: 'pwr' },
      { num: '8', pin: 'GND', fn: 'Ground', kind: 'gnd' },
      { num: '23', pin: 'PC0 / A0', fn: 'ADC0 Analog In', kind: 'io' },
      { num: '24', pin: 'PC1 / A1', fn: 'ADC1 Analog In', kind: 'io' },
      { num: '27', pin: 'PC4 / A4', fn: 'TWI SDA (I2C Data)', kind: 'bus' },
      { num: '28', pin: 'PC5 / A5', fn: 'TWI SCL (I2C Clock)', kind: 'bus' },
    ],
    pinsRight: [
      { num: '2', pin: 'PD0 / D0', fn: 'UART RXD', kind: 'bus' },
      { num: '3', pin: 'PD1 / D1', fn: 'UART TXD', kind: 'bus' },
      { num: '15', pin: 'PB1 / D9', fn: 'OC1A PWM', kind: 'io' },
      { num: '16', pin: 'PB2 / D10', fn: 'SPI SS / PWM', kind: 'bus' },
      { num: '17', pin: 'PB3 / D11', fn: 'SPI MOSI / PWM', kind: 'bus' },
      { num: '18', pin: 'PB4 / D12', fn: 'SPI MISO', kind: 'bus' },
      { num: '19', pin: 'PB5 / D13', fn: 'SPI SCK + Built-in LED', kind: 'bus' },
    ],
    components: {
      power: { label: 'VIN / 5V Power Selector', normX: 0.18, normY: 0.20, zoom: 1.9 },
      i2c: { label: 'TWI/I2C (A4/A5)', normX: 0.20, normY: 0.64, zoom: 2.0 },
      spi: { label: 'SPI (D10-D13)', normX: 0.80, normY: 0.58, zoom: 2.0 },
    },
  },
]);

/** Look up a built-in reference schematic by query ("ESP32", "schematic of an ESP32", "Raspberry Pi", "Arduino Uno"). */
export function lookupBuiltinSchematic(query) {
  const q = String(query ?? '')
    .trim()
    .toLowerCase()
    .replace(/^(?:schematic of(?: an?)?|circuit(?: diagram)? of|datasheet of|pinout of|مخطط(?:\s+إلكتروني)?(?:\s+لـ?)?)\s+/iu, '')
    .replace(/\s+(?:schematic|diagram|pinout|circuit|pdf)$/i, '')
    .trim();
  if (!q) return null;
  for (const item of BUILTIN_SCHEMATICS) {
    if (item.id === q || item.aliases.some((a) => q === a || q.includes(a) || a.includes(q))) {
      return {
        id: item.id,
        title: item.title,
        subtitle: item.subtitle,
        sourceType: 'builtin_svg',
        svgMarkup: buildSchematicSvg(item),
        pins: [...item.pinsLeft, ...item.pinsRight],
        components: item.components || {},
      };
    }
  }
  return null;
}

const MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.kicad_sch': 'text/plain',
};

/**
 * Load a verified local schematic/document file into a safe viewer payload (sanitized SVG, data URL for PDF/images, or text).
 */
export async function resolveSchematicAsset({ query = '', source = '' } = {}, { home, lookup } = {}) {
  if (source && String(source).trim()) {
    const checked = await checkWorkspaceAsset(source, home, lookup ? { lookup } : undefined);
    if (checked.level === BLOCK) {
      throw new Error(`Blocked for safety: ${checked.reason}`);
    }
    if (checked.kind === 'url') {
      const ext = path.extname(new URL(checked.url).pathname).toLowerCase();
      return {
        title: query?.trim() || path.basename(new URL(checked.url).pathname) || 'Remote Schematic',
        subtitle: checked.url,
        sourceType: ext === '.pdf' ? 'remote_pdf' : 'remote_url',
        url: checked.url,
        localPath: null,
        pins: [],
        components: {},
      };
    }
    const ext = path.extname(checked.path).toLowerCase();
    const mime = MIME_BY_EXT[ext] || 'application/octet-stream';
    const stat = await fs.stat(checked.path);
    if (stat.size > 25 * 1024 * 1024) {
      throw new Error(`File ${path.basename(checked.path)} is larger than 25 MB; open it in a native desktop viewer instead.`);
    }
    if (ext === '.svg') {
      const rawSvg = await fs.readFile(checked.path, 'utf8');
      return {
        title: query?.trim() || path.basename(checked.path),
        subtitle: checked.path,
        sourceType: 'local_svg',
        svgMarkup: sanitizeSvgMarkup(rawSvg),
        localPath: checked.path,
        pins: [],
        components: {},
      };
    }
    if (ext === '.txt' || ext === '.md' || ext === '.csv' || ext === '.kicad_sch') {
      const text = await fs.readFile(checked.path, 'utf8');
      return {
        title: query?.trim() || path.basename(checked.path),
        subtitle: checked.path,
        sourceType: 'local_text',
        textContent: text.slice(0, 120_000),
        localPath: checked.path,
        pins: [],
        components: {},
      };
    }
    const buf = await fs.readFile(checked.path);
    return {
      title: query?.trim() || path.basename(checked.path),
      subtitle: checked.path,
      sourceType: ext === '.pdf' ? 'local_pdf' : 'local_image',
      dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
      localPath: checked.path,
      pins: [],
      components: {},
    };
  }

  const builtin = lookupBuiltinSchematic(query);
  if (builtin) return builtin;

  // Generic dynamic block-diagram schematic when user asks for an arbitrary chip/module without a local file
  const cleanTitle = String(query || 'Hardware Module').trim();
  return {
    id: 'generic-schematic',
    title: `${cleanTitle} — Reference Block Diagram`,
    subtitle: 'Interactive Pinout & Functional Architecture',
    sourceType: 'builtin_svg',
    svgMarkup: buildSchematicSvg({
      title: `${cleanTitle.toUpperCase()} SCHEMATIC`,
      subtitle: 'Generated Functional Reference · Pass a local .pdf/.svg path or HTTPS datasheet URL for full vendor sheet',
      chipLabel: cleanTitle.toUpperCase().slice(0, 18),
      blocks: [
        { id: 'pwr', title: 'VDD POWER & DECOUPLING', detail: '3.3V / 5V Rail + 100nF & 10uF ceramic bypass', x: 32, y: 80, w: 240, h: 46, color: '#ff6b6b' },
        { id: 'io', title: 'HOST BUS INTERFACE', detail: 'I2C / SPI / UART digital logic interface', x: 628, y: 80, w: 240, h: 46, color: '#38bdf8' },
      ],
      pinsLeft: [
        { num: '1', pin: 'VCC', fn: 'Supply Voltage', kind: 'pwr' },
        { num: '2', pin: 'GND', fn: 'Ground Reference', kind: 'gnd' },
        { num: '3', pin: 'EN/RST', fn: 'Enable / Reset', kind: 'pwr' },
        { num: '4', pin: 'CLK/SCL', fn: 'Serial Clock', kind: 'bus' },
      ],
      pinsRight: [
        { num: '8', pin: 'SDA/MOSI', fn: 'Serial Data', kind: 'bus' },
        { num: '7', pin: 'MISO/TX', fn: 'Data Out', kind: 'bus' },
        { num: '6', pin: 'CS/RX', fn: 'Chip Select / Receive', kind: 'bus' },
        { num: '5', pin: 'INT', fn: 'Interrupt Output', kind: 'io' },
      ],
    }),
    pins: [],
    components: {
      power: { label: 'VDD Power Stage', normX: 0.18, normY: 0.20, zoom: 1.9 },
      bus: { label: 'Host Bus Interface', normX: 0.82, normY: 0.20, zoom: 1.9 },
    },
  };
}

// ---------- Stateful Workspace Registry ----------

export function createWorkspaceState({ onChange = null, now = () => Date.now() } = {}) {
  const widgets = new Map(); // id -> widget state
  let activeId = null;
  let orbAnchor = 'auto'; // 'auto' | 'center' | 'corner'
  let zCounter = 100;

  const emit = (event, widget = null) => {
    // Recompute orb anchor automatically: corner whenever any non-minimized widget is open
    const hasVisible = [...widgets.values()].some((w) => w.layout !== 'minimized');
    orbAnchor = hasVisible ? 'corner' : 'auto';
    try { onChange?.({ event, widget, orbAnchor, snapshot: snapshot() }); } catch {}
  };

  function upsertWidget(id, kind, patch = {}) {
    const prev = widgets.get(id);
    const next = {
      id,
      kind,
      title: patch.title ?? prev?.title ?? kind,
      layout: patch.layout ?? prev?.layout ?? 'floating', // 'floating' | 'backdrop' | 'minimized'
      pinned: patch.pinned ?? prev?.pinned ?? false,
      zIndex: ++zCounter,
      updatedAt: now(),
      state: { ...(prev?.state || {}), ...(patch.state || {}) },
    };
    widgets.set(id, next);
    activeId = id;
    emit(prev ? 'updated' : 'opened', next);
    return next;
  }

  function closeWidget(id) {
    const targetId = id || activeId;
    if (!targetId || !widgets.has(targetId)) return false;
    const removed = widgets.get(targetId);
    widgets.delete(targetId);
    if (activeId === targetId) {
      const remaining = [...widgets.values()].sort((a, b) => b.zIndex - a.zIndex);
      activeId = remaining[0]?.id ?? null;
    }
    emit('closed', removed);
    return true;
  }

  function clearAll() {
    if (!widgets.size) return 0;
    const count = widgets.size;
    widgets.clear();
    activeId = null;
    emit('cleared', null);
    return count;
  }

  function getActive(kind = null) {
    if (kind) {
      if (activeId && widgets.get(activeId)?.kind === kind) return widgets.get(activeId);
      return [...widgets.values()].filter((w) => w.kind === kind).sort((a, b) => b.zIndex - a.zIndex)[0] ?? null;
    }
    return (activeId && widgets.get(activeId)) || null;
  }

  function snapshot() {
    return {
      activeId,
      orbAnchor,
      widgets: [...widgets.values()].sort((a, b) => a.zIndex - b.zIndex).map((w) => ({
        id: w.id,
        kind: w.kind,
        title: w.title,
        layout: w.layout,
        pinned: w.pinned,
        zIndex: w.zIndex,
        updatedAt: w.updatedAt,
        state: {
          ...w.state,
          // Keep payload out of context snapshots
          svgMarkup: undefined,
          dataUrl: undefined,
          textContent: undefined,
        },
      })),
    };
  }

  /** Compact human-readable live summary for `<live-state>` prompt injection. */
  function summaryText() {
    if (!widgets.size) return '';
    const lines = [...widgets.values()].sort((a, b) => b.zIndex - a.zIndex).map((w) => {
      const activeTag = w.id === activeId ? ' [ACTIVE]' : '';
      if (w.kind === 'map') {
        const s = w.state || {};
        const pinsCount = Array.isArray(s.pins) ? s.pins.length : 0;
        return `  - Map widget (${w.id}, ${w.layout})${activeTag}: showing ${s.city || 'World'}${s.country ? `, ${s.country}` : ''} (${Number(s.lat ?? 0).toFixed(3)}, ${Number(s.lon ?? 0).toFixed(3)}, zoom ${Number(s.zoom ?? 11).toFixed(1)}${pinsCount ? `, ${pinsCount} pins` : ''}). Follow-up city/zoom commands update this same widget via workspace_map.`;
      }
      if (w.kind === 'schematic') {
        const s = w.state || {};
        return `  - Schematic/Viewer widget (${w.id}, ${w.layout})${activeTag}: "${w.title}" (zoom ${Number(s.zoom ?? 1).toFixed(1)}x, page ${s.page ?? 1}${s.focusLabel ? `, focused on ${s.focusLabel}` : ''}). Follow-up zoom/highlight/close commands update this same widget via workspace_schematic.`;
      }
      return `  - Widget (${w.id}, ${w.kind}, ${w.layout})${activeTag}: "${w.title}"`;
    });
    return `- Open Spatial HUD widgets (orb docked in corner; clicks pass through elsewhere):\n${lines.join('\n')}`;
  }

  return {
    upsertWidget,
    closeWidget,
    clearAll,
    getActive,
    getWidget: (id) => widgets.get(id) || null,
    getOrbAnchor: () => orbAnchor,
    setOrbAnchor: (anchor) => { orbAnchor = anchor; emit('orb', null); },
    snapshot,
    summaryText,
  };
}
